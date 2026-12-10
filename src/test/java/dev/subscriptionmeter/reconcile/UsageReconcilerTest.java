package dev.subscriptionmeter.reconcile;

import dev.subscriptionmeter.accounting.AccountingService;
import dev.subscriptionmeter.audit.*;
import dev.subscriptionmeter.domain.RequestResult;
import dev.subscriptionmeter.persistence.JdbcRequestLedger;
import dev.subscriptionmeter.routing.ResponsesToAnthropic;
import dev.subscriptionmeter.usage.AnthropicUsageObserver;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.sql.Timestamp;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.*;
import org.junit.jupiter.api.*;
import org.springframework.core.io.ClassPathResource;
import org.springframework.core.io.FileSystemResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.transaction.support.TransactionTemplate;
import static org.assertj.core.api.Assertions.*;

class UsageReconcilerTest {
    DriverManagerDataSource ds;
    JdbcTemplate jdbc;
    TransactionTemplate tx;
    UsageReconciler reconciler;
    final Instant started = Instant.now().minus(2, ChronoUnit.HOURS).truncatedTo(ChronoUnit.MILLIS);
    int offset;

    DriverManagerDataSource dataSource() {
        return new DriverManagerDataSource("jdbc:h2:mem:reconcile-" + UUID.randomUUID() + ";MODE=PostgreSQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    @BeforeEach void setup() {
        ds = dataSource();
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql"), new ClassPathResource("accounting-schema.sql"),
                new FileSystemResource("deploy/migrations/V022__request_reconciliations.sql")).execute(ds);
        jdbc = new JdbcTemplate(ds);
        tx = new TransactionTemplate(new DataSourceTransactionManager(ds));
        reconciler = new UsageReconciler(jdbc, tx);
        jdbc.update("INSERT INTO members(id,name,key_hash,key_prefix,rpm,concurrency_limit) VALUES('member','Example','hash','prefix',60,4)");
    }

    // ---- fixtures: captured exactly as the gateway captures, then the final writes "fail" ----

    static String sse(String... events) {
        var out = new StringBuilder();
        for (String e : events) {
            String type = e.replaceAll("(?s).*?\"type\":\"([^\"]+)\".*", "$1");
            out.append("event: ").append(type).append("\ndata: ").append(e).append("\n\n");
        }
        return out.toString();
    }

