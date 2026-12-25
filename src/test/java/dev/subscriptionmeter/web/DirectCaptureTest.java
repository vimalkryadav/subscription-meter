package dev.subscriptionmeter.web;

import dev.subscriptionmeter.audit.*;
import dev.subscriptionmeter.deployment.*;
import dev.subscriptionmeter.domain.*;
import dev.subscriptionmeter.gateway.GatewayMetrics;
import dev.subscriptionmeter.persistence.JdbcRequestLedger;
import dev.subscriptionmeter.messaging.*;
import dev.subscriptionmeter.portal.DirectVirtualKeys;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import jakarta.servlet.*;
import java.io.*;
import java.net.http.*;
import java.util.*;
import org.junit.jupiter.api.*;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.mock.web.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

class DirectCaptureTest {
    static final String KEY = "cuvk_" + "a".repeat(43);
    static final String ANSWER = "{\"status\":\"completed\",\"output_text\":\"Answer\",\"usage\":{\"input_tokens\":3,\"output_tokens\":2}}";
    final HttpClient http = mock(HttpClient.class);
    final SimpleMeterRegistry metrics = new SimpleMeterRegistry();
    final DeploymentState deployment = new DeploymentState();
    final MockHttpServletRequest request = new MockHttpServletRequest();
    MockHttpServletResponse response = new MockHttpServletResponse();
    DirectApiController controller;
    GatewayAccessFilter filter;
    JdbcTemplate jdbc;
    JdbcAuditStore store;

    @BeforeEach void setup() {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1","sa","");
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql")).execute(ds);
        jdbc = new JdbcTemplate(ds);
        jdbc.update("INSERT INTO members(id,name,key_hash,key_prefix,rpm,concurrency_limit) VALUES('owner','Owner','hash','prefix',1,1)");
        var keys = mock(DirectVirtualKeys.class);
        when(keys.owner(KEY)).thenReturn(Optional.of("owner"));
        store = spy(new JdbcAuditStore(jdbc));
        var redactor = new CredentialRedactor();
        new GatewayMetrics(metrics);
        filter = new GatewayAccessFilter(store, redactor, metrics, deployment);
        controller = new DirectApiController(keys, deployment, new JdbcRequestLedger(jdbc),
                new AuditCaptureFactory(store, redactor, metrics, "subscription", 8192, 100),
                mock(InstanceLease.class), redactor, "http://broker", http);
        request.setMethod("POST");
        request.addHeader("Authorization", "Bearer " + KEY);
        request.addHeader("X-Member-Id", "forged");
        request.setContent(("{\"model\":\"test\",\"input\":\"Question " + KEY + "\"}").getBytes());
    }
    @AfterEach void close() { controller.close(); }

    void call(String path) throws Exception {
        request.setServletPath("/api/v1/" + path);
        filter.doFilter(request, response, (req,res) -> {
            if (path.equals("responses")) controller.responses(request,response);
            else controller.embeddings(request,response);
        });
    }

    @SuppressWarnings("unchecked")
    void reply(int status, String body) throws Exception {
        HttpResponse<InputStream> upstream = mock(HttpResponse.class);
        when(upstream.statusCode()).thenReturn(status);
        when(upstream.headers()).thenReturn(HttpHeaders.of(Map.of("x-broker-call-id", List.of("call-id"),
                "content-type",List.of(body.startsWith("data:") ? "text/event-stream" : "application/json")), (k,v)->true));
        when(upstream.body()).thenReturn(new ByteArrayInputStream(body.getBytes()));
        doReturn(upstream).when(http).send(any(),any());
    }
    Map<String,Object> row() {
        return jdbc.queryForMap("SELECT r.*,d.request_headers,d.request_body,d.response_body,d.capture_state,d.event_count FROM requests r JOIN request_details d ON r.id=d.request_id");
    }

