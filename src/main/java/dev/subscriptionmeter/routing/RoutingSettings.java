package dev.subscriptionmeter.routing;

import java.math.BigDecimal;
import java.sql.Timestamp;
import java.time.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/** Admin-controlled routing switches and model mapping; read at most every few seconds per instance. */
@Component
public class RoutingSettings {
    public record Values(boolean gptModelsEnabled, boolean fallbackEnabled, boolean codexEnabled, boolean brokerEnabled,
                         String mapOpus, String mapSonnet, String mapHaiku, BigDecimal memberWeeklyBudgetUsd,
                         String strategy, int allowedFails, int cooldownSeconds, int transientRetries, int firstByteTimeoutSeconds,
                         Instant updatedAt, String updatedBy) {
        public ModelMapping mapping() { return new ModelMapping(mapOpus, mapSonnet, mapHaiku); }
        public boolean balanced() { return "balanced".equals(strategy); }
    }

    private static final Duration TTL = Duration.ofSeconds(5);
    private final JdbcTemplate jdbc;
    private volatile Values cached;
    private volatile Instant cachedAt = Instant.EPOCH;

    public RoutingSettings(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    private static Instant instant(Object value) {
        if (value instanceof Timestamp t) return t.toInstant();
        if (value instanceof OffsetDateTime o) return o.toInstant();
        return Instant.EPOCH;
    }

    public Values get() {
        Instant now = Instant.now();
        Values v = cached;
        if (v != null && cachedAt.plus(TTL).isAfter(now)) return v;
        v = current();
        cached = v; cachedAt = now;
        return v;
    }

    // Editors need the database revision, including changes from other instances.
    Values current() {
        var r = jdbc.queryForMap("SELECT * FROM routing_settings WHERE id=1");
        return new Values(Boolean.TRUE.equals(r.get("gpt_models_enabled")), Boolean.TRUE.equals(r.get("fallback_enabled")),
                Boolean.TRUE.equals(r.get("codex_enabled")), Boolean.TRUE.equals(r.get("broker_enabled")),
                (String) r.get("map_opus"), (String) r.get("map_sonnet"), (String) r.get("map_haiku"),
                (BigDecimal) r.get("member_weekly_budget_usd"), (String) r.get("strategy"),
                ((Number) r.get("allowed_fails")).intValue(), ((Number) r.get("cooldown_seconds")).intValue(),
                ((Number) r.get("transient_retries")).intValue(), ((Number) r.get("first_byte_timeout_seconds")).intValue(),
                instant(r.get("updated_at")), (String) r.get("updated_by"));
    }

    public Values update(Values v, String actor) {
        update(v, actor, null);
        return get();
    }

    // Older clients omit the revision. For editors, compare and write in a single statement.
    boolean update(Values v, String actor, Instant expectedUpdatedAt) {
        int changed = jdbc.update("""
            UPDATE routing_settings SET gpt_models_enabled=?,fallback_enabled=?,codex_enabled=?,broker_enabled=?,map_opus=?,map_sonnet=?,map_haiku=?,
            member_weekly_budget_usd=?,strategy=?,allowed_fails=?,cooldown_seconds=?,transient_retries=?,first_byte_timeout_seconds=?,updated_at=?,updated_by=?
            WHERE id=1 AND updated_at=COALESCE(?, updated_at)
            """, v.gptModelsEnabled(), v.fallbackEnabled(), v.codexEnabled(), v.brokerEnabled(), v.mapOpus(), v.mapSonnet(), v.mapHaiku(),
                v.memberWeeklyBudgetUsd(), v.strategy(), v.allowedFails(), v.cooldownSeconds(), v.transientRetries(), v.firstByteTimeoutSeconds(),
                Timestamp.from(Instant.now()), actor, expectedUpdatedAt == null ? null : Timestamp.from(expectedUpdatedAt));
        cached = null;
        return changed == 1;
    }
}
