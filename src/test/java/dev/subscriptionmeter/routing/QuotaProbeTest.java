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
        assertThat(probe.stale("claude-second", NOW)).isTrue();
        observed("claude-second", "seven_day_fable", NOW.minusSeconds(60));
        assertThat(probe.stale("claude-second", NOW)).isTrue(); // the model-scoped window does not count
        observed("claude-second", "five_hour", NOW.minusSeconds(2 * 3600));
        assertThat(probe.stale("claude-second", NOW)).isTrue();
        observed("claude-second", "seven_day", NOW.minusSeconds(30 * 60));
        assertThat(probe.stale("claude-second", NOW)).isFalse();
        observed("other", "seven_day", NOW.minusSeconds(60));
        assertThat(probe.stale("primary", NOW)).isTrue();
    }
}