    static final String START = "{\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"model\":\"claude-opus-5-5\",\"usage\":"
            + "{\"input_tokens\":100,\"cache_creation_input_tokens\":30,\"cache_read_input_tokens\":50,\"output_tokens\":1,"
            + "\"cache_creation\":{\"ephemeral_5m_input_tokens\":30,\"ephemeral_1h_input_tokens\":0}}}}";
    static final String DELTA = "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello\"}}";
    static final String ANTHROPIC_STREAM = sse(START,
            "{\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}",
            DELTA, "{\"type\":\"content_block_stop\",\"index\":0}",
            "{\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":42}}",
            "{\"type\":\"message_stop\"}");

    /** Inserts an interrupted request and captures its response through the real AuditCapture; finish never runs. */
    String captured(String path, String provider, String requestBody, String contentType, String response, boolean acknowledged) {
        String id = UUID.randomUUID().toString();
        Instant at = started.plusSeconds(offset++);
        jdbc.update("INSERT INTO requests(id,member_id,started_at,path,model,state,provider,upstream_account) VALUES(?,'member',?,?,'claude-opus-5-5','interrupted',?,'primary')",
                id, Timestamp.from(at), path, provider);
        AuditStore store = acknowledged ? new JdbcAuditStore(jdbc) { @Override public boolean requiresAcknowledgedForwarding() { return true; } }
                : new JdbcAuditStore(jdbc);
        var context = new AuditContext(id, at, "POST", path, null, Map.of(), "127.0.0.1", "HTTP/1.1");
        var capture = new AuditCapture(store, new CredentialRedactor(), new SimpleMeterRegistry(), context, "member", "subscription",
                requestBody.getBytes(StandardCharsets.UTF_8), 8 * 1024 * 1024, 10000);
        boolean streaming = contentType.contains("text/event-stream");
        capture.headers(Map.of("content-type", List.of(contentType)), streaming);
        byte[] bytes = response.getBytes(StandardCharsets.UTF_8);
        try {
            for (int from = 0; from < bytes.length; from += 4096) {
                byte[] chunk = Arrays.copyOfRange(bytes, from, Math.min(bytes.length, from + 4096));
                if (acknowledged) capture.forward(chunk, chunk.length, (b, n) -> { });
                else capture.bytes(chunk, chunk.length);
            }
            if (acknowledged) capture.completeForwarding((b, n) -> { });
        } catch (java.io.IOException e) { throw new AssertionError(e); }
        // The instance lease later marks the abandoned capture interrupted, as in production.
        jdbc.update("UPDATE request_details SET capture_state='interrupted' WHERE request_id=?", id);
        return id;
    }

    String anthropicStreaming(String response) {
        return captured("/v1/messages", "anthropic", "{\"model\":\"claude-opus-5-5\",\"stream\":true,\"messages\":[]}", "text/event-stream", response, false);
    }

    Map<String, Object> row(String id) {
        return jdbc.queryForMap("SELECT state,status_code,usage_seen,usage_complete,usage_components,input_tokens,output_tokens,"
                + "cache_creation_input_tokens,cache_read_input_tokens,upstream_request_id FROM requests WHERE id=?", id);
    }

    int reconciliations(String id) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM request_reconciliations WHERE request_id=?", Integer.class, id);
    }

    // ---- classification ----

    @Test void anthropicStreamWithTerminalUsageIsCompleteAndWritesWhatTheGatewayWouldHave() {
        String id = anthropicStreaming(ANTHROPIC_STREAM);
        var report = reconciler.inspect(id);
        assertThat(report.action()).isEqualTo(UsageReconciler.Action.WOULD_APPLY);
        assertThat(report.derivation().outcome()).isEqualTo(UsageReconciler.Outcome.COMPLETE);
        assertThat(row(id).get("state")).isEqualTo("interrupted");

        assertThat(reconciler.apply(id).action()).isEqualTo(UsageReconciler.Action.APPLIED);

        // A control request finished by the gateway's own path: live observer over the same bytes, ledger.finish.
        var observer = new AnthropicUsageObserver(true);
        byte[] bytes = ANTHROPIC_STREAM.getBytes(StandardCharsets.UTF_8);
        observer.accept(bytes, bytes.length);
        jdbc.update("INSERT INTO requests(id,member_id,path,model) VALUES('control','member','/v1/messages','claude-opus-5-5')");
        new JdbcRequestLedger(jdbc).finish("control", new RequestResult("complete", 200, 5, "", observer.snapshot()));
        var reconciled = row(id);
        var expected = row("control");
        expected.remove("upstream_request_id"); reconciled.remove("upstream_request_id");
        assertThat(reconciled).isEqualTo(expected);
        assertThat(reconciled.get("usage_complete")).isEqualTo(true);
        assertThat(((Number) reconciled.get("input_tokens")).longValue()).isEqualTo(100);
        assertThat(((Number) reconciled.get("output_tokens")).longValue()).isEqualTo(42);
        assertThat(((Number) reconciled.get("cache_read_input_tokens")).longValue()).isEqualTo(50);

        var audit = jdbc.queryForMap("SELECT * FROM request_reconciliations WHERE request_id=?", id);
        assertThat(audit.get("previous_state")).isEqualTo("interrupted");
        assertThat(audit.get("new_state")).isEqualTo("complete");
        assertThat(audit.get("classification")).isEqualTo("complete");
        assertThat(audit.get("tool_version")).isEqualTo(UsageReconciler.VERSION);
        assertThat((String) audit.get("previous_values")).contains("\"state\":\"interrupted\"", "\"usage_seen\":false");
        assertThat((String) audit.get("derived_usage")).contains("\"input\":100", "\"output\":42", "\"classification\":\"complete\"");
    }

    @Test void codexServedStreamIsReadAfterTheResponsesTranslationTheMemberReceived() throws Exception {
        String responses = sse(
                "{\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\"}}",
                "{\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"message\"}}",
                "{\"type\":\"response.output_text.delta\",\"output_index\":0,\"delta\":\"Hi\"}",
                "{\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"Hi\"}]}}",
                "{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":1200,\"input_tokens_details\":{\"cached_tokens\":1000},\"output_tokens\":80}}}");
        byte[] translated = ResponsesToAnthropic.streaming(new ByteArrayInputStream(responses.getBytes(StandardCharsets.UTF_8)),
                new ResponsesToAnthropic("claude-opus-5-5", Map.of())).readAllBytes();
        // Acknowledged (Kafka) capture, with the response headers the HEADERS operation projects.
        String id = captured("/v1/messages", "codex", "{\"stream\":true}", "text/event-stream", new String(translated, StandardCharsets.UTF_8), true);
        jdbc.update("UPDATE request_details SET response_headers=? WHERE request_id=?",
                "{\"content-type\":[\"text/event-stream\"],\"request-id\":[\"req_codex_1\"]}", id);

        var report = reconciler.apply(id);
        assertThat(report.derivation().outcome()).isEqualTo(UsageReconciler.Outcome.COMPLETE);
        assertThat(report.derivation().provider()).isEqualTo("codex");
        var r = row(id);
        assertThat(r.get("state")).isEqualTo("complete");
        assertThat(((Number) r.get("input_tokens")).longValue()).isEqualTo(200);
        assertThat(((Number) r.get("cache_read_input_tokens")).longValue()).isEqualTo(1000);
        assertThat(((Number) r.get("output_tokens")).longValue()).isEqualTo(80);
        assertThat(r.get("upstream_request_id")).isEqualTo("req_codex_1");
    }

    @Test void openAIResponsesStreamUsesTheOpenAIObserver() {
        String stream = sse("{\"type\":\"response.created\",\"response\":{\"id\":\"resp_2\"}}",
                "{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":30,\"output_tokens\":7,\"total_tokens\":37}}}");
        String id = captured("/openai/v1/responses", "openai", "{\"stream\":true}", "text/event-stream", stream, true);
        var report = reconciler.apply(id);
        assertThat(report.derivation().outcome()).isEqualTo(UsageReconciler.Outcome.COMPLETE);
        assertThat(((Number) row(id).get("input_tokens")).longValue()).isEqualTo(30);
        assertThat((String) row(id).get("usage_components")).contains("\"total_tokens\":37");
    }

    @Test void nonStreamingJsonBodyIsComplete() {
        String body = "{\"id\":\"msg_2\",\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ok\"}],"
                + "\"stop_reason\":\"end_turn\",\"usage\":{\"input_tokens\":12,\"output_tokens\":3,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0}}";
        String id = captured("/v1/messages", "anthropic", "{\"stream\":false}", "application/json", body, true);
        var report = reconciler.apply(id);
        assertThat(report.derivation().outcome()).isEqualTo(UsageReconciler.Outcome.COMPLETE);
        assertThat(report.derivation().reason()).contains("non-streaming");
        var r = row(id);
        assertThat(r.get("state")).isEqualTo("complete");
        assertThat(r.get("usage_complete")).isEqualTo(true);
        assertThat(((Number) r.get("output_tokens")).longValue()).isEqualTo(3);
    }

    @Test void requestBodyStoredAsPiecesIsReassembled() {
        String request = new CredentialRedactor().payload("{\"model\":\"claude-opus-5-5\",\"stream\":true,\"system\":\"s\",\"messages\":[{\"role\":\"user\",\"content\":\"one\"},{\"role\":\"user\",\"content\":\"two\"}]}");
        String id = captured("/v1/messages", "anthropic", request, "text/event-stream", ANTHROPIC_STREAM, false);
        new CaptureCompactor(jdbc, tx, new SimpleMeterRegistry(), "compact", 20, 0).runBatch();
        var detail = jdbc.queryForMap("SELECT request_body,body_format FROM request_details WHERE request_id=?", id);
        assertThat(detail.get("request_body")).isNull();
        assertThat(((Number) detail.get("body_format")).intValue()).isEqualTo(CaptureBlobStore.FORMAT_MANIFEST);

        var report = reconciler.inspect(id);
        assertThat(report.derivation().outcome()).isEqualTo(UsageReconciler.Outcome.COMPLETE);
        assertThat(report.derivation().reason()).contains("streaming (from request body)");
    }

    @Test void truncatedStreamIsPartial() {
        String cut = sse(START, DELTA, DELTA);
        String id = anthropicStreaming(cut + "event: content_block_delta\ndata: {\"type\":\"content_bl");
        var report = reconciler.apply(id);
        assertThat(report.derivation().outcome()).isEqualTo(UsageReconciler.Outcome.PARTIAL);
        assertThat(report.derivation().reason()).contains("not terminated");
        var r = row(id);
        assertThat(r.get("state")).isEqualTo("partial");
        assertThat(r.get("usage_seen")).isEqualTo(true);
        assertThat(r.get("usage_complete")).isEqualTo(false);
        assertThat(((Number) r.get("input_tokens")).longValue()).isEqualTo(100);
        assertThat(((Number) r.get("output_tokens")).longValue()).isEqualTo(1);
    }

    @Test void requestsWithoutUsableDataAreUnrecoverableAndUntouched() {
        String noEvents = anthropicStreaming("");
        String noUsage = anthropicStreaming(sse(DELTA));
        String noDetails = UUID.randomUUID().toString();
        jdbc.update("INSERT INTO requests(id,member_id,path,model,state) VALUES(?,'member','/v1/messages','m','interrupted')", noDetails);
        for (String id : List.of(noEvents, noUsage, noDetails)) {
            var before = row(id);
            var report = reconciler.apply(id);
            assertThat(report.action()).isEqualTo(UsageReconciler.Action.UNRECOVERABLE);
            assertThat(report.derivation().outcome()).isEqualTo(UsageReconciler.Outcome.UNRECOVERABLE);
            assertThat(row(id)).isEqualTo(before);
            assertThat(reconciliations(id)).isZero();
        }
        assertThat(reconciler.inspect(noUsage).derivation().reason()).contains("no usage");
        assertThat(reconciler.inspect(noDetails).derivation().reason()).contains("no captured response data");
    }

    // ---- safety ----

    @Test void applyIsIdempotent() {
        String id = anthropicStreaming(ANTHROPIC_STREAM);
        assertThat(reconciler.apply(id).action()).isEqualTo(UsageReconciler.Action.APPLIED);
        var after = row(id);
        assertThat(reconciler.apply(id).action()).isEqualTo(UsageReconciler.Action.NOT_INTERRUPTED);
        assertThat(row(id)).isEqualTo(after);
        assertThat(reconciliations(id)).isEqualTo(1);
    }

    @Test void onlyListedRowsStillInterruptedWithoutUsageChange() {
        String listed = anthropicStreaming(ANTHROPIC_STREAM);
        String unlisted = anthropicStreaming(ANTHROPIC_STREAM);
        String finished = anthropicStreaming(ANTHROPIC_STREAM);
        new JdbcRequestLedger(jdbc).finish(finished, new RequestResult("complete", 200, 9, "real", new dev.subscriptionmeter.domain.Usage(1, 2, 0, 0, true)));
        String interruptedWithUsage = anthropicStreaming(ANTHROPIC_STREAM);
        jdbc.update("UPDATE requests SET usage_seen=TRUE,input_tokens=7 WHERE id=?", interruptedWithUsage);
        var unlistedBefore = row(unlisted); var finishedBefore = row(finished); var withUsageBefore = row(interruptedWithUsage);

        var out = new ByteArrayOutputStream();
        int code = UsageReconcileMain.run(new UsageReconcileMain.Options(true, List.of(listed, finished, interruptedWithUsage)), ds, new PrintStream(out, true, StandardCharsets.UTF_8));
        assertThat(code).isZero();
        assertThat(row(listed).get("state")).isEqualTo("complete");
        assertThat(row(unlisted)).isEqualTo(unlistedBefore);
        assertThat(row(finished)).isEqualTo(finishedBefore);
        assertThat(row(interruptedWithUsage)).isEqualTo(withUsageBefore);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM request_reconciliations", Integer.class)).isEqualTo(1);
        assertThat(out.toString(StandardCharsets.UTF_8)).contains("not_interrupted", "applied=1", "not_interrupted=2");
    }

    @Test void guardedWriteNeverOverwritesAFinishedRow() {
        String id = anthropicStreaming(ANTHROPIC_STREAM);
        var derived = reconciler.inspect(id).derivation().result();
        new JdbcRequestLedger(jdbc).finish(id, new RequestResult("complete", 200, 9, "real", new dev.subscriptionmeter.domain.Usage(1, 2, 0, 0, true)));
        assertThat(new JdbcRequestLedger(jdbc).finishInterrupted(id, derived)).isZero();
        assertThat(((Number) row(id).get("input_tokens")).longValue()).isEqualTo(1);
    }

    @Test void dryRunChangesNothingAndPrintsOneLinePerRequest() {
        String complete = anthropicStreaming(ANTHROPIC_STREAM);
        String partial = anthropicStreaming(sse(START));
        String empty = anthropicStreaming("");
        String unknown = UUID.randomUUID().toString();
        var before = jdbc.queryForList("SELECT * FROM requests ORDER BY id");
        var out = new ByteArrayOutputStream();
        int code = UsageReconcileMain.run(new UsageReconcileMain.Options(false, List.of(complete, partial, empty, unknown)), ds, new PrintStream(out, true, StandardCharsets.UTF_8));
        assertThat(code).isZero();
        assertThat(jdbc.queryForList("SELECT * FROM requests ORDER BY id")).isEqualTo(before);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM request_reconciliations", Integer.class)).isZero();
        String text = out.toString(StandardCharsets.UTF_8);
        assertThat(text).contains("DRY RUN", complete + "  anthropic/primary  state=interrupted -> complete  [complete]  input=100 output=42 cache_write=30 cache_read=50",
                partial + "  anthropic/primary  state=interrupted -> partial  [partial]", "complete=1", "partial=1", "unrecoverable=1",
                "Unrecoverable (left untouched): " + empty, "Not found (ids that are not requests, ignored): " + unknown,
                "Tokens that would be written: input=200 output=43");
    }

    @Test void applyRefusesToRunBeforeTheMigration() {
        jdbc.execute("DROP TABLE request_reconciliations");
        String id = anthropicStreaming(ANTHROPIC_STREAM);
        assertThatThrownBy(() -> UsageReconcileMain.run(new UsageReconcileMain.Options(true, List.of(id)), ds, new PrintStream(new ByteArrayOutputStream())))
                .hasMessageContaining("V022");
        assertThat(row(id).get("state")).isEqualTo("interrupted");
    }

    @Test void accountingReassessesAReconciledRequest() {
        String id = anthropicStreaming(ANTHROPIC_STREAM);
        var accounting = new AccountingService(jdbc);
        accounting.projectPending();
        assertThat(jdbc.queryForObject("SELECT source_usage FROM request_assessments WHERE request_id=?", String.class, id)).isNull();
        reconciler.apply(id);
        accounting.projectPending();
        var assessment = jdbc.queryForMap("SELECT source_usage,source_complete FROM request_assessments WHERE request_id=?", id);
        assertThat(assessment.get("source_usage")).isEqualTo(row(id).get("usage_components"));
        assertThat(assessment.get("source_complete")).isEqualTo(true);
    }

    // ---- ids ----

    @Test void idsComeFromUuidsInLogTextAndExplicitFlags() throws Exception {
        String a = "0f8fad5b-d9cb-469f-a165-70867728950e", b = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
        Path file = java.nio.file.Files.createTempFile("ids", ".log");
        java.nio.file.Files.writeString(file, "2026-12-01 ERROR Final audit write failed for request " + a.toUpperCase(Locale.ROOT)
                + "; reconciliation required\nnoise line\nUsage write failed for request " + a + "; pending\n");
        var options = UsageReconcileMain.parse(new String[]{"--ids-file", file.toString(), "--request-id", b}, java.io.InputStream.nullInputStream());
        assertThat(options.apply()).isFalse();
        assertThat(options.ids()).containsExactly(a, b);
        var stdin = UsageReconcileMain.parse(new String[]{"--apply", "--ids-file", "-"}, new ByteArrayInputStream(("x " + b + " y").getBytes()));
        assertThat(stdin.apply()).isTrue();
        assertThat(stdin.ids()).containsExactly(b);
        assertThatThrownBy(() -> UsageReconcileMain.parse(new String[]{"--request-id", "not-an-id"}, java.io.InputStream.nullInputStream()))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> UsageReconcileMain.parse(new String[]{}, java.io.InputStream.nullInputStream()))
                .hasMessageContaining("No request ids");
        assertThatThrownBy(() -> UsageReconcileMain.parse(new String[]{"--state", "interrupted"}, java.io.InputStream.nullInputStream()))
                .isInstanceOf(IllegalArgumentException.class);
    }
}
