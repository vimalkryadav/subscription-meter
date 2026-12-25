package dev.subscriptionmeter.usage;

import static dev.subscriptionmeter.domain.RequestSource.GATEWAY;
import dev.subscriptionmeter.persistence.ChartBucket;
import com.fasterxml.jackson.annotation.JsonInclude;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

/** Aggregates the gateway request ledger only, never captures, summaries, or costs. */
@Service
public class UsageOverview {
    public record TierUsage(String tier, long requests, long tokens) {}
    /** Totals for one India day; {@code day} is its start in epoch milliseconds. */
    public record Daily(long day, long requests, long tokens) {}
    /** Day-by-day history is for administrators only; members see each other's totals, never when they worked. */
    public record LeaderboardEntry(String label, long requests, long tokens, boolean you,
                                   @JsonInclude(JsonInclude.Include.NON_NULL) List<Daily> daily) {}
    public record Result(List<TierUsage> own, List<LeaderboardEntry> leaderboard) {}

    private static final List<String> TIERS = List.of("claude", "codex", "paid", "other");
    private static final String VIEWER = """
        WITH viewer AS (
            SELECT k.member_id, COALESCE(m.managed_by_account, m.id) AS user_id,
                   (k.state = 'active' AND m.active) AS can_view_team
            FROM portal_key_requests k JOIN members m ON m.id = k.member_id
            WHERE k.account_id = ?
        )
        """;
    private static final String SELECT = """
        SELECT user_id, viewer_user_id, own_usage, ranked, tier, day_start, COUNT(*) AS requests, SUM(tokens) AS tokens,
               CASE WHEN managed THEN (SELECT a.display_name FROM portal_accounts a WHERE a.id = usage_rows.user_id)
                    ELSE (SELECT MIN(a.display_name) FROM portal_key_requests k JOIN portal_accounts a ON a.id = k.account_id
                          WHERE k.member_id = usage_rows.user_id)
               END AS display_name
        FROM (
            SELECT COALESCE(m.managed_by_account, m.id) AS user_id, m.managed_by_account IS NOT NULL AS managed,
                %s AS viewer_user_id, %s AS own_usage, %s AS ranked,
                CASE
                    WHEN r.provider = 'anthropic' THEN 'claude'
                    WHEN r.provider = 'openai' AND (r.upstream_account = 'broker' OR d.kind = 'broker') THEN 'paid'
                    WHEN r.provider = 'openai' AND (r.upstream_account = 'codex' OR d.kind = 'codex') THEN 'codex'
                    ELSE 'other'
                END AS tier,
                %s AS day_start,
                r.input_tokens + r.output_tokens + r.cache_creation_input_tokens + r.cache_read_input_tokens AS tokens
            FROM requests r
            JOIN members m ON m.id = r.member_id
            LEFT JOIN routing_deployments d ON d.account = r.upstream_account
            %s
            WHERE r.%s AND r.path = '/v1/messages' AND r.started_at < ?
            %s
        ) usage_rows
        GROUP BY user_id, managed, viewer_user_id, own_usage, ranked, tier, day_start
        """;
    // Own usage is not conditional on access still being active. The active-access check and the
    // selection of leaderboard rows share the same database snapshot, even during revocation.
    private static final String PORTAL = VIEWER + SELECT.formatted("v.user_id", "r.member_id = v.member_id", "v.can_view_team",
            "0", "CROSS JOIN viewer v", GATEWAY,
            "AND (r.member_id = v.member_id OR (v.can_view_team AND m.active))");
    private static final String ADMIN = SELECT.formatted("NULL", "TRUE", "TRUE",
            ChartBucket.startSql(86400), "", GATEWAY, "");

    private final JdbcTemplate jdbc;

    public UsageOverview(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    public Result forAccount(String accountId) {
        return read(accountId, false);
    }

    public Result forAdmin() {
        return read(null, true);
    }

    private record Totals(long requests, long tokens) {
        Totals plus(Totals other) { return new Totals(requests + other.requests, tokens + other.tokens); }
    }
    private record RankedUser(String id, String displayName, boolean you, Totals totals) {}

    private Result read(String accountId, boolean admin) {
        Timestamp through = Timestamp.from(Instant.now());
        var tiers = new HashMap<String, Totals>();
        var ranked = new HashMap<String, RankedUser>();
        var days = new HashMap<String, TreeMap<Long, Totals>>();
        // Count one row per admitted request, regardless of outcome or whether usage was observed.
        // The normalized ledger counters keep cached and uncached input disjoint for both protocols.
        jdbc.query(admin ? ADMIN : PORTAL, rs -> {
            var usage = new Totals(rs.getLong("requests"), rs.getLong("tokens"));
            boolean own = rs.getBoolean("own_usage");
            if (own) tiers.merge(rs.getString("tier"), usage, Totals::plus);
            if (rs.getBoolean("ranked")) {
                String id = rs.getString("user_id");
                if (admin) days.computeIfAbsent(id, k -> new TreeMap<>()).merge(rs.getLong("day_start"), usage, Totals::plus);
                boolean you = id.equals(rs.getString("viewer_user_id"));
                ranked.merge(id, new RankedUser(id, rs.getString("display_name"), you, usage),
                        (a, b) -> new RankedUser(a.id(), a.displayName(), a.you(), a.totals().plus(b.totals())));
            }
        }, admin ? new Object[]{through} : new Object[]{accountId, through});

        var own = TIERS.stream().map(tier -> {
            var t = tiers.getOrDefault(tier, new Totals(0, 0));
            return new TierUsage(tier, t.requests(), t.tokens());
        }).toList();
        var ordered = ranked.values().stream().sorted(Comparator
                .comparingLong((RankedUser user) -> user.totals().tokens()).reversed()
                .thenComparing(Comparator.comparingLong((RankedUser user) -> user.totals().requests()).reversed())
                .thenComparing(RankedUser::id)).toList();
        var leaderboard = new ArrayList<LeaderboardEntry>(ordered.size());
        for (int i = 0; i < ordered.size(); i++) {
            var user = ordered.get(i);
            leaderboard.add(new LeaderboardEntry(user.displayName() == null ? "Member " + (i + 1) : user.displayName(),
                    user.totals().requests(), user.totals().tokens(), user.you(),
                    admin ? days.get(user.id()).entrySet().stream()
                            .map(d -> new Daily(d.getKey() * 1000L, d.getValue().requests(), d.getValue().tokens())).toList() : null));
        }
        return new Result(own, List.copyOf(leaderboard));
    }
}