    @Test void jsonIsRedactedAndAttributedWithoutGatewayActivity() throws Exception {
        reply(200,ANSWER);
        call("responses");
        assertThat(response.getContentAsString()).isEqualTo(ANSWER);
        assertThat(row()).containsEntry("member_id","owner").containsEntry("gateway_key_id",null).containsEntry("member_key_prefix",null)
                .containsEntry("provider","openai").containsEntry("upstream_account","broker").containsEntry("client_family","direct-api")
                .containsEntry("upstream_request_id","call-id").containsEntry("input_tokens",3L).containsEntry("state","complete");
        assertThat(row().toString()).contains("Question","Answer","[REDACTED]").doesNotContain(KEY,"Authorization");
        assertThat(metrics.find("meter.requests").counters()).isEmpty();
        assertThat(metrics.find("meter.tokens").counters()).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM gateway_access",Integer.class)).isZero();
    }
    @Test void streamingPreservesFramesAndCapturesTerminalUsage() throws Exception {
        String body = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Answer\"}\n\ndata: {\"type\":\"response.completed\",\"response\":" + ANSWER + "}\n\n";
        doReturn(true).when(store).requiresAcknowledgedForwarding();
        reply(200,body);
        call("responses");
        assertThat(response.getContentAsString()).isEqualTo(body);
        assertThat(row()).containsEntry("event_count",2).containsEntry("output_tokens",2L).containsEntry("capture_state","complete");
        assertThat(jdbc.queryForList("SELECT event_data FROM request_events").toString()).contains("Answer","response.completed");
    }
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans={false,true})
    void vectorsPassThroughButNeverEnterStorage(boolean strict) throws Exception {
        doReturn(strict).when(store).requiresAcknowledgedForwarding();
        String body = "{\"data\":[{\"embedding\":[" + "0.123,".repeat(5000) + "1]}],\"usage\":{\"prompt_tokens\":9,\"total_tokens\":9}}";
        reply(200,body);
        call("embeddings");
        assertThat(response.getContentAsString()).isEqualTo(body);
        assertThat(jdbc.queryForList("SELECT event_data FROM request_events").toString()).doesNotContain("0.123");
        assertThat(jdbc.queryForObject("SELECT response_bytes FROM request_details",Long.class)).isEqualTo(body.length());
        assertThat(row()).containsEntry("input_tokens",9L).containsEntry("state","complete");
        assertThat(row().get("response_body").toString()).contains("\"embedding_count\":1","prompt_tokens").doesNotContain("0.123");
    }
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(ints={400,429,500})
    void brokerErrorsKeepPublicMappingAndInternalId(int status) throws Exception {
        reply(status,"private broker error");
        call("responses");
        assertThat(response.getStatus()).isEqualTo(status==500?502:status);
        assertThat(response.getHeader("x-broker-call-id")).isNull();
        assertThat(row()).containsEntry("state","upstream_error").containsEntry("upstream_request_id","call-id")
                .containsEntry("response_body",response.getContentAsString());
    }
    @Test void kafkaPublishesRedactedCaptureAndResultInOrder() throws Exception {
        var publisher = mock(KafkaAuditPublisher.class);
        when(publisher.ready()).thenReturn(true);
        var operations = new ArrayList<AuditOperation>();
        doAnswer(invocation -> operations.addAll(invocation.getArgument(0))).when(publisher).publish(anyList());
        var kafka = new KafkaAuditStore(publisher, store);
        var redactor = new CredentialRedactor();
        var keys = mock(DirectVirtualKeys.class);
        when(keys.owner(KEY)).thenReturn(Optional.of("owner"));
        controller.close();
        controller = new DirectApiController(keys, deployment, new KafkaRequestLedger(new JdbcRequestLedger(jdbc), publisher),
                new AuditCaptureFactory(kafka, redactor, metrics, "subscription", 8192, 100),
                mock(InstanceLease.class), redactor, "http://broker", http);
        reply(200,ANSWER);
        call("responses");
        assertThat(operations).extracting(AuditOperation::kind).containsExactly("BEGIN","HEADERS","EVENT","FINISH","RESULT");
        assertThat(operations.toString()).contains("Question","Answer","call-id").doesNotContain(KEY);
        assertThat(jdbc.queryForObject("SELECT client_family FROM requests",String.class)).isEqualTo("direct-api");
    }
    @Test void timeoutFinalizesCapture() throws Exception {
        doThrow(new HttpTimeoutException("timeout")).when(http).send(any(),any());
        call("embeddings");
        assertThat(row()).containsEntry("status_code",504).containsEntry("capture_state","upstream_error");
    }
    @Test void unavailableAuditRefusesBeforeSend() throws Exception {
        doReturn(true).when(store).requiresAcknowledgedForwarding();
        doReturn(false).when(store).ready();
        call("responses");
        assertThat(response.getStatus()).isEqualTo(503);
        verify(http,never()).send(any(),any());
    }
    @Test void clientFailureFinalizesBothRecords() throws Exception {
        reply(200,ANSWER);
        response = new MockHttpServletResponse() {
            @Override public ServletOutputStream getOutputStream() {
                return new ServletOutputStream() {
                    public void write(int b) throws IOException { throw new IOException("client gone"); }
                    public boolean isReady() { return true; }
                    public void setWriteListener(WriteListener listener) {}
                };
            }
        };
        assertThatThrownBy(()->call("responses")).isInstanceOf(IOException.class);
        assertThat(row()).containsEntry("state","disconnected").containsEntry("capture_state","disconnected");
        assertThat(deployment.active()).isZero();
    }
}
