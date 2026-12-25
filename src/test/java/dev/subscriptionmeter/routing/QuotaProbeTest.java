package dev.subscriptionmeter.routing;

import java.sql.Timestamp;
import java.time.Instant;
import java.util.UUID;
import org.junit.jupiter.api.*;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import static org.assertj.core.api.Assertions.*;

class QuotaProbeTest {
    static final Instant NOW = Instant.parse("2026-12-08T12:00:00Z");
    JdbcTemplate jdbc;
    QuotaProbe probe;

    @BeforeEach void setup() {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:probe" + UUID.randomUUID() + ";MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql"), new ClassPathResource("accounting-schema.sql")).execute(ds);
        jdbc = new JdbcTemplate(ds);
        probe = new QuotaProbe(new DeploymentRegistry(jdbc), null, jdbc, null);
    }

    void observed(String account, String bucket, Instant at) {
        jdbc.update("INSERT INTO provider_quota_snapshots(id,provider,upstream_account,bucket,used_percentage,observed_at,resets_at,source,trusted) VALUES(?,'anthropic',?,?,10,?,?,'upstream_headers_v1',TRUE)",
                UUID.randomUUID().toString(), account, bucket, Timestamp.from(at), Timestamp.from(at.plusSeconds(3600)));
    }

    @Test void onlyAnAccountWithoutARecentObservationIsProbed() {
        assertThat(probe.stale("anthropic", "claude-second", NOW)).isTrue();
        observed("claude-second", "seven_day_fable", NOW.minusSeconds(60));
        assertThat(probe.stale("anthropic", "claude-second", NOW)).isTrue(); // the model-scoped window does not count
        observed("claude-second", "five_hour", NOW.minusSeconds(2 * 3600));
        assertThat(probe.stale("anthropic", "claude-second", NOW)).isTrue();
        observed("claude-second", "seven_day", NOW.minusSeconds(30 * 60));
        assertThat(probe.stale("anthropic", "claude-second", NOW)).isFalse();
        observed("other", "seven_day", NOW.minusSeconds(60));
        assertThat(probe.stale("anthropic", "primary", NOW)).isTrue();
        assertThat(probe.stale("openai", "claude-second", NOW)).isTrue(); // another provider's reading does not count
    }

    @Test void readsAnIdleCodexAccountsLimitsWithoutPausingTheOtherLogins() throws Exception {
        var bodies = new java.util.concurrent.CopyOnWriteArrayList<String>();
        long reset = Instant.now().plusSeconds(86400).getEpochSecond();
        var server = com.sun.net.httpserver.HttpServer.create(new java.net.InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", x -> {
            if (x.getRequestURI().getPath().endsWith("/models")) { x.sendResponseHeaders(404, -1); x.close(); return; }
            bodies.add(new String(x.getRequestBody().readAllBytes()));
            var h = x.getResponseHeaders();
            h.add("x-codex-primary-used-percent", "100"); h.add("x-codex-primary-window-minutes", "300"); h.add("x-codex-primary-reset-at", "" + reset);
            h.add("x-codex-secondary-used-percent", "42"); h.add("x-codex-secondary-window-minutes", "10080"); h.add("x-codex-secondary-reset-at", "" + reset);
            x.sendResponseHeaders(429, -1); x.close();
        });
        server.start();
        try {
            String claims = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString("{\"https://api.openai.com/auth\":{\"chatgpt_account_id\":\"acct-1\"}}".getBytes());
            var token = java.nio.file.Files.createTempFile("codex", "token");
            java.nio.file.Files.writeString(token, "header." + claims + ".signature\n");
            jdbc.update("UPDATE routing_deployments SET enabled=FALSE");
            jdbc.update("INSERT INTO routing_deployments(id,name,kind,account,priority,weight,enabled,credential_file,updated_by) VALUES('codex-dibyo','Codex (Dibyo)','codex','codex-dibyo',1,100,TRUE,?,'test')", token.toString());
            var state = new RoutingState();
            String url = "http://127.0.0.1:" + server.getAddress().getPort() + "/codex/responses";
            var clients = new DeploymentClients(null, null, state, new QuotaBalancer(jdbc), url, "live", 5);
            var codexProbe = new QuotaProbe(new DeploymentRegistry(jdbc), clients, jdbc, null);
            codexProbe.run();
            codexProbe.run(); // fresh now, so no second request
            assertThat(bodies).hasSize(1);
            assertThat(bodies.getFirst()).contains("\"store\":false", "\"stream\":true");
            assertThat(jdbc.queryForList("SELECT bucket FROM provider_quota_snapshots WHERE provider='openai' AND upstream_account='codex-dibyo' ORDER BY bucket", String.class))
                    .containsExactly("five_hour", "seven_day");
            assertThat(state.codexBlocked(Instant.now())).isFalse();
        } finally { server.stop(0); }
    }
}
