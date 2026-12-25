package dev.subscriptionmeter.web;

import dev.subscriptionmeter.audit.*;
import dev.subscriptionmeter.deployment.*;
import dev.subscriptionmeter.domain.*;
import dev.subscriptionmeter.usage.OpenAIUsageObserver;
import dev.subscriptionmeter.portal.DirectVirtualKeys;
import jakarta.annotation.PreDestroy;
import jakarta.servlet.http.*;
import java.io.*;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.*;
import tools.jackson.core.*;
import tools.jackson.core.async.ByteArrayFeeder;
import tools.jackson.core.json.JsonFactory;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.json.JsonMapper;

/** Relays only supported direct API routes, and only for provisioned direct keys. */
@RestController
@RequestMapping("/api/v1")
public class DirectApiController {
    private static final int MAX_BODY = 1024 * 1024;
    private static final Set<String> FIELDS = Set.of("model", "input", "instructions", "max_output_tokens", "stream", "store");
    private static final JsonMapper JSON = JsonMapper.builder(JsonFactory.builder()
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION).build())
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).build();
    private final Semaphore slots = new Semaphore(16);
    private final HttpClient http;
    private final ScheduledThreadPoolExecutor deadlines = new ScheduledThreadPoolExecutor(1, Thread.ofPlatform().daemon().factory());
    private final DirectVirtualKeys keys;
    private final DeploymentState deployment;
    private final String broker;
    private final RequestLedger ledger;
    private final AuditCaptureFactory audits;
    private final InstanceLease lease;
    private final CredentialRedactor redactor;

    @org.springframework.beans.factory.annotation.Autowired
    public DirectApiController(DirectVirtualKeys keys, DeploymentState deployment,
                               RequestLedger ledger, AuditCaptureFactory audits, InstanceLease lease, CredentialRedactor redactor,
                               @Value("${meter.broker.url:http://openai-broker:8190}") String broker) {
        this(keys, deployment, ledger, audits, lease, redactor, broker,
                HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).followRedirects(HttpClient.Redirect.NEVER).build());
    }

    DirectApiController(DirectVirtualKeys keys, DeploymentState deployment, RequestLedger ledger, AuditCaptureFactory audits,
                        InstanceLease lease, CredentialRedactor redactor, String broker, HttpClient http) {
        this.http = http;
        this.keys = keys; this.deployment = deployment; this.broker = broker.replaceAll("/+$", "");
        this.ledger = ledger; this.audits = audits; this.lease = lease; this.redactor = redactor;
        deadlines.setRemoveOnCancelPolicy(true);
    }

    @PreDestroy public void close() { deadlines.shutdownNow(); http.close(); }

    @GetMapping("/models")
    public void models(HttpServletRequest request, HttpServletResponse response) throws IOException {
        relay(request, response, false);
    }

    @PostMapping(path = "/responses", consumes = MediaType.APPLICATION_JSON_VALUE)
    public void responses(HttpServletRequest request, HttpServletResponse response) throws IOException {
        relay(request, response, true);
    }

    private final Semaphore embeddingSlots = new Semaphore(4);

    @PostMapping(path = "/embeddings", consumes = MediaType.APPLICATION_JSON_VALUE)
    public void embeddings(HttpServletRequest request, HttpServletResponse response) throws IOException {
        response.setHeader("Cache-Control", "no-store");
        String auth = request.getHeader("Authorization");
        if (auth == null || !auth.matches("(?i:Bearer) cuvk_[A-Za-z0-9_-]{43}")) {
            error(response, 401, "invalid_api_key", "Direct API key is invalid or inactive"); return;
        }
        var owner = keys.owner(auth.substring(7));
        if (owner.isEmpty()) { error(response, 401, "invalid_api_key", "Direct API key is invalid or inactive"); return; }
        if (request.getQueryString() != null) { error(response, 400, "invalid_request", "Query parameters are not supported"); return; }
        if (!embeddingSlots.tryAcquire()) { response.setHeader("Retry-After", "1"); error(response, 429, "overloaded", "Embeddings capacity is busy"); return; }
        try (var tracking = deployment.enter()) {
            int limit = 8 * 1024 * 1024;
            if (request.getContentLengthLong() > limit) { error(response, 413, "request_too_large", "Request exceeds 8 MiB"); return; }
            byte[] body = request.getInputStream().readNBytes(limit + 1);
            if (body.length > limit) { error(response, 413, "request_too_large", "Request exceeds 8 MiB"); return; }
            var upstream = HttpRequest.newBuilder(URI.create(broker + "/v1/embeddings"))
                    .timeout(Duration.ofSeconds(65)).header("Authorization", auth).header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(body)).build();
            new Recording(response).send(request, owner.get(), body, upstream, true);
        } finally { embeddingSlots.release(); }
    }

    private static boolean validBody(byte[] body) {
        try {
            var json = JSON.readTree(body);
            if (json == null || !json.isObject() || !FIELDS.containsAll(json.propertyNames())) return false;
            return json.path("model").isString() && json.path("input").isString()
                && (!json.has("instructions") || json.path("instructions").isString())
                && (!json.has("max_output_tokens") || (json.path("max_output_tokens").isIntegralNumber()
                        && json.path("max_output_tokens").canConvertToInt() && json.path("max_output_tokens").asInt() > 0))
                && (!json.has("stream") || json.path("stream").isBoolean())
                && (!json.has("store") || (json.path("store").isBoolean() && !json.path("store").asBoolean()));
        } catch (RuntimeException e) { return false; }
    }

    private void relay(HttpServletRequest request, HttpServletResponse response, boolean post) throws IOException {
        response.setHeader("Cache-Control", "no-store");
        String auth = request.getHeader("Authorization");
        if (auth == null || !auth.matches("(?i:Bearer) cuvk_[A-Za-z0-9_-]{43}")) {
            error(response, 401, "invalid_api_key", "A direct virtual API key is required"); return;
        }
        if (request.getQueryString() != null) { error(response, 400, "invalid_request", "Query parameters are not supported"); return; }
        if (!slots.tryAcquire()) { error(response, 503, "overloaded", "Direct API is busy"); return; }
        try (var tracking = deployment.enter()) {
            String token = auth.substring(7);
            var owner = keys.owner(token);
            if (owner.isEmpty()) { error(response, 401, "invalid_api_key", "Direct API key is invalid or inactive"); return; }
            if (request.getContentLengthLong() > MAX_BODY) { error(response, 413, "invalid_request", "Request is too large"); return; }
            byte[] body = post ? request.getInputStream().readNBytes(MAX_BODY + 1) : new byte[0];
            if (body.length > MAX_BODY) { error(response, 413, "invalid_request", "Request is too large"); return; }
            if (post && !validBody(body)) { error(response, 400, "invalid_request", "Only stateless text Responses requests are supported"); return; }
            var builder = HttpRequest.newBuilder(URI.create(broker + (post ? "/v1/responses" : "/v1/models")))
                    .timeout(Duration.ofSeconds(45)).header("Authorization", "Bearer " + token);
            if (post) {
                builder.header("Content-Type", "application/json").POST(HttpRequest.BodyPublishers.ofByteArray(body));
                new Recording(response).send(request, owner.get(), body, builder.build(), false);
                return;
            }
            var upstream = http.send(builder.build(), HttpResponse.BodyHandlers.ofInputStream());
            try (var stream = upstream.body()) {
                var timeout = deadlines.schedule(() -> { try { stream.close(); } catch (IOException ignored) { } }, 240, TimeUnit.SECONDS);
                try {
                    int status = upstream.statusCode();
                    if (status != 200) {
                        brokerError((code, type, message) -> error(response, code, type, message), status);
                        return;
                    }
                    response.setStatus(status);
                    boolean streaming = upstream.headers().firstValue("Content-Type").orElse("").startsWith("text/event-stream");
                    response.setContentType(streaming ? "text/event-stream" : "application/json");
                    for (String header : new String[]{"x-request-id", "x-broker-call-id", "retry-after"})
                        upstream.headers().firstValue(header).ifPresent(value -> response.setHeader(header, value));
                    var out = response.getOutputStream();
                    byte[] buffer = new byte[8192];
                    for (int n; (n = stream.read(buffer)) != -1;) {
                        out.write(buffer, 0, n);
                        if (streaming) response.flushBuffer();
                    }
                } finally { timeout.cancel(false); }
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            if (!response.isCommitted()) error(response, 502, "upstream_error", "Broker request interrupted");
        } catch (IOException e) {
            if (response.isCommitted()) throw e;
            error(response, 502, "upstream_error", "Broker response unavailable");
        } finally { slots.release(); }
    }

    @FunctionalInterface private interface Failure { void send(int status, String code, String message) throws IOException; }

    private static void brokerError(Failure failure, int status) throws IOException {
        switch (status) {
            case 400, 403, 404, 422 -> failure.send(status, "request_rejected", "The broker or provider rejected this request. Check the model and request fields.");
            case 401 -> failure.send(401, "invalid_api_key", "The direct API key could not be accepted");
            case 429 -> failure.send(429, "limit_reached", "A rate, budget, or provider limit was reached");
            default -> failure.send(502, "upstream_error", "Broker response unavailable");
        }
    }

    /** One authorized POST. Admission, status mapping and response headers belong to the direct API. */
    private final class Recording {
        final HttpServletResponse response;
        final long start = System.nanoTime();
        AuditCapture capture;
        OpenAIUsageObserver observer;
        Usage usage = Usage.empty();
        String state = "gateway_error", callId = "";
        boolean begun;

        Recording(HttpServletResponse response) { this.response = response; }

        void send(HttpServletRequest request, String member, byte[] body, HttpRequest upstream, boolean embedding) throws IOException {
            var context = (AuditContext) request.getAttribute(GatewayAccessFilter.CONTEXT);
            try {
                lease.requireHealthy();
                audits.requireReady();
                String model = "";
                try { model = redactor.text(JSON.readTree(body).path("model").asString("")).replace('\0', ' '); }
                catch (RuntimeException ignored) { /* Broker validates embedding input. */ }
                ledger.begin(context.id(), member, context.path(), model.substring(0, Math.min(200, model.length())), context.startedAt());
                begun = true;
                ledger.identify(context.id(), "openai", "broker", "direct-api");
                capture = audits.begin(context, member, body);
                lease.requireHealthy();
                state = "upstream_error";
                var reply = http.send(upstream, HttpResponse.BodyHandlers.ofInputStream());
                try (var stream = reply.body()) {
                    var timeout = deadlines.schedule(() -> { try { stream.close(); } catch (IOException ignored) { } },
                            embedding ? 65 : 240, TimeUnit.SECONDS);
                    try { deliver(reply, stream, embedding); }
                    finally { timeout.cancel(false); }
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                state = "interrupted";
                capture.error(e);
                if (!response.isCommitted()) reject(502, "upstream_error", embedding ? "Embeddings request interrupted" : "Broker request interrupted");
            } catch (IOException e) {
                capture.error(e);
                if (state.equals("disconnected")) throw e;
                if (response.isCommitted()) { state = "partial"; throw e; }
                state = "upstream_error";
                if (embedding && e instanceof HttpTimeoutException) reject(504, "upstream_timeout", "Embeddings request timed out");
                else reject(502, "upstream_error", embedding ? "Embeddings response unavailable" : "Broker response unavailable");
            } catch (RuntimeException e) {
                state = "gateway_error";
                if (capture != null) capture.error(e);
                if (response.isCommitted()) throw e;
                error(response, 503, "audit_unavailable", "Audit logging temporarily unavailable");
            } finally {
                try {
                    if (capture != null) capture.finish(state);
                } catch (RuntimeException failure) {
                    deployment.persistenceFailed();
                    state = "gateway_error";
                    if (!response.isCommitted()) error(response, 503, "audit_unavailable", "Audit logging temporarily unavailable");
                } finally {
                    if (begun) try {
                        ledger.finish(context.id(), new RequestResult(state, state.equals("disconnected") && !response.isCommitted() ? 499 : response.getStatus(),
                                (System.nanoTime() - start) / 1_000_000, callId, observer == null ? usage : observer.snapshot()));
                    } catch (RuntimeException failure) { deployment.persistenceFailed(); }
                }
            }
        }

        void deliver(HttpResponse<InputStream> reply, InputStream stream, boolean embedding) throws IOException {
            var headers = reply.headers();
            callId = headers.firstValue("x-broker-call-id").filter(id -> id.length() <= 200).map(redactor::text).orElse("");
            int status = reply.statusCode();
            boolean streaming = !embedding && status == 200 && headers.firstValue("Content-Type").orElse("").startsWith("text/event-stream");
            capture.headers(headers.map(), streaming);
            if (status != 200) {
                if (embedding) {
                    if (status == 429) headers.firstValue("Retry-After").filter(v -> v.matches("[0-9]{1,9}")).ifPresent(v -> response.setHeader("Retry-After", v));
                    int mapped = Set.of(400,401,413,422,429,504).contains(status) ? status : 502;
                    reject(mapped, switch (mapped) { case 400,422 -> "invalid_request"; case 401 -> "invalid_api_key"; case 413 -> "request_too_large"; case 429 -> "limit_reached"; default -> "upstream_error"; }, "Embeddings request did not succeed");
                } else brokerError(this::reject, status);
                return;
            }
            state = "partial";
            response.setStatus(200);
            response.setContentType(streaming ? "text/event-stream" : "application/json");
            if (embedding) {
                embeddings(stream);
                state = "complete";
                return;
            }
            for (String header : new String[]{"x-request-id", "x-broker-call-id", "retry-after"})
                headers.firstValue(header).ifPresent(value -> response.setHeader(header, value));
            observer = new OpenAIUsageObserver(streaming);
            AuditCapture.Forwarder sink = (bytes, length) -> write(bytes, length, streaming);
            capture.forwardResponse(stream, observer, lease::requireHealthy, sink, ignored -> {});
            state = observer.error() ? "stream_error" : observer.complete() ? "complete" : "partial";
        }

        void write(byte[] bytes, int length, boolean streaming) throws IOException {
            try {
                response.getOutputStream().write(bytes, 0, length);
                if (streaming) response.flushBuffer();
            } catch (IOException e) { state = "disconnected"; throw e; }
        }

        void reject(int status, String code, String message) throws IOException {
            prepare(response, status);
            byte[] bytes = errorBody(code, message);
            AuditCapture.Forwarder sink = (data, n) -> write(data, n, false);
            capture.forward(bytes, bytes.length, sink);
            capture.completeForwarding(sink);
        }

        // The broker already validates the vector count and usage before returning a 200.
        void embeddings(InputStream stream) throws IOException {
            // Scan tokens alongside delivery. Never accumulate a vector or pass one to either audit transport.
            try (var parser = JSON.tokenStreamFactory().createNonBlockingByteArrayParser(ObjectReadContext.empty())) {
                var feeder = (ByteArrayFeeder) parser.nonBlockingInputFeeder();
                byte[] buffer = new byte[8192];
                // Like other JSON responses, strict transport waits for the redacted event acknowledgement.
                var pending = capture.requiresAcknowledgement() ? new ByteArrayOutputStream() : null;
                int count = 0, depth = 0;
                long prompt = 0, total = 0;
                boolean data = false, tokens = false;
                for (int n; (n = stream.read(buffer)) != -1;) {
                    lease.requireHealthy();
                    capture.observeReplacedBytes(n);
                    if (pending == null) write(buffer, n, false);
                    else {
                        if (pending.size() + n > 32 * 1024 * 1024) throw new IOException("Response size limit");
                        pending.write(buffer, 0, n);
                    }
                    feeder.feedInput(buffer, 0, n);
                    for (JsonToken token; (token = parser.nextToken()) != JsonToken.NOT_AVAILABLE;) {
                        if (token.isStructStart()) {
                            if (depth == 1) {
                                data = "data".equals(parser.currentName());
                                tokens = "usage".equals(parser.currentName());
                            }
                            if (depth == 2 && data && token == JsonToken.START_OBJECT) count++;
                            depth++;
                        } else if (token.isStructEnd()) depth--;
                        else if (depth == 2 && tokens && token == JsonToken.VALUE_NUMBER_INT) {
                            if ("prompt_tokens".equals(parser.currentName())) prompt = parser.getLongValue();
                            if ("total_tokens".equals(parser.currentName())) total = parser.getLongValue();
                        }
                    }
                }
                feeder.endOfInput();
                if (parser.nextToken() != null || depth != 0 || count == 0) throw new IOException("Incomplete embedding response");
                var components = Map.of("prompt_tokens", prompt, "total_tokens", total);
                usage = new Usage(prompt, 0, 0, 0, true, components, true);
                byte[] summary = JSON.writeValueAsBytes(Map.of("embedding_count", count, "usage", components));
                capture.replacement(summary);
                if (pending != null) {
                    lease.requireHealthy();
                    write(pending.toByteArray(), pending.size(), false);
                }
            }
        }
    }

    private static void error(HttpServletResponse response, int status, String code, String message) throws IOException {
        prepare(response, status);
        response.getOutputStream().write(errorBody(code, message));
    }

    private static void prepare(HttpServletResponse response, int status) {
        response.resetBuffer();
        response.setStatus(status);
        response.setContentType("application/json");
    }

    private static byte[] errorBody(String code, String message) {
        return ("{\"error\":{\"code\":\"" + code + "\",\"message\":\"" + message + "\"}}").getBytes(java.nio.charset.StandardCharsets.UTF_8);
    }
}
