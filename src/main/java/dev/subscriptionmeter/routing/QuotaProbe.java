package dev.subscriptionmeter.routing;

import dev.subscriptionmeter.accounting.QuotaSnapshots;
import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.time.*;
import java.util.*;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import tools.jackson.databind.json.JsonMapper;

/**
 * Keeps every Claude account's limits visible. Anthropic reports an account's five-hour and weekly usage only
 * in response headers, so an account that served nothing recently (typically a reserved overflow account)
 * would show no current limits. When an enabled account has no observation for an hour, one minimal request
 * (a few tokens on the smallest model) reads them. Its headers are stored like any other observation.
 */
@Component
public class QuotaProbe {
    private static final Logger LOG = LoggerFactory.getLogger(QuotaProbe.class);
    static final Duration STALE = Duration.ofHours(1);
    private static final JsonMapper JSON = JsonMapper.builder().build();
    private static final byte[] BODY = """
        {"model":"claude-haiku-4-5","max_tokens":1,"system":"You are Claude Code, Anthropic's official CLI for Claude.","messages":[{"role":"user","content":"ok"}]}
        """.strip().getBytes(StandardCharsets.UTF_8);
    private final DeploymentRegistry registry;
    private final DeploymentClients clients;
    private final JdbcTemplate jdbc;
    private final dev.subscriptionmeter.upstream.JdkUpstreamTransport primary;

    public QuotaProbe(DeploymentRegistry registry, DeploymentClients clients, JdbcTemplate jdbc,
                      dev.subscriptionmeter.upstream.JdkUpstreamTransport primary) {
        this.registry = registry; this.clients = clients; this.jdbc = jdbc; this.primary = primary;
    }

    @Scheduled(fixedDelayString = "${meter.quota-probe.interval-ms:600000}", initialDelayString = "${meter.quota-probe.initial-delay-ms:120000}")
    public void run() {
        Instant now = Instant.now();
        for (var d : registry.all()) {
            if (!d.enabled() || !d.anthropic()) continue;
            try { if (stale(d.account(), now)) probe(d, now); }
            catch (Exception e) { LOG.warn("Quota probe for {} failed: {}", d.id(), e.getClass().getSimpleName()); }
        }
    }

    boolean stale(String account, Instant now) {
        Timestamp last = jdbc.queryForObject("""
            SELECT MAX(observed_at) FROM provider_quota_snapshots WHERE provider='anthropic' AND upstream_account=? AND trusted=TRUE AND bucket IN ('five_hour','seven_day')
            """, Timestamp.class, account);
        return last == null || last.toInstant().plus(STALE).isBefore(now);
    }

    void probe(Deployment d, Instant now) throws Exception {
        var transport = clients.anthropic(d);
        dev.subscriptionmeter.upstream.UpstreamTransport t = transport == null ? primary : transport;
        var headers = Map.of("anthropic-version", "2023-06-01", "anthropic-beta", "oauth-2025-04-20", "content-type", "application/json");
        try (var reply = t.send("POST", "/v1/messages", headers, BODY)) {
            reply.body().readAllBytes();
            var limits = new TreeMap<String, List<String>>();
            reply.headers().forEach((k, v) -> { if (k.toLowerCase(Locale.ROOT).startsWith("anthropic-ratelimit-unified-")) limits.put(k.toLowerCase(Locale.ROOT), v); });
            if (limits.isEmpty()) { LOG.info("Quota probe for {} got HTTP {} without limit headers", d.id(), reply.status()); return; }
            new QuotaSnapshots(jdbc).recordHeaders("anthropic", d.account(), JSON.writeValueAsString(limits), now);
        }
    }
}
