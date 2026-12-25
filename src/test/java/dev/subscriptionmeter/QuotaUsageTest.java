package dev.subscriptionmeter;

import dev.subscriptionmeter.accounting.QuotaUsageService;
import java.math.BigDecimal;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.tuple;

class QuotaUsageTest {
    final Instant now = Instant.parse("2026-11-08T12:00:00Z");
    JdbcTemplate jdbc;
    QuotaUsageService service;

    @BeforeEach void setup() {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:quota" + UUID.randomUUID() + ";MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE", "sa", "");
        ds.setUrl(ds.getUrl() + ";DB_CLOSE_DELAY=-1");
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql"), new ClassPathResource("accounting-schema.sql")).execute(ds);
        jdbc = new JdbcTemplate(ds);
        service = new QuotaUsageService(jdbc);
        jdbc.update("INSERT INTO members(id,name,key_hash,key_prefix,rpm,concurrency_limit) VALUES('alice','Alice','a','sm_a',60,4),('bob','Bob','b','sm_b',60,4),('carol','Carol','c','sm_c',60,4)");
    }

    void snapshot(String id, String account, String bucket, int used, Instant observed, Instant reset, boolean trusted) {
        jdbc.update("INSERT INTO provider_quota_snapshots(id,provider,upstream_account,bucket,used_percentage,observed_at,resets_at,source,trusted) VALUES(?,'anthropic',?,?,?,?,?,'upstream_headers_v1',?)",
            id, account, bucket, used, Timestamp.from(observed), Timestamp.from(reset), trusted);
    }
    void request(String member, Instant started, String account, int input, boolean seen, boolean complete) {
        jdbc.update("INSERT INTO requests(id,member_id,started_at,path,model,upstream_account,input_tokens,usage_seen,usage_complete) VALUES(?,?,?,'/v1/messages','claude-test',?,?,?,?)",
            UUID.randomUUID().toString(), member, Timestamp.from(started), account, input, seen, complete);
    }

    @Test void alignsSessionAndWeeklyWindowsAndKeepsOutsideQuotaUnknown() {
        Instant sessionReset = now.plusSeconds(3600), sessionStart = sessionReset.minusSeconds(18000);
        Instant weeklyReset = now.plusSeconds(6 * 86400), weeklyStart = weeklyReset.minusSeconds(7 * 86400);
        snapshot("s", "primary", "five_hour", 25, now.minusSeconds(60), sessionReset, true);
        snapshot("w", "primary", "seven_day", 70, now.minusSeconds(60), weeklyReset, true);
        request("alice", sessionStart, "primary", 99999, true, true);
        jdbc.update("UPDATE requests SET path='/api/v1/embeddings' WHERE input_tokens=99999");
        request("alice", weeklyStart, "primary", 100, true, true);
        request("bob", sessionStart, "primary", 300, true, true);
        request("alice", weeklyStart.minusNanos(1000), "primary", 9000, true, true);
        request("alice", now, "primary", 9000, true, true);
        request("alice", sessionStart, "another-account", 9000, true, true);
        var report = service.report(now, "");
        assertThat(report.outsideUsage()).isEqualTo("unknown");
        var session = report.windows().get(0);
        var weekly = report.windows().get(1);
        assertThat(session.startsAt()).isEqualTo(sessionStart);
        assertThat(session.requests()).isEqualTo(1);
        assertThat(session.members().getFirst().gatewayTokenSharePercent()).isEqualByComparingTo("100");
        assertThat(weekly.startsAt()).isEqualTo(weeklyStart);
        assertThat(weekly.requests()).isEqualTo(2);
        assertThat(weekly.members()).extracting(QuotaUsageService.Member::gatewayTokenSharePercent)
            .containsExactly(new BigDecimal("75.00"), new BigDecimal("25.00"));
        assertThat(weekly.members()).allSatisfy(member -> assertThat(member.allowanceUsedPercent()).isNull());
        assertThat(weekly.usedPercent()).isEqualByComparingTo("70");
    }

