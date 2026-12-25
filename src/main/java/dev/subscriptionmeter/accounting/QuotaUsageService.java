package dev.subscriptionmeter.accounting;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

/** Account observations and gateway activity have different clocks and denominators. */
@Service
public class QuotaUsageService {
    private final JdbcTemplate jdbc;
    public QuotaUsageService(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    public record Member(String memberId, String name, long requests, long usageObserved,
                         long usageComplete, BigDecimal reportedTokens, BigDecimal gatewayTokenSharePercent,
                         BigDecimal allowanceUsedPercent) {}
    public record Window(String provider, String account, String bucket, String modelScope, BigDecimal usedPercent,
                         Instant observedAt, Instant resetsAt, String source, String freshness,
                         Instant startsAt, Instant gatewayThrough, Long requests, Long usageObserved,
                         Long usageComplete, BigDecimal reportedTokens, List<Member> members) {}
    /** Pay-per-use spend through the OpenAI API key (the broker) in the broker's budget week. */
    public record ApiKeyRow(String keyId, String name, String purpose, String memberName, long calls, long failedCalls,
                            BigDecimal spentUsd, BigDecimal weeklyBudgetUsd, Instant lastCallAt) {}
    public record ApiKeyUsage(Instant weekStart, Instant weekEnd, BigDecimal weeklyCapUsd, long calls, long failedCalls,
                              BigDecimal spentUsd, List<ApiKeyRow> keys) {}
    /** {@code apiKey} is null until the API key has been used in the current budget week. */
    /** A routed account: its deployment name and, when reserved, the one member who may use it. */
    /** {@code reservedExclusive} is false when the reserved account is lent to other members as spare capacity. */
    public record Account(String provider, String account, String name, String reservedFor, boolean reservedExclusive) {}
    public record Report(Instant generatedAt, String outsideUsage, List<Window> windows, ApiKeyUsage apiKey, List<Account> accounts) {}

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public Report report(Instant now, String provider) {
        var snapshots = jdbc.queryForList("""
            SELECT q.* FROM (
              SELECT provider,upstream_account,bucket,MAX(observed_at) AS observed_at FROM provider_quota_snapshots
              WHERE trusted=TRUE AND (?='' OR provider=?) AND observed_at<=?
                AND ((provider='anthropic' AND bucket IN ('five_hour','seven_day','seven_day_fable'))
                  OR (provider='openai' AND source='codex_headers_v1' AND bucket IN ('five_hour','seven_day')))
              GROUP BY provider,upstream_account,bucket) latest
            JOIN provider_quota_snapshots q ON q.provider=latest.provider AND q.upstream_account=latest.upstream_account
              AND q.bucket=latest.bucket AND q.observed_at=latest.observed_at AND q.trusted=TRUE
              AND (q.provider<>'openai' OR q.source='codex_headers_v1')
            WHERE NOT EXISTS (SELECT 1 FROM provider_quota_snapshots tie
                WHERE tie.trusted=TRUE AND tie.provider=q.provider
                  AND tie.upstream_account=q.upstream_account AND tie.bucket=q.bucket
                  AND (q.provider<>'openai' OR tie.source='codex_headers_v1')
                  AND tie.observed_at=q.observed_at AND tie.id>q.id)
            ORDER BY q.upstream_account,q.bucket LIMIT 100
            """, provider, provider, Timestamp.from(now));
        var windows = new ArrayList<>(snapshots.stream().map(q -> {
            String bucket = q.get("bucket").toString();
            Instant observed = AccountingService.instant(q.get("observed_at"));
            Instant reset = AccountingService.instant(q.get("resets_at"));
            Instant start = reset.minus(Duration.ofHours(bucket.equals("five_hour") ? 5 : 168));
            Instant through = now.isBefore(reset) ? now : reset;
            String freshness = !reset.isAfter(now) ? "reset_passed" : observed.isBefore(now.minusSeconds(300)) ? "stale" : "recent";
            // A reset outside the supported window cannot establish a useful reporting interval.
            boolean valid = !observed.isBefore(start) && observed.isBefore(reset);
            boolean fable = bucket.equals("seven_day_fable");
            List<Member> members = valid ? members(q.get("provider").toString(), q.get("upstream_account").toString(), start, through, fable) : List.of();
            BigDecimal tokens = members.stream().map(Member::reportedTokens).reduce(BigDecimal.ZERO, BigDecimal::add);
            return new Window(q.get("provider").toString(), q.get("upstream_account").toString(), bucket, fable ? "fable" : "all_models",
                new BigDecimal(q.get("used_percentage").toString()), observed, reset, q.get("source").toString(),
                valid ? freshness : "invalid_window", valid ? start : null, valid ? through : null,
                members.stream().mapToLong(Member::requests).sum(), members.stream().mapToLong(Member::usageObserved).sum(),
                members.stream().mapToLong(Member::usageComplete).sum(), tokens, members);
        }).toList());
        // Missing windows are never inferred from a different window or provider.
        var claudeAccounts = windows.stream().filter(w -> w.provider().equals("anthropic")).map(Window::account).distinct().toList();
        for (String account : claudeAccounts) {
            for (String bucket : List.of("seven_day", "seven_day_fable")) addMissing(windows, "anthropic", account, bucket);
        }
        if (provider.isEmpty() || provider.equals("anthropic")) {
            // Every connected Claude account is listed, even before its first observation.
            for (String account : jdbc.queryForList("SELECT account FROM routing_deployments WHERE kind='anthropic' AND enabled=TRUE", String.class))
                if (!claudeAccounts.contains(account)) for (String bucket : List.of("five_hour", "seven_day")) addMissing(windows, "anthropic", account, bucket);
        }
        if (provider.isEmpty() || provider.equals("openai")) {
            var codexAccounts = new TreeSet<>(jdbc.queryForList("SELECT account FROM routing_deployments WHERE kind='codex' AND enabled=TRUE", String.class));
            windows.stream().filter(w -> w.provider().equals("openai")).map(Window::account).forEach(codexAccounts::add);
            for (String account : codexAccounts) {
                // Codex reports every window it has on each response. A recent weekly observation with no five-hour
                // one means this plan has no five-hour limit, so no five-hour card is shown (not even as unknown).
                boolean weeklyOnly = windows.stream().anyMatch(w -> w.provider().equals("openai") && w.account().equals(account)
                        && w.bucket().equals("seven_day") && w.observedAt() != null && w.observedAt().isAfter(now.minus(Duration.ofDays(7))))
                        && windows.stream().noneMatch(w -> w.provider().equals("openai") && w.account().equals(account) && !w.bucket().equals("seven_day"));
                for (String bucket : weeklyOnly ? List.of("seven_day") : List.of("five_hour", "seven_day")) addMissing(windows, "openai", account, bucket);
            }
        }
        windows.sort(Comparator.comparing(Window::provider).thenComparing(Window::account).thenComparing(Window::bucket));
        var accounts = jdbc.queryForList("""
            SELECT CASE WHEN d.kind='anthropic' THEN 'anthropic' ELSE 'openai' END AS provider, d.account, d.name, m.name AS reserved_for, d.reserved_exclusive
            FROM routing_deployments d LEFT JOIN members m ON m.id=d.reserved_for WHERE d.kind IN ('anthropic','codex') ORDER BY d.priority, d.id
            """).stream().map(r -> new Account((String) r.get("provider"), (String) r.get("account"), (String) r.get("name"), (String) r.get("reserved_for"),
                    !Boolean.FALSE.equals(r.get("reserved_exclusive")))).toList();
        return new Report(now, "unknown", windows, provider.isEmpty() || provider.equals("openai") ? apiKey(now) : null, accounts);
    }

    private ApiKeyUsage apiKey(Instant now) {
        Instant start = dev.subscriptionmeter.broker.BrokerStore.weekStart(now);
        var rows = jdbc.queryForList("SELECT c.key_id,MAX(k.name) AS name,MAX(COALESCE(k.purpose,c.purpose)) AS purpose,MAX(m.name) AS member_name,"
                + "COUNT(*) AS calls,SUM(CASE WHEN c.status_code IS NULL OR c.status_code>=400 THEN 1 ELSE 0 END) AS failed,"
                // Same rule as BrokerStore.SPENT, which enforces the budgets.
                + "COALESCE(SUM(CASE WHEN c.state='settled' THEN c.cost_usd WHEN c.state IN ('reserved','unknown') THEN c.reserved_usd ELSE 0 END),0)"
                + " AS spent,MAX(k.weekly_budget_usd) AS budget,MAX(c.created_at) AS last_call"
                + " FROM broker_calls c LEFT JOIN broker_keys k ON k.id=c.key_id LEFT JOIN members m ON m.id=COALESCE(k.member_id,c.member_id)"
                + " WHERE c.created_at>=? AND c.created_at<=? GROUP BY c.key_id ORDER BY spent DESC,calls DESC",
                Timestamp.from(start), Timestamp.from(now));
        if (rows.isEmpty()) return null;
        var keys = rows.stream().map(r -> new ApiKeyRow((String) r.get("key_id"), (String) r.get("name"), (String) r.get("purpose"),
                (String) r.get("member_name"), ((Number) r.get("calls")).longValue(), ((Number) r.get("failed")).longValue(),
                new BigDecimal(r.get("spent").toString()), r.get("budget") == null ? null : new BigDecimal(r.get("budget").toString()),
                AccountingService.instant(r.get("last_call")))).toList();
        var caps = jdbc.queryForList("SELECT weekly_cap_usd FROM broker_settings WHERE id=1", BigDecimal.class);
        return new ApiKeyUsage(start, start.plus(Duration.ofDays(7)), caps.isEmpty() ? null : caps.getFirst(),
                keys.stream().mapToLong(ApiKeyRow::calls).sum(), keys.stream().mapToLong(ApiKeyRow::failedCalls).sum(),
                keys.stream().map(ApiKeyRow::spentUsd).reduce(BigDecimal.ZERO, BigDecimal::add), keys);
    }

    private static void addMissing(List<Window> windows, String provider, String account, String bucket) {
        if (windows.stream().noneMatch(w -> w.provider().equals(provider) && w.account().equals(account) && w.bucket().equals(bucket)))
            windows.add(new Window(provider, account, bucket, bucket.equals("seven_day_fable") ? "fable" : "all_models",
                null, null, null, null, "unavailable", null, null, null, null, null, null, List.of()));
    }

    private List<Member> members(String provider, String account, Instant from, Instant to, boolean fable) {
        var rows = jdbc.queryForList("""
            SELECT r.member_id,m.name,COUNT(*) AS requests,
              SUM(CASE WHEN r.usage_seen THEN 1 ELSE 0 END) AS observed,
              SUM(CASE WHEN r.usage_complete THEN 1 ELSE 0 END) AS complete,
              COALESCE(SUM(CASE WHEN r.usage_seen THEN
                CAST(r.input_tokens AS NUMERIC)+r.output_tokens+r.cache_creation_input_tokens+r.cache_read_input_tokens
                ELSE 0 END),0) AS tokens
            FROM requests r JOIN members m ON m.id=r.member_id
            WHERE r.provider=? AND r.upstream_account=? AND r.started_at>=? AND r.started_at<?
              AND (?=FALSE OR LOWER(r.model)='fable' OR LOWER(r.model) LIKE 'claude-fable-%')
            GROUP BY r.member_id,m.name ORDER BY tokens DESC,r.member_id
            """, provider, account, Timestamp.from(from), Timestamp.from(to), fable);
        BigDecimal total = rows.stream().map(row -> new BigDecimal(row.get("tokens").toString())).reduce(BigDecimal.ZERO, BigDecimal::add);
        return rows.stream().map(row -> {
            BigDecimal tokens = new BigDecimal(row.get("tokens").toString());
            BigDecimal share = total.signum() == 0 || AccountingService.number(row.get("observed")) == 0 ? null
                : tokens.multiply(BigDecimal.valueOf(100)).divide(total, 2, RoundingMode.HALF_UP);
            // Outside activity and provider weighting are unknown. Never multiply account usage by token share.
            return new Member(row.get("member_id").toString(), row.get("name").toString(), AccountingService.number(row.get("requests")),
                AccountingService.number(row.get("observed")), AccountingService.number(row.get("complete")), tokens, share, null);
        }).toList();
    }
}
