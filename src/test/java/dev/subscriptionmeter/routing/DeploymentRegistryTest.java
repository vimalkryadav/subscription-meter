package dev.subscriptionmeter.routing;

import java.util.UUID;
import org.junit.jupiter.api.*;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import static org.assertj.core.api.Assertions.*;

class DeploymentRegistryTest {
    static final String MEMBER = "11111111-1111-1111-1111-111111111111";
    JdbcTemplate jdbc;
    DeploymentRegistry registry;

    @BeforeEach void setup() {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:registry" + UUID.randomUUID() + ";MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql")).execute(ds);
        jdbc = new JdbcTemplate(ds);
        registry = new DeploymentRegistry(jdbc);
        jdbc.update("INSERT INTO members(id,name,key_hash,key_prefix,rpm,concurrency_limit) VALUES(?,'Alice','a','sm_a',60,4)", MEMBER);
        jdbc.update("INSERT INTO members(id,name,key_hash,key_prefix,rpm,concurrency_limit,active) VALUES('gone','Gone','g','sm_g',60,4,FALSE)");
    }

    static Deployment extra(String reservedFor) {
        return new Deployment("claude-alice", "Alice's Claude", "anthropic", "claude-alice", 1, 100, true, null, null,
                "/run/control-usage-extra/claude-alice", reservedFor);
    }

    @Test void anExtraAccountCanBeReservedForOneActiveMember() throws Exception {
        registry.save(extra(MEMBER), true, "admin");
        assertThat(registry.find("claude-alice").orElseThrow().reservedFor()).isEqualTo(MEMBER);
        registry.save(extra(null), false, "admin");
        assertThat(registry.find("claude-alice").orElseThrow().reserved()).isFalse();
        assertThatThrownBy(() -> registry.save(extra("gone"), false, "admin")).hasMessageContaining("active member");
    }

    @Test void sharedPrimaryAccountsCannotBeReserved() {
        var primary = new Deployment("claude-primary", "Claude subscription", "anthropic", "primary", 1, 100, true, null, null, null, MEMBER);
        assertThatThrownBy(() -> registry.save(primary, false, "admin")).hasMessageContaining("extra Claude or Codex");
    }

    @Test void sharingASpareReservationRoundTripsAndExistingRowsStayExclusive() throws Exception {
        // A row written before the option existed (as by V019) reads back as "only them" with the default threshold.
        jdbc.update("INSERT INTO routing_deployments(id,name,kind,account,priority,weight,enabled,credential_file,reserved_for,updated_by) "
                + "VALUES('claude-second','Second','anthropic','claude-second',1,100,TRUE,'/run/control-usage-extra/claude-second',?,'test')", MEMBER);
        var legacy = registry.find("claude-second").orElseThrow();
        assertThat(legacy.reservedExclusive()).isTrue();
        assertThat(legacy.spareBelowPercent()).isEqualTo(Deployment.DEFAULT_SPARE_BELOW_PERCENT);

        var lent = new Deployment("claude-alice", "Alice's Claude", "anthropic", "claude-alice", 1, 100, true, null, null,
                "/run/control-usage-extra/claude-alice", MEMBER, false, 70);
        registry.save(lent, true, "admin");
        var saved = registry.find("claude-alice").orElseThrow();
        assertThat(saved.reservedExclusive()).isFalse();
        assertThat(saved.spareBelowPercent()).isEqualTo(70);
        registry.save(extra(MEMBER), false, "admin");
        assertThat(registry.find("claude-alice").orElseThrow().reservedExclusive()).isTrue();
        var silly = new Deployment("claude-alice", "Alice's Claude", "anthropic", "claude-alice", 1, 100, true, null, null,
                "/run/control-usage-extra/claude-alice", MEMBER, false, 5);
        assertThatThrownBy(() -> registry.save(silly, false, "admin")).hasMessageContaining("10-100%");
    }
}
