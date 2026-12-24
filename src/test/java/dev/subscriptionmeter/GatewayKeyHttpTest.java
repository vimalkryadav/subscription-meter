package dev.subscriptionmeter;

import dev.subscriptionmeter.audit.*;
import dev.subscriptionmeter.deployment.InstanceLease;
import dev.subscriptionmeter.domain.GatewayKeyUsage;
import dev.subscriptionmeter.gateway.*;
import dev.subscriptionmeter.limits.PostgresRequestLimiter;
import dev.subscriptionmeter.persistence.*;
import dev.subscriptionmeter.security.*;
import dev.subscriptionmeter.upstream.UpstreamTransport;
import dev.subscriptionmeter.web.GatewayController;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.*;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;

class GatewayKeyHttpTest {
    @Test void realKeysHaveIndependentAdmissionAndAttributeRequestsWithoutPersistingSecrets() throws Exception {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:"+UUID.randomUUID()+";MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
        new org.springframework.jdbc.datasource.init.ResourceDatabasePopulator(new org.springframework.core.io.ClassPathResource("schema.sql")).execute(ds);
        var jdbc = new JdbcTemplate(ds);
        var tx = new DataSourceTransactionManager(ds);
        var members = new MemberService(new JdbcMemberRepository(jdbc), MemberKeyVault.forSecret("v".repeat(32)));
        jdbc.update("UPDATE key_profiles SET rpm=1,concurrency=NULL WHERE id='default'");
        var original = members.create("Member", 60, 4);
        String memberId = original.member().id();
        var laptop = members.createGatewayKey(memberId, "Laptop", null);
        var blue = gateway(jdbc, tx, members, "blue");
        var green = gateway(jdbc, tx, members, "green");
        var first = call(blue, original.key());
        var second = call(green, laptop.key());
        var denied = call(green, laptop.key());
        assertThat(first.getStatus()).isEqualTo(200);
        assertThat(second.getStatus()).isEqualTo(200);
        assertThat(denied.getStatus()).isEqualTo(429);
        String extraId = laptop.gatewayKey().id(), requestId = second.getHeader("x-meter-request-id");
        assertThat(jdbc.queryForMap("SELECT member_id,gateway_key_id,member_key_prefix FROM requests WHERE id=?", requestId))
                .containsEntry("member_id", memberId).containsEntry("gateway_key_id", extraId)
                .containsEntry("member_key_prefix", laptop.gatewayKey().keyPrefix());
        assertThat(jdbc.queryForMap("SELECT gateway_key_id,request_headers,request_body FROM request_details WHERE request_id=?", requestId))
                .containsEntry("gateway_key_id", extraId).allSatisfy((column,value) -> assertThat(value.toString()).doesNotContain(laptop.key()));
        assertThat(jdbc.queryForMap("SELECT gateway_key_id,request_headers FROM gateway_access WHERE request_id=?", denied.getHeader("x-meter-request-id")))
                .containsEntry("gateway_key_id", extraId).allSatisfy((column,value) -> assertThat(value.toString()).doesNotContain(laptop.key()));
        assertThat(members.gatewayKeyUsage(memberId, Instant.EPOCH)).containsExactlyInAnyOrder(
                new GatewayKeyUsage(memberId, 1, 17, 23), new GatewayKeyUsage(extraId, 1, 17, 23));
        assertThat(call(green, original.key()).getStatus()).isEqualTo(429);
        jdbc.update("UPDATE members SET managed_by_account=? WHERE id=?", "admin", memberId);
        assertThat(call(green, original.key()).getStatus()).isEqualTo(429);
        jdbc.update("UPDATE members SET gateway_key_profile_id='admin' WHERE id=?",memberId);
        jdbc.update("UPDATE member_gateway_keys SET profile_id='admin' WHERE member_id=?",memberId);
        assertThat(call(green, original.key()).getStatus()).isEqualTo(200);
        assertThat(call(blue, laptop.key()).getStatus()).isEqualTo(200);
        assertThat(jdbc.queryForList("SELECT gateway_key_id FROM gateway_admissions WHERE member_id=? AND closed=TRUE", String.class, memberId))
                .containsExactlyInAnyOrder(memberId, memberId, extraId, extraId);
        members.revoke(memberId);
        assertThat(call(blue, original.key()).getStatus()).isEqualTo(401);
        assertThat(call(green, laptop.key()).getStatus()).isEqualTo(401);
    }

    private static MockMvc gateway(JdbcTemplate jdbc, DataSourceTransactionManager tx, MemberService members, String color) {
        var lease = new InstanceLease(jdbc, color);
        var registry = new SimpleMeterRegistry();
        var audit = new JdbcAuditStore(jdbc);
        var redact = new CredentialRedactor();
        UpstreamTransport upstream = (method,path,headers,body) -> new UpstreamTransport.Reply() {
            public int status() { return 200; }
            public Map<String,List<String>> headers() { return Map.of("content-type", List.of("application/json")); }
            private final InputStream response = new ByteArrayInputStream("{\"type\":\"message\",\"stop_reason\":\"end_turn\",\"usage\":{\"input_tokens\":17,\"output_tokens\":23}}".getBytes(StandardCharsets.UTF_8));
            public InputStream body() { return response; }
            public void close() {}
        };
        var gateway = new GatewayService(new PostgresRequestLimiter(jdbc, tx, lease, 300), upstream, new JdbcRequestLedger(jdbc, lease),
                new GatewayMetrics(registry), new AuditCaptureFactory(audit, redact, registry, "subscription", 8192, 100));
        return MockMvcBuilders.standaloneSetup(new GatewayController(members, gateway))
                .addFilters(new GatewayAccessFilter(audit, redact, registry)).build();
    }

    private static org.springframework.mock.web.MockHttpServletResponse call(MockMvc mvc, String key) throws Exception {
        return mvc.perform(post("/v1/messages").servletPath("/v1/messages").header("Authorization", "Bearer "+key)
                .contentType("application/json").content("{\"model\":\"test\",\"credential\":\""+key+"\"}"))
                .andReturn().getResponse();
    }
}
