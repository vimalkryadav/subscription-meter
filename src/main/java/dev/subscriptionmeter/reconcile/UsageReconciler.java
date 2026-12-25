package dev.subscriptionmeter.reconcile;

import static dev.subscriptionmeter.domain.RequestSource.GATEWAY;
import dev.subscriptionmeter.audit.CaptureBlobStore;
import dev.subscriptionmeter.domain.RequestResult;
import dev.subscriptionmeter.domain.Usage;
import dev.subscriptionmeter.persistence.JdbcRequestLedger;
import dev.subscriptionmeter.provider.GatewayProtocols;
import dev.subscriptionmeter.provider.ProviderProtocol;
import dev.subscriptionmeter.usage.UsageObserver;
import java.nio.charset.StandardCharsets;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Rebuilds the usage of requests whose final usage write never landed (state {@code interrupted}, no usage) from the
 * response data captured while they were delivered, using the gateway's own usage observers.
 *
 * <p>The captured stream is exactly what the gateway's observer saw: Codex-served Anthropic requests are captured after
 * the Responses-to-Anthropic translation, and request bodies stored as pieces are reassembled by
 * {@link CaptureBlobStore}. Writes go through {@link JdbcRequestLedger#finishInterrupted}, the same columns as the
 * gateway's normal finish, guarded so only rows still interrupted without usage change. Nothing is ever deleted.
 */
public final class UsageReconciler {
    public static final String VERSION = "usage-reconcile/1";
    private static final JsonMapper JSON = JsonMapper.builder().build();

    public enum Outcome {
        COMPLETE, PARTIAL, UNRECOVERABLE;
        public String label() { return name().toLowerCase(Locale.ROOT); }
    }

    /** What the captured data says about one request. {@code result} is null when nothing would be written. */
    public record Derivation(String id, boolean found, String provider, String account, String currentState,
                             boolean currentUsageSeen, Outcome outcome, RequestResult result, String reason) {
        /** Only requests still interrupted with no usage are ever changed. */
        public boolean eligible() { return found && "interrupted".equals(currentState) && !currentUsageSeen; }
    }

    public enum Action { APPLIED, WOULD_APPLY, NOT_INTERRUPTED, UNRECOVERABLE, NOT_FOUND }

    public record Report(Derivation derivation, Action action) {}

    private final JdbcTemplate jdbc;
    private final TransactionTemplate tx;
    private final JdbcRequestLedger ledger;
    private final CaptureBlobStore blobs;

    public UsageReconciler(JdbcTemplate jdbc, TransactionTemplate tx) {
        this.jdbc = jdbc; this.tx = tx;
        this.ledger = new JdbcRequestLedger(jdbc);
        this.blobs = new CaptureBlobStore(jdbc);
    }

    /** Dry run: derives and reports, changes nothing. */
    public Report inspect(String id) {
        Derivation d = derive(id, false);
        return new Report(d, action(d, false));
    }

    /** Applies one request in its own transaction, re-checking its state under a row lock. */
    public Report apply(String id) {
        return tx.execute(status -> {
            Derivation d = derive(id, true);
            Action action = action(d, true);
            if (action != Action.APPLIED) return new Report(d, action);
            Map<String, Object> previous = previousValues(id);
            if (ledger.finishInterrupted(id, d.result()) != 1)
                throw new IllegalStateException("Request " + id + " changed during reconciliation");
            jdbc.update("""
                INSERT INTO request_reconciliations(request_id,previous_state,new_state,classification,previous_values,derived_usage,tool_version)
                VALUES(?,?,?,?,?,?,?)
                """, id, d.currentState(), d.result().state(), d.outcome().label(),
                    JSON.writeValueAsString(previous), JSON.writeValueAsString(derivedJson(d)), VERSION);
            return new Report(d, action);
        });
    }

    private static Action action(Derivation d, boolean applying) {
        if (!d.found()) return Action.NOT_FOUND;
        if (!d.eligible()) return Action.NOT_INTERRUPTED;
        if (d.result() == null) return Action.UNRECOVERABLE;
        return applying ? Action.APPLIED : Action.WOULD_APPLY;
    }

    /** Throws when the audit table is missing, so an apply never runs before its migration. */
    public void requireReconciliationTable() {
        try { jdbc.queryForObject("SELECT COUNT(*) FROM request_reconciliations WHERE 1=0", Integer.class); }
        catch (RuntimeException e) {
            throw new IllegalStateException("Table request_reconciliations is missing; apply migration V022 first", e);
        }
    }

    private Map<String, Object> previousValues(String id) {
        Map<String, Object> row = jdbc.queryForMap("""
            SELECT state,status_code,duration_ms,upstream_request_id,usage_seen,input_tokens,output_tokens,
            cache_creation_input_tokens,cache_read_input_tokens,usage_components,usage_complete FROM requests WHERE %s AND id=?
            """.formatted(GATEWAY), id);
        Map<String, Object> out = new LinkedHashMap<>();
        row.forEach((key, value) -> out.put(key.toLowerCase(Locale.ROOT), value));
        return out;
    }

    private static Map<String, Object> derivedJson(Derivation d) {
        Usage u = d.result().usage();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("classification", d.outcome().label());
        out.put("state", d.result().state());
        out.put("status", d.result().status());
        out.put("duration_ms", d.result().durationMs());
        out.put("upstream_id", d.result().upstreamId());
        out.put("input", u.input()); out.put("output", u.output());
        out.put("cache_creation", u.cacheCreation()); out.put("cache_read", u.cacheRead());
        out.put("seen", u.seen()); out.put("complete", u.complete());
        out.put("components", u.components());
        out.put("reason", d.reason());
        return out;
    }

    /** Derives the result the gateway would have written, from captured data only. */
    Derivation derive(String id, boolean lock) {
        var rows = jdbc.queryForList("SELECT id,path,provider,upstream_account,state,usage_seen FROM requests WHERE " + GATEWAY + " AND id=?"
                + (lock ? " FOR UPDATE" : ""), id);
        if (rows.isEmpty()) return new Derivation(id, false, "", "", "", false, Outcome.UNRECOVERABLE, null, "no such request");
        var request = rows.getFirst();
        String path = (String) request.get("path"), state = (String) request.get("state");
        boolean seen = Boolean.TRUE.equals(request.get("usage_seen"));
        String provider = Objects.toString(request.get("provider"), ""), account = Objects.toString(request.get("upstream_account"), "");
        ProviderProtocol protocol = GatewayProtocols.forPath(path);

        var details = jdbc.queryForList("""
            SELECT member_id,response_headers,response_body,request_body,body_format,body_manifest
            FROM request_details WHERE request_id=? ORDER BY started_at DESC LIMIT 1
            """, id);
        var detail = details.isEmpty() ? null : details.getFirst();
        var events = events(id);
        var access = jdbc.queryForList("SELECT status_code,duration_ms FROM gateway_access WHERE request_id=? ORDER BY started_at DESC LIMIT 1", id);

        Map<String, String> headers = detail == null ? Map.of() : headers((String) detail.get("response_headers"));
        String responseBody = events.stream().filter(e -> e.type().equals("response_body")).map(Event::data).findFirst()
                .orElse(detail == null ? null : (String) detail.get("response_body"));
        if (responseBody != null && responseBody.isBlank()) responseBody = null;
        var streamEvents = events.stream().filter(e -> !e.type().equals("response_body") && !e.type().equals("comment")).toList();
        Boolean requested = detail == null ? null : requestedStreaming(detail);
        boolean streaming;
        String mode;
        if (headers.containsKey("content-type")) {
            streaming = headers.get("content-type").contains("text/event-stream"); mode = "response content-type";
        } else if (events.stream().anyMatch(e -> e.type().equals("response_body"))) {
            // Acknowledged (Kafka) capture stores a whole non-streaming reply as one response_body event.
            streaming = false; mode = "captured data";
        } else if (requested != null) {
            streaming = requested; mode = "request body";
        } else {
            streaming = responseBody == null && !streamEvents.isEmpty(); mode = "captured data";
        }

        UsageObserver observer = protocol.observer(streaming);
        int fed = 0;
        if (streaming) {
            for (Event e : streamEvents) {
                // An unterminated frame was never parsed by the gateway's observer either.
                if (e.truncated()) continue;
                byte[] frame = frame(e).getBytes(StandardCharsets.UTF_8);
                observer.accept(frame, frame.length);
                fed++;
            }
        } else if (responseBody != null) {
            byte[] body = responseBody.getBytes(StandardCharsets.UTF_8);
            observer.accept(body, body.length);
            observer.finishJson();
            fed = 1;
        }
        String how = (streaming ? "streaming" : "non-streaming") + " (from " + mode + ")";
        if (fed == 0)
            return new Derivation(id, true, provider, account, state, seen, Outcome.UNRECOVERABLE, null,
                    "no captured response data; " + how);
        Usage usage = observer.snapshot();
        if (!usage.seen())
            return new Derivation(id, true, provider, account, state, seen, Outcome.UNRECOVERABLE, null,
                    "captured response has no usage; " + how + ", " + fed + (streaming ? " events" : " body"));

        int status = access.isEmpty() || access.getFirst().get("status_code") == null ? 200
                : ((Number) access.getFirst().get("status_code")).intValue();
        // The gateway's own end-of-request decision (GatewayService.forward).
        String derived = status >= 400 ? "upstream_error" : observer.error() ? "stream_error"
                : !protocol.inference(path) || observer.complete() ? "complete" : "partial";
        long duration = !access.isEmpty() && access.getFirst().get("duration_ms") != null
                ? ((Number) access.getFirst().get("duration_ms")).longValue()
                : events.stream().mapToLong(Event::elapsedMs).max().orElse(0);
        String upstreamId = protocol.requestId(headers);
        upstreamId = upstreamId.substring(0, Math.min(200, upstreamId.length()));
        Outcome outcome = observer.complete() ? Outcome.COMPLETE : Outcome.PARTIAL;
        String reason = outcome == Outcome.COMPLETE
                ? (streaming ? "terminal usage event present" : "complete response body with usage") + "; " + how
                : (observer.error() ? "error after usage" : streaming ? "usage seen but stream not terminated" : "usage seen but response incomplete")
                  + "; " + how + ", " + fed + (streaming ? " events" : " body");
        var result = new RequestResult(derived, status, duration, upstreamId, usage);
        return new Derivation(id, true, provider, account, state, seen, outcome, result, reason);
    }

    record Event(int sequence, long elapsedMs, String type, String data, boolean truncated) {}

    /** Captured events in order; a sequence delivered twice by the audit pipeline is read once. */
    private List<Event> events(String id) {
        var seen = new HashSet<Integer>();
        var out = new ArrayList<Event>();
        jdbc.query("SELECT sequence,elapsed_ms,event_type,event_data,truncated FROM request_events WHERE request_id=? ORDER BY sequence,observed_at",
                rs -> {
                    int sequence = rs.getInt(1);
                    if (seen.add(sequence))
                        out.add(new Event(sequence, rs.getLong(2), rs.getString(3), rs.getString(4), rs.getBoolean(5)));
                }, id);
        return out;
    }

    /** Rebuilds the SSE frame AuditCapture split into a type and its data lines. */
    static String frame(Event e) {
        var out = new StringBuilder();
        if (!e.type().equals("message")) out.append("event: ").append(e.type()).append('\n');
        for (String line : e.data().split("\n", -1)) out.append("data: ").append(line).append('\n');
        return out.append('\n').toString();
    }

    /** Stored response headers (lower-case name to values) as the single values the gateway forwards. */
    private static Map<String, String> headers(String stored) {
        if (stored == null || stored.isBlank()) return Map.of();
        try {
            var out = new HashMap<String, String>();
            for (var entry : JSON.readTree(stored).properties()) {
                var values = new ArrayList<String>();
                JsonNode value = entry.getValue();
                if (value.isArray()) value.forEach(v -> values.add(v.asString()));
                else values.add(value.asString());
                out.put(entry.getKey().toLowerCase(Locale.ROOT), String.join(",", values));
            }
            return out;
        } catch (RuntimeException e) { return Map.of(); }
    }

    /** The client's requested mode, from the request body (reassembled from pieces when compacted). */
    private Boolean requestedStreaming(Map<String, Object> detail) {
        try {
            String body = blobs.body(String.valueOf(detail.get("member_id")), detail.get("body_format"),
                    (String) detail.get("request_body"), (String) detail.get("body_manifest"));
            if (body == null) return null;
            JsonNode stream = JSON.readTree(body).path("stream");
            return stream.isBoolean() ? stream.asBoolean() : Boolean.FALSE;
        } catch (RuntimeException e) { return null; }
    }
}