    @Test void staleObservationsRemainHistoricalWhileGatewayActivityCanBeNewer() {
        snapshot("s", "primary", "five_hour", 12, now.minusSeconds(600), now.plusSeconds(60), true);
        request("alice", now.minusSeconds(1), "primary", 100, true, true);
        var window = service.report(now, "anthropic").windows().getFirst();
        assertThat(window.freshness()).isEqualTo("stale");
        assertThat(window.observedAt()).isEqualTo(now.minusSeconds(600));
        assertThat(window.gatewayThrough()).isEqualTo(now);
        assertThat(window.requests()).isEqualTo(1);
        assertThat(window.usedPercent()).isEqualByComparingTo("12");
    }

    @Test void passedResetClosesHistoricalWindowWithoutInventingANewWindowOrZeroUsage() {
        Instant reset = now.minusSeconds(60);
        snapshot("w", "primary", "seven_day", 98, reset.minusSeconds(1), reset, true);
        request("alice", reset.minusSeconds(1), "primary", 100, true, true);
        request("bob", reset, "primary", 200, true, true);
        var window = service.report(now, "").windows().getFirst();
        assertThat(window.freshness()).isEqualTo("reset_passed");
        assertThat(window.gatewayThrough()).isEqualTo(reset);
        assertThat(window.requests()).isEqualTo(1);
        assertThat(window.usedPercent()).isEqualByComparingTo("98");
    }

    @Test void noTokensIsUnknownAndMissingRecordsDoNotPretendToUseZeroAllowance() {
        snapshot("w", "primary", "seven_day", 0, now, now.plusSeconds(86400), true);
        request("alice", now.minusSeconds(1), "primary", 0, true, true);
        request("carol", now.minusSeconds(1), "primary", 999, false, false);
        var empty = service.report(now, "").windows().getFirst();
        assertThat(empty.members()).allSatisfy(member -> assertThat(member.gatewayTokenSharePercent()).isNull());
        request("bob", now.minusSeconds(1), "primary", 100, true, false);
        var window = service.report(now, "").windows().getFirst();
        assertThat(window.reportedTokens()).isEqualByComparingTo("100");
        assertThat(window.usageObserved()).isEqualTo(2);
        assertThat(window.usageComplete()).isEqualTo(1);
        assertThat(window.members().stream().filter(member -> member.memberId().equals("carol")).findFirst().orElseThrow().gatewayTokenSharePercent()).isNull();
        assertThat(window.members()).allSatisfy(member -> assertThat(member.allowanceUsedPercent()).isNull());
    }

    @Test void newestTrustedSnapshotWinsPerAccountAndUnsupportedProvidersStayUnknown() {
        snapshot("old", "primary", "seven_day", 10, now.minusSeconds(2), now.plusSeconds(86400), true);
        snapshot("new", "primary", "seven_day", 20, now.minusSeconds(1), now.plusSeconds(86400), true);
        snapshot("untrusted", "primary", "seven_day", 80, now, now.plusSeconds(86400), false);
        snapshot("future", "primary", "seven_day", 90, now.plusSeconds(1), now.plusSeconds(86400), true);
        snapshot("other", "other", "seven_day", 50, now, now.plusSeconds(86400), true);
        var windows = service.report(now, "").windows();
        assertThat(windows).filteredOn(w -> w.provider().equals("anthropic") && w.bucket().equals("seven_day")).hasSize(2);
        assertThat(windows.stream().filter(w -> w.account().equals("primary")).findFirst().orElseThrow().usedPercent()).isEqualByComparingTo("20");
        assertThat(service.report(now, "openai").windows()).hasSize(1).allSatisfy(w -> assertThat(w.freshness()).isEqualTo("unavailable"));
        jdbc.update("DELETE FROM provider_quota_snapshots");
        // The connected primary account stays listed, with every limit unknown rather than invented.
        assertThat(service.report(now, "anthropic").windows()).extracting(w -> w.account() + "/" + w.bucket() + "/" + w.freshness())
                .containsExactlyInAnyOrder("primary/five_hour/unavailable", "primary/seven_day/unavailable");
    }

