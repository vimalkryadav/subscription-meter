package dev.subscriptionmeter;

import dev.subscriptionmeter.domain.*;
import dev.subscriptionmeter.persistence.*;
import dev.subscriptionmeter.security.MemberKeyVault;
import dev.subscriptionmeter.security.MemberService;
import java.time.Instant;
import java.util.ArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.springframework.web.server.ResponseStatusException;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import static org.assertj.core.api.Assertions.*;

class PersistenceTest {
    @Test void gatewayKeyCapAndRevocationAreSharedAcrossRepositoryInstances() throws Exception {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:gateway_keys;MODE=PostgreSQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql")).execute(ds);
        var jdbc = new JdbcTemplate(ds);
        var vault = MemberKeyVault.forSecret("v".repeat(32));
        var service = new MemberService(new JdbcMemberRepository(jdbc), vault);
        var second = new MemberService(new JdbcMemberRepository(jdbc), vault);
        var original = service.create("Alice", 7, 2);
        var other = service.create("Bob", 8, 3);
        String id = original.member().id();
        assertThatThrownBy(() -> service.createGatewayKey(id, "Paid", "openai-api-key")).hasMessageContaining("400");
        assertThatThrownBy(() -> service.createGatewayKey(id, "Unknown", "missing")).hasMessageContaining("400");
        var start = new CountDownLatch(1);
        var issued = new ArrayList<MemberService.IssuedGatewayKey>();
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var attempts = new ArrayList<Future<MemberService.IssuedGatewayKey>>();
            for (int i = 0; i < 15; i++) {
                var worker = i % 2 == 0 ? service : second;
                attempts.add(pool.submit(() -> {
                    start.await();
                    try { return worker.createGatewayKey(id, "Laptop", "claude-primary"); }
                    catch (ResponseStatusException e) { assertThat(e.getStatusCode().value()).isEqualTo(409); return null; }
                }));
            }
            start.countDown();
            for (var attempt : attempts) {
                var key = attempt.get();
                if (key != null) issued.add(key);
            }
        }
        assertThat(issued).hasSize(4);
        assertThat(service.gatewayKeys(id)).filteredOn(GatewayKey::active).hasSize(5);
        var first = issued.getFirst();
        String keyId = first.gatewayKey().id();
        assertThat(service.authenticate(first.key())).isEqualTo(new Member(id, "Alice", first.gatewayKey().keyPrefix(), true, 7, 2, keyId, "claude-primary"));
        assertThat(jdbc.queryForObject("SELECT key_hash FROM member_gateway_keys WHERE id=?", String.class, keyId)).doesNotContain(first.key());
        assertThat(first.toString()).doesNotContain(first.key());
        assertThat(service.currentKey(id)).contains(original.key());
        assertThatThrownBy(() -> service.rotateGatewayKey(other.member().id(), keyId)).hasMessageContaining("404");
        assertThatThrownBy(() -> service.revokeGatewayKey(other.member().id(), keyId)).hasMessageContaining("404");
        assertThatThrownBy(() -> service.updateGatewayKey(other.member().id(), keyId, "Not mine", null)).hasMessageContaining("404");
        service.updateGatewayKey(id, keyId, "Desktop", null);
        var rotated = service.rotateGatewayKey(id, keyId);
        assertThat(rotated.gatewayKey().label()).isEqualTo("Desktop");
        assertThat(service.authenticate(rotated.key()).gatewayKeyId()).isEqualTo(keyId);
        assertThat(service.authenticate(rotated.key()).preferredDeployment()).isNull();
        assertThatThrownBy(() -> service.authenticate(first.key())).hasMessageContaining("401");
        service.revokeGatewayKey(id, id);
        assertThat(service.find(id).active()).isTrue();
        assertThat(service.currentKey(id)).isEmpty();
        assertThatThrownBy(() -> service.authenticate(original.key())).hasMessageContaining("401");
        assertThatThrownBy(() -> service.rotate(id, 7, 2, true)).hasMessageContaining("409");
        var refilled = service.createGatewayKey(id, "Server", null);
        assertThat(service.gatewayKeys(id)).filteredOn(GatewayKey::active).hasSize(5);
        jdbc.update("INSERT INTO requests(id,member_id,path,model,gateway_key_id,input_tokens,output_tokens) VALUES('usage',?,'/v1/messages','mock',?,17,23)", id, keyId);
        jdbc.update("INSERT INTO requests(id,member_id,path,model,gateway_key_id) VALUES('unattributed',?,'/v1/messages','mock',NULL)", id);
        service.revokeGatewayKey(id, keyId);
        assertThat(service.gatewayKeyUsage(id, Instant.EPOCH)).containsExactlyInAnyOrder(new GatewayKeyUsage(keyId, 1, 17, 23), new GatewayKeyUsage(null, 1, 0, 0));
        assertThat(service.gatewayKeys(id)).filteredOn(k -> k.id().equals(keyId)).singleElement().satisfies(k -> assertThat(k.active()).isFalse());
        service.revoke(id);
        assertThatThrownBy(() -> service.authenticate(refilled.key())).hasMessageContaining("401");
        assertThatThrownBy(() -> service.createGatewayKey(id, "Blocked", null)).hasMessageContaining("409");
        var reinstated = service.rotate(id, 7, 2, false);
        assertThat(service.gatewayKeys(id)).filteredOn(GatewayKey::active).extracting(GatewayKey::id).containsExactly(id);
        assertThat(service.authenticate(reinstated.key()).id()).isEqualTo(id);
        assertThatThrownBy(() -> service.authenticate(refilled.key())).hasMessageContaining("401");
    }

    @Test void migrationAndSchemaBackfillOnlyMissingKeyLimits() {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:backfill;MODE=PostgreSQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        var schema = new ResourceDatabasePopulator(new ClassPathResource("schema.sql"));
        schema.execute(ds);
        var jdbc = new JdbcTemplate(ds);
        jdbc.update("INSERT INTO members(id,name,key_hash,key_prefix,rpm,concurrency_limit) VALUES('m','Member','hash','prefix',17,3)");
        jdbc.update("INSERT INTO member_gateway_keys(id,member_id,label,key_hash,key_prefix) VALUES('k','m','Device','other','prefix')");
        var migration = new ResourceDatabasePopulator(new org.springframework.core.io.FileSystemResource("deploy/migrations/V026__per_key_limits.sql"));
        migration.execute(ds);
        assertThat(jdbc.queryForMap("SELECT gateway_key_rpm,gateway_key_concurrency FROM members WHERE id='m'"))
                .containsEntry("gateway_key_rpm",17).containsEntry("gateway_key_concurrency",3);
        assertThat(jdbc.queryForMap("SELECT rpm,concurrency FROM member_gateway_keys WHERE id='k'"))
                .containsEntry("rpm",17).containsEntry("concurrency",3);
        jdbc.update("UPDATE members SET rpm=33, concurrency_limit=5, gateway_key_concurrency=NULL");
        jdbc.update("UPDATE member_gateway_keys SET rpm=NULL");
        schema.execute(ds);
        migration.execute(ds);
        assertThat(jdbc.queryForMap("SELECT gateway_key_rpm,gateway_key_concurrency FROM members WHERE id='m'"))
                .containsEntry("gateway_key_rpm",17).containsEntry("gateway_key_concurrency",5);
        assertThat(jdbc.queryForMap("SELECT rpm,concurrency FROM member_gateway_keys WHERE id='k'"))
                .containsEntry("rpm",33).containsEntry("concurrency",3);
    }

    @Test void revocationLedgerRecoveryAndAnalytics() {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:meter;MODE=PostgreSQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql")).execute(ds);
        var jdbc = new JdbcTemplate(ds);
        var service = new MemberService(new JdbcMemberRepository(jdbc),MemberKeyVault.forSecret("v".repeat(32)));
        var key = service.create("Alice", 60, 4);
        assertThat(service.authenticate(key.key()).name()).isEqualTo("Alice");
        assertThat(jdbc.queryForObject("SELECT key_hash FROM members", String.class)).doesNotContain(key.key());
        assertThat(jdbc.queryForObject("SELECT key_sealed FROM members", String.class)).doesNotContain(key.key());
        assertThat(service.currentKey(key.member().id())).contains(key.key());
        assertThat(MemberKeyVault.forSecret("w".repeat(32)).open(key.member().id(),
                jdbc.queryForObject("SELECT key_sealed FROM members", String.class))).isEmpty();
        var ledger = new JdbcRequestLedger(jdbc);
        ledger.begin("one", key.member().id(), "/v1/messages", "mock");
        ledger.finish("one", new RequestResult("complete", 200, 12, "up", new Usage(120, 17, 30, 80, true)));
        ledger.begin("two", key.member().id(), "/v1/messages", "mock"); ledger.markInterrupted();
        var rows = new JdbcAnalyticsReader(jdbc).summarize(Instant.EPOCH);
        assertThat(rows).hasSize(2);
        assertThat(rows).anySatisfy(row -> { assertThat(row.get("state")).isEqualTo("complete"); assertThat(((Number) row.get("output_tokens")).longValue()).isEqualTo(17); });
        var rotated = service.rotate(key.member().id(), 60, 4, true);
        assertThat(service.currentKey(key.member().id())).contains(rotated.key());
        assertThatThrownBy(() -> service.authenticate(key.key())).hasMessageContaining("401");
        service.revoke(key.member().id());
        assertThat(service.currentKey(key.member().id())).isEmpty();
        assertThatThrownBy(() -> service.authenticate(rotated.key())).hasMessageContaining("401");
    }
}