    @Test void reportsCodexWeeklyWithoutInventingAFiveHourLimit() {
        jdbc.update("INSERT INTO provider_quota_snapshots(id,provider,upstream_account,bucket,used_percentage,observed_at,resets_at,source,trusted) VALUES('codex-week','openai','codex','seven_day',12,?,?,'codex_headers_v1',TRUE)", Timestamp.from(now.minusSeconds(60)), Timestamp.from(now.plusSeconds(86400)));
        jdbc.update("INSERT INTO provider_quota_snapshots(id,provider,upstream_account,bucket,used_percentage,observed_at,resets_at,source,trusted) VALUES('other-week','openai','codex','seven_day',99,?,?,'other_source',TRUE)", Timestamp.from(now), Timestamp.from(now.plusSeconds(86400)));
        var windows = service.report(now, "openai").windows();
        // A recent weekly-only report means this plan has no five-hour limit, so no five-hour window is listed.
        assertThat(windows).extracting(QuotaUsageService.Window::bucket).containsExactly("seven_day");
        assertThat(windows.getLast().usedPercent()).isEqualByComparingTo("12");
        assertThat(windows.getLast().resetsAt()).isEqualTo(now.plusSeconds(86400));
    }

    @Test void invalidResetCannotProduceMemberAttribution() {
        snapshot("s", "primary", "five_hour", 12, now, now.plusSeconds(6 * 3600), true);
        var window = service.report(now, "").windows().getFirst();
        assertThat(window.freshness()).isEqualTo("invalid_window");
        assertThat(window.startsAt()).isNull();
        assertThat(window.members()).isEmpty();
    }

    @Test void tokenShareIncludesCachesOnceAndIsIsolatedFromOtherProviders() {
        snapshot("s", "primary", "five_hour", 12, now, now.plusSeconds(3600), true);
        request("alice", now.minusSeconds(1), "primary", 10, true, true);
        jdbc.update("UPDATE requests SET output_tokens=20,cache_creation_input_tokens=30,cache_read_input_tokens=40");
        request("bob", now.minusSeconds(1), "primary", 100, true, true);
        request("carol", now.minusSeconds(1), "primary", 9000, true, true);
        jdbc.update("UPDATE requests SET provider='openai' WHERE member_id='carol'");
        var window = service.report(now, "").windows().getFirst();
        assertThat(window.reportedTokens()).isEqualByComparingTo("200");
        assertThat(window.members()).hasSize(2).allSatisfy(member -> assertThat(member.gatewayTokenSharePercent()).isEqualByComparingTo("50"));
    }

    @Test void missingFableDoesNotBorrowTheAllModelsPercentageOrReset() {
        snapshot("all", "primary", "seven_day", 40, now, now.plusSeconds(86400), true);
        var fable = service.report(now, "").windows().stream().filter(w -> w.bucket().equals("seven_day_fable")).findFirst().orElseThrow();
        assertThat(fable.modelScope()).isEqualTo("fable");
        assertThat(fable.freshness()).isEqualTo("unavailable");
        assertThat(fable.usedPercent()).isNull();assertThat(fable.observedAt()).isNull();assertThat(fable.resetsAt()).isNull();
        assertThat(fable.startsAt()).isNull();assertThat(fable.requests()).isNull();assertThat(fable.reportedTokens()).isNull();
        assertThat(fable.members()).isEmpty();
    }

    @Test void fableHasIndependentResetFreshnessAndOnlyFableMembersInItsDenominator() {
        snapshot("all", "primary", "seven_day", 30, now, now.plusSeconds(86400), true);
        snapshot("fable", "primary", "seven_day_fable", 80, now.minusSeconds(600), now.plusSeconds(2*86400), true);
        request("alice", now.minusSeconds(3600), "primary", 100, true, true);
        jdbc.update("UPDATE requests SET model='claude-fable-5-1' WHERE member_id='alice'");
        request("bob", now.minusSeconds(3600), "primary", 300, true, true);
        jdbc.update("UPDATE requests SET model='FABLE' WHERE member_id='bob'");
        request("carol", now.minusSeconds(3600), "primary", 9600, true, true);
        var windows = service.report(now, "").windows();
        var all = windows.stream().filter(w -> w.bucket().equals("seven_day")).findFirst().orElseThrow();
        var fable = windows.stream().filter(w -> w.bucket().equals("seven_day_fable")).findFirst().orElseThrow();
        assertThat(all.usedPercent()).isEqualByComparingTo("30");assertThat(all.freshness()).isEqualTo("recent");
        assertThat(all.reportedTokens()).isEqualByComparingTo("10000");
        assertThat(fable.usedPercent()).isEqualByComparingTo("80");assertThat(fable.freshness()).isEqualTo("stale");
        assertThat(fable.startsAt()).isEqualTo(now.minusSeconds(5*86400));assertThat(fable.resetsAt()).isNotEqualTo(all.resetsAt());
        assertThat(fable.reportedTokens()).isEqualByComparingTo("400");
        assertThat(fable.members()).extracting(member -> member.memberId()).containsExactly("bob", "alice");
        assertThat(fable.members()).extracting(QuotaUsageService.Member::gatewayTokenSharePercent)
            .containsExactly(new BigDecimal("75.00"),new BigDecimal("25.00"));
    }

    @Test void modelScopedHeaderRequiresRecognizedFableContextAndDoesNotOverwriteAllModels() {
        var collector = new dev.subscriptionmeter.accounting.QuotaSnapshots(jdbc);
        long reset = Instant.now().plusSeconds(86400).getEpochSecond();
        String headers = "{\"anthropic-ratelimit-unified-7d-utilization\":\"0.3\",\"anthropic-ratelimit-unified-7d-reset\":\""+reset+"\","
            + "\"anthropic-ratelimit-unified-7d_oi-utilization\":\"0.8\",\"anthropic-ratelimit-unified-7d_oi-reset\":\""+(reset+3600)+"\"}";
        Instant observed = Instant.now();
        collector.recordHeaders("anthropic","primary",headers,observed,"claude-opus-5-5");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM provider_quota_snapshots WHERE bucket='seven_day_fable'",Integer.class)).isZero();
        collector.recordHeaders("anthropic","primary",headers,observed,"claude-fable-5-1");
        collector.recordHeaders("anthropic","primary",headers,observed,"claude-fable-5-1");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM provider_quota_snapshots",Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT used_percentage FROM provider_quota_snapshots WHERE bucket='seven_day_fable'",BigDecimal.class)).isEqualByComparingTo("80");
        assertThat(jdbc.queryForObject("SELECT used_percentage FROM provider_quota_snapshots WHERE bucket='seven_day'",BigDecimal.class)).isEqualByComparingTo("30");
    }
    @Test void trustedFileCanSupplyExplicitFableWithoutAliasingGenericOverage() throws Exception {
        var file=java.nio.file.Files.createTempFile("quota-fable-test-",".json");
        try {
            Instant observed=Instant.now();long reset=observed.plusSeconds(86400).getEpochSecond();
            java.nio.file.Files.writeString(file,"{\"upstreamAccount\":\"primary\",\"observedAt\":\""+observed+"\",\"rate_limits\":{"
                +"\"seven_day\":{\"used_percentage\":30,\"resets_at\":"+reset+"},"
                +"\"seven_day_fable\":{\"used_percentage\":80,\"resets_at\":"+(reset+3600)+"},"
                +"\"seven_day_overage_included\":{\"used_percentage\":99,\"resets_at\":"+reset+"}}}");
            var collector=new dev.subscriptionmeter.accounting.QuotaFileCollector(jdbc,file.toString());collector.collect();collector.collect();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM provider_quota_snapshots",Integer.class)).isEqualTo(2);
            assertThat(jdbc.queryForObject("SELECT used_percentage FROM provider_quota_snapshots WHERE bucket='seven_day_fable'",BigDecimal.class)).isEqualByComparingTo("80");
        } finally { java.nio.file.Files.deleteIfExists(file); }
    }

    @Test void codexShowsAFiveHourLimitOnlyWhenItReportsOne() {
        jdbc.update("INSERT INTO provider_quota_snapshots(id,provider,upstream_account,bucket,used_percentage,observed_at,resets_at,source,trusted) VALUES('codex-week','openai','codex','seven_day',12,?,?,'codex_headers_v1',TRUE)", Timestamp.from(now.minusSeconds(8 * 86400)), Timestamp.from(now.minusSeconds(86400)));
        assertThat(service.report(now, "openai").windows().getFirst().freshness()).isEqualTo("reset_passed");
        assertThat(service.report(now, "openai").windows()).extracting(QuotaUsageService.Window::bucket).containsExactly("seven_day");
    }

    @Test void aReportedCodexFiveHourWindowIsShown() {
        for (String bucket : new String[] {"five_hour", "seven_day"})
            jdbc.update("INSERT INTO provider_quota_snapshots(id,provider,upstream_account,bucket,used_percentage,observed_at,resets_at,source,trusted) VALUES(?,'openai','codex',?,40,?,?,'codex_headers_v1',TRUE)", bucket, bucket, Timestamp.from(now.minusSeconds(60)), Timestamp.from(now.plusSeconds(3600)));
        var windows = service.report(now, "openai").windows();
        assertThat(windows).extracting(QuotaUsageService.Window::bucket).containsExactly("five_hour", "seven_day");
        assertThat(windows.getFirst().usedPercent()).isEqualByComparingTo("40");
    }

    void brokerCall(String key, Instant at, String state, int status, String cost, String reserved) {
        jdbc.update("INSERT INTO broker_calls(id,created_at,key_id,purpose,state,status_code,cost_usd,reserved_usd) VALUES(?,?,?,'member_fallback',?,?,?,?)",
            UUID.randomUUID().toString(), Timestamp.from(at), key, state, status, cost == null ? null : new BigDecimal(cost), new BigDecimal(reserved));
    }

    @Test void apiKeyUsageAppearsOnlyOnceTheKeyIsUsedThisBudgetWeek() {
        assertThat(service.report(now, "").apiKey()).isNull();
        jdbc.update("UPDATE broker_settings SET weekly_cap_usd=100 WHERE id=1");
        jdbc.update("INSERT INTO broker_keys(id,name,purpose,member_id,key_hash,key_prefix,weekly_budget_usd,created_by) VALUES('k1','Fallback · Alice','member_fallback','alice','h1','sk-a',10,'test'),('k2','Session summaries','session_summary',NULL,'h2','sk-b',50,'test')");
        // 2026-11-08 is a Sunday: the budget week started Monday 2026-11-02.
        brokerCall("k1", Instant.parse("2026-11-01T23:00:00Z"), "settled", 200, "9.00", "9.00");
        assertThat(service.report(now, "").apiKey()).isNull();
        brokerCall("k1", Instant.parse("2026-11-03T10:00:00Z"), "settled", 200, "1.25", "2.00");
        brokerCall("k1", Instant.parse("2026-11-04T10:00:00Z"), "reserved", 200, null, "0.50");
        brokerCall("k2", Instant.parse("2026-11-05T10:00:00Z"), "failed", 401, null, "0.40");
        var usage = service.report(now, "").apiKey();
        assertThat(usage.weekStart()).isEqualTo(Instant.parse("2026-11-02T00:00:00Z"));
        assertThat(usage.weeklyCapUsd()).isEqualByComparingTo("100");
        assertThat(usage.calls()).isEqualTo(3);
        assertThat(usage.failedCalls()).isEqualTo(1);
        assertThat(usage.spentUsd()).isEqualByComparingTo("1.75");
        var alice = usage.keys().getFirst();
        assertThat(alice.memberName()).isEqualTo("Alice");
        assertThat(alice.spentUsd()).isEqualByComparingTo("1.75");
        assertThat(alice.weeklyBudgetUsd()).isEqualByComparingTo("10");
        assertThat(service.report(now, "anthropic").apiKey()).isNull();
    }

    @Test void everyConnectedClaudeAccountIsListedWithItsNameAndReservation() {
        jdbc.update("INSERT INTO routing_deployments(id,name,kind,account,priority,weight,enabled,credential_file,reserved_for,updated_by) VALUES('claude-second','Second Claude','anthropic','claude-second',1,100,TRUE,'/run/control-usage-extra/claude-second','alice','test')");
        var report = service.report(now, "");
        assertThat(report.windows()).filteredOn(w -> w.account().equals("claude-second"))
                .extracting(QuotaUsageService.Window::bucket, QuotaUsageService.Window::freshness)
                .containsExactlyInAnyOrder(tuple("five_hour", "unavailable"), tuple("seven_day", "unavailable"));
        assertThat(report.accounts()).filteredOn(a -> a.account().equals("claude-second"))
                .extracting(QuotaUsageService.Account::name, QuotaUsageService.Account::reservedFor, QuotaUsageService.Account::reservedExclusive).containsExactly(tuple("Second Claude", "Alice", true));
        assertThat(report.accounts()).filteredOn(a -> a.account().equals("primary")).extracting(QuotaUsageService.Account::reservedFor).containsExactly((String) null);
        jdbc.update("UPDATE routing_deployments SET enabled=FALSE WHERE id='claude-second'");
        assertThat(service.report(now, "anthropic").windows()).noneMatch(w -> w.account().equals("claude-second"));
    }
}
