package dev.subscriptionmeter.routing;

import dev.subscriptionmeter.upstream.UpstreamTransport;
import java.io.*;
import java.net.http.HttpResponse;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.Supplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/**
 * The routing engine for Claude Code's Anthropic requests. Deployments (Claude subscriptions, Codex logins,
 * and last of all the OpenAI API key) are filtered and ordered by {@link RoutingPolicy}; each attempt is
 * classified: transient errors are retried with backoff (and repeated failures cool a deployment down),
 * quota refusals block a deployment until its reset, context-length errors move on to other subscriptions (never
 * to the paid API key: a prompt too long for one subscription is refused rather than billed), and anything is only
 * retried elsewhere before the first byte reaches the client, so nothing is ever duplicated. Requests estimated above
 * {@link #PAID_MAX_INPUT_TOKENS} are never sent to the paid API key, whose price doubles for them.
 */
@Component
public class FallbackRouter {
    public static final String MEMBER = "x-meter-member", SESSION = "x-meter-session",
            GATEWAY_KEY = "x-meter-gateway-key", PREFERRED_DEPLOYMENT = "x-meter-preferred-deployment", CLIENT = "x-meter-client";
    private static final Logger LOG = LoggerFactory.getLogger(FallbackRouter.class);
    /**
     * Largest estimated input (tokens) ever sent to the paid API key. OpenAI bills a whole request above 272,000 input
     * tokens at double the input rate (1.5x output), so such requests are served by subscriptions or not at all.
     */
    static final long PAID_MAX_INPUT_TOKENS = 272_000;
    /** What a member sees when the paid key was skipped for size: deliberately generic, and not worth retrying. */
    static final String SESSION_LIMIT_MESSAGE = "Session limit exhausted. Please try again later.";
    private static final ExecutorService ATTEMPTS = Executors.newVirtualThreadPerTaskExecutor();

    /** Everything the engine consults, so tests can supply fakes. */
    interface Environment {
        List<Deployment> deployments();
        KeyProfiles.Policy profile(String member, String key);
        Double usedPercent(Deployment d, Instant now);
        boolean servesModel(Deployment d, String upstreamModel);
        /** Null means the primary Anthropic transport passed to {@link #route}. */
        UpstreamTransport anthropic(Deployment d);
        ResponsesTarget openai(Deployment d);
        void sleep(long millis) throws InterruptedException;
    }

    private final RoutingSettings settings;
    private final RoutingState state;
    private final DeploymentHealth health;
    private final Environment env;
    private final Supplier<Instant> clock;

    @Autowired
    public FallbackRouter(RoutingSettings settings, RoutingState state, DeploymentHealth health, DeploymentRegistry registry,
                          QuotaBalancer balancer, DeploymentClients clients, BrokerModels brokerModels, KeyProfiles profiles) {
        this(settings, state, health, new Environment() {
            public KeyProfiles.Policy profile(String member, String key) { return profiles.forKey(member, key); }
            public List<Deployment> deployments() { return registry.all(); }
            public Double usedPercent(Deployment d, Instant now) { return balancer.usedPercent(d, now); }
            public boolean servesModel(Deployment d, String model) { return clients.servesModel(d, model, brokerModels); }
            public UpstreamTransport anthropic(Deployment d) { return clients.anthropic(d); }
            public ResponsesTarget openai(Deployment d) { return clients.openai(d); }
            public void sleep(long millis) throws InterruptedException { Thread.sleep(millis); }
        }, Instant::now);
    }

    FallbackRouter(RoutingSettings settings, RoutingState state, DeploymentHealth health, Environment env, Supplier<Instant> clock) {
        this.settings = settings; this.state = state; this.health = health; this.env = env; this.clock = clock;
    }

    /** A reply produced (or re-routed) by this router, carrying where it was actually served. */
    record Routed(int status, Map<String, List<String>> headers, InputStream body, String provider, String account, String model,
                  Closeable upstream) implements UpstreamTransport.Reply {
        public String routedProvider() { return provider; }
        public String routedAccount() { return account; }
        public String servedModel() { return model; }
        public void close() throws IOException { try { body.close(); } finally { if (upstream != null) upstream.close(); } }
    }

    static Routed json(int status, Object value, String provider, String account, String model) {
        byte[] bytes = AnthropicToResponses.JSON.writeValueAsBytes(value);
        return new Routed(status, Map.of("content-type", List.of("application/json")), new ByteArrayInputStream(bytes), provider, account, model, null);
    }

    static Routed anthropicError(int status, String type, String message) {
        return json(status, Map.of("type", "error", "error", Map.of("type", type, "message", message)), "local", "gateway", null);
    }

    /** For a refusal that carried no limit headers: saying the member's limit is used up would be wrong. */
    static final String REFUSED_MESSAGE = "Claude refused this request. Send it from Claude Code, or try again later.";

    static Routed sessionLimitExhausted() { return limit(SESSION_LIMIT_MESSAGE); }

    public static Routed keyLimit() { return limit("Usage limit reached for your key. Please try again later."); }

    static Routed limit(String message) {
        var error = new LinkedHashMap<String, Object>();
        error.put("type", "rate_limit_error");
        error.put("message", message);
        var value = new LinkedHashMap<String, Object>();
        value.put("type", "error");
        value.put("error", error);
        var reply = json(429, value, "local", "gateway", null);
        var hs = new LinkedHashMap<>(reply.headers());
        hs.put("x-should-retry", List.of("false")); // Claude Code would otherwise retry a refusal that will not change soon
        return new Routed(reply.status(), hs, reply.body(), reply.provider(), reply.account(), reply.model(), null);
    }

    private static String errorType(int status) {
        return switch (status) {
            case 400, 404, 413, 422 -> "invalid_request_error";
            case 401 -> "authentication_error";
            case 403 -> "permission_error";
            case 429 -> "rate_limit_error";
            case 529, 503 -> "overloaded_error";
            default -> "api_error";
        };
    }

    private static String providerMessage(byte[] body) {
        try {
            JsonNode root = AnthropicToResponses.JSON.readTree(body);
            String m = root.path("error").path("message").asString(root.path("detail").asString(""));
            return m.length() > 500 ? m.substring(0, 500) : m;
        } catch (RuntimeException e) { return ""; }
    }

    static boolean transientStatus(int status) { return status == 529 || status == 500 || status == 502 || status == 503 || status == 504; }

    static boolean contextTooLong(byte[] body) {
        String text = new String(body, java.nio.charset.StandardCharsets.UTF_8).toLowerCase(Locale.ROOT);
        return text.contains("prompt is too long") || text.contains("context_length_exceeded") || text.contains("context window")
                || text.contains("maximum context length") || text.contains("too many tokens");
    }

    enum Kind { SUCCESS, QUOTA, REFUSED, TRANSIENT, CONTEXT, FATAL, SKIPPED, BUSY }
    record Outcome(Kind kind, Routed reply) {}

    public UpstreamTransport.Reply route(UpstreamTransport anthropic, String method, String path, Map<String, String> headers, byte[] body)
            throws IOException, InterruptedException {
        String member = headers.get(MEMBER), session = headers.get(SESSION);
        var outgoing = new HashMap<String, String>();
        headers.forEach((k, v) -> { if (!k.startsWith("x-meter-")) outgoing.put(k, v); });
        // Claude Code sends query strings such as ?beta=true; route on the path alone.
        String route = path.contains("?") ? path.substring(0, path.indexOf('?')) : path;
        boolean messages = method.equals("POST") && route.equals("/v1/messages");
        boolean counting = method.equals("POST") && route.equals("/v1/messages/count_tokens");
        String gatewayKey = headers.get(GATEWAY_KEY);
        var profile = env.profile(member, gatewayKey);
        if (!messages && !counting) {
            if (profile == null) return anthropic.send(method, path, outgoing, body);
            for (var id : profile.accounts()) {
                for (var d : env.deployments()) {
                    if (d.id().equals(id) && d.enabled() && d.anthropic())
                        return transport(d, anthropic).send(method, path, outgoing, body);
                }
            }
            return keyLimit();
        }

        var s = settings.get();
        Instant now = clock.get();
        JsonNode root = null;
        try { root = AnthropicToResponses.JSON.readTree(body); } catch (RuntimeException ignored) { }
        String model = root == null ? "" : root.path("model").asString("");
        boolean clientStreaming = root != null && root.path("stream").asBoolean(false);
        boolean explicit = ModelMapping.openAIModel(model);
        if (explicit && !s.gptModelsEnabled())
            return anthropicError(400, "invalid_request_error", "OpenAI models are turned off by your administrator. Choose a Claude model.");
        if (profile == null && !explicit && !s.fallbackEnabled()) return directClaude(anthropic, method, path, outgoing, body);

        String upstreamModel = s.mapping().upstream(model);
        boolean scoped = member != null && session != null && gatewayKey != null && !gatewayKey.equals(member);
        String sessionKey = member == null || session == null ? null : scoped
                ? "key:" + member + ":" + gatewayKey + ":" + session : member + ":" + session;
        String upstreamSession = scoped
                ? UUID.nameUUIDFromBytes(sessionKey.getBytes(java.nio.charset.StandardCharsets.UTF_8)).toString() : session;
        String assigned = explicit ? null : state.assignment(sessionKey, now);
        String strategy = RoutingPolicy.STRATEGIES.contains(s.strategy()) ? s.strategy() : "claude_first";
        long estimatedTokens = body.length / 4;
        var request = new RoutingPolicy.Request(explicit, estimatedTokens, assigned, member, headers.get(PREFERRED_DEPLOYMENT));
        java.util.function.Function<Deployment, RoutingPolicy.Signals> signals = d ->
                new RoutingPolicy.Signals(health.view(d.id()), env.usedPercent(d, now), env.servesModel(d, upstreamModel));
        var order = profile != null ? RoutingPolicy.profileOrder(env.deployments(), request, profile, signals, now)
                : RoutingPolicy.order(env.deployments(), request, strategy, signals, now)
                    .stream().filter(d -> !d.broker() || member != null).toList();

        if (counting) {
            if (order.isEmpty() || !order.getFirst().anthropic()) return estimate(body);
            var d = order.getFirst();
            var permit = health.tryAcquire(d.id(), d.maxConcurrency());
            if (permit == null) return estimate(body);
            boolean handedOff = false;
            try {
                var reply = transport(d, anthropic).send(method, path, outgoing, body);
                if (reply.status() == 429 || transientStatus(reply.status())) { reply.close(); return estimate(body); }
                Closeable upstream = () -> { try { reply.close(); } finally { close(permit); } };
                handedOff = true;
                return new Routed(reply.status(), reply.headers(), reply.body(), "anthropic", d.account(), null, upstream);
            } finally {
                if (!handedOff) close(permit);
            }
        }

        Routed claudeRefusal = null, lastFailure = null, tooLong = null;
        boolean busy = false, paidCapped = false, refused = false;
        var pending = new ArrayDeque<>(order);
        var deferred = new ArrayList<Deployment>();
        boolean rechecking = false;
        String scriptAccount = null;
        while (!pending.isEmpty() || !deferred.isEmpty()) {
            if (!deferred.isEmpty() && (pending.isEmpty() || pending.peekFirst().broker())) {
                for (int i = deferred.size() - 1; i >= 0; i--) pending.addFirst(deferred.get(i));
                deferred.clear();
                rechecking = true;
            }
            var d = pending.removeFirst();
            if (profile == null && d.broker() && busy) break;
            // A prompt a subscription refused as too long is never sent to the paid key: it would bill a huge
            // request (often a compaction) that the member's own subscriptions could not take.
            if (d.broker() && tooLong != null) continue;
            // A request above the paid input cap would be billed at the doubled long-context rate: never send it.
            if (d.broker() && estimatedTokens > PAID_MAX_INPUT_TOKENS) {
                LOG.info("paid fallback skipped: request above paid input cap ({} > {} estimated tokens, member {})",
                        estimatedTokens, PAID_MAX_INPUT_TOKENS, member);
                paidCapped = true;
                continue;
            }
            Outcome o = d.anthropic()
                    ? attemptAnthropic(d, transport(d, anthropic), method, path, outgoing,
                        assigned != null && !assigned.equals(d.id()) ? withoutThinking(body) : body, clientStreaming, s)
                    : attemptOpenAI(d, s, body, member, upstreamSession, gatewayKey);
            switch (o.kind()) {
                case SUCCESS -> { if (!explicit && !d.id().equals(scriptAccount)) state.assign(sessionKey, d.id(), clock.get()); return o.reply(); }
                case QUOTA -> { if (d.anthropic()) claudeRefusal = o.reply(); else lastFailure = o.reply(); }
                case REFUSED -> {
                    claudeRefusal = o.reply(); refused = true;
                    // Only for clients that are not Claude Code: a brief refusal must not move normal work to another model.
                    if (scriptAccount == null && profile != null && profile.scriptAccount() != null && !profile.accounts().contains(profile.scriptAccount())
                            && "unknown".equals(headers.get(CLIENT))) {
                        scriptAccount = profile.scriptAccount();
                        var only = new KeyProfiles.Policy(profile.id(), List.of(scriptAccount), false, false, null);
                        var script = RoutingPolicy.profileOrder(env.deployments(), request, only, signals, now).stream().filter(Deployment::codex).toList();
                        // After the profile's own subscriptions, before the paid API.
                        boolean paid = !pending.isEmpty() && pending.peekLast().broker();
                        var broker = paid ? pending.removeLast() : null;
                        pending.addAll(script);
                        if (broker != null) pending.addLast(broker);
                    }
                }
                case TRANSIENT -> { if (o.reply() != null) lastFailure = o.reply(); }
                case CONTEXT -> {
                    if (o.reply() != null) lastFailure = o.reply();
                    if (!d.broker() && (tooLong == null || !"anthropic".equals(tooLong.provider()))) tooLong = o.reply() != null && d.anthropic()
                            ? o.reply() : anthropicError(400, "invalid_request_error", "prompt is too long for every available subscription. "
                            + "Run /compact or start a new conversation.");
                }
                case FATAL -> { return o.reply(); }
                case BUSY -> { if (d.broker() || rechecking) busy = true; else deferred.add(d); }
                case SKIPPED -> { if (o.reply() != null) lastFailure = o.reply(); }
            }
        }
        if (profile != null) {
            if (tooLong != null) return tooLong;
            if (paidCapped) return sessionLimitExhausted();
            if (lastFailure != null && lastFailure.status() != 429 && !busy && claudeRefusal == null) return lastFailure;
            return refused ? limit(REFUSED_MESSAGE) : keyLimit();
        }
        // Precedence when nothing served: busy (503) first, since a subscription may free up within seconds; then a
        // subscription's "prompt is too long" (400), which lets Claude Code compact; then, if the paid key was the only
        // option left and the input cap skipped it, a generic non-retryable 429 that does not mention the cap; only
        // then Claude's own quota refusal, the last failure seen, and the generic message.
        if (busy) return anthropicError(503, "overloaded_error", "An upstream deployment is at its concurrency limit. Try again shortly.");
        if (tooLong != null) return tooLong; // Claude Code recognises "prompt is too long" and compacts or tells the user
        if (paidCapped) return sessionLimitExhausted();
        if (claudeRefusal != null) return claudeRefusal; // everything else is exhausted: Anthropic's own refusal
        if (lastFailure != null) return lastFailure;
        return anthropicError(429, "rate_limit_error", explicit ? "No Codex subscription can serve this model right now. Try again later or choose a Claude model for automatic routing."
                : "Claude, Codex and your OpenAI fallback budget are all unavailable right now. Try again later.");
    }

    private UpstreamTransport.Reply directClaude(UpstreamTransport transport, String method, String path,
                                                   Map<String, String> headers, byte[] body) throws IOException, InterruptedException {
        Integer cap = env.deployments().stream().filter(d -> d.id().equals("claude-primary"))
                .findFirst().map(Deployment::maxConcurrency).orElse(null);
        var permit = health.tryAcquire("claude-primary", cap);
        if (permit == null) return anthropicError(503, "overloaded_error", "The Claude subscription is at its concurrency limit. Try again shortly.");
        boolean handedOff = false;
        try {
            var reply = transport.send(method, path, headers, body);
            Closeable upstream = () -> { try { reply.close(); } finally { close(permit); } };
            handedOff = true;
            return new Routed(reply.status(), reply.headers(), reply.body(), "anthropic", "primary", null, upstream);
        } finally { if (!handedOff) close(permit); }
    }

    private static boolean modelNotFound(byte[] body) {
        try {
            var error = AnthropicToResponses.JSON.readTree(body).path("error");
            return "model_not_found".equals(error.path("code").asString("")) || "model_not_found".equals(error.path("type").asString(""));
        } catch (RuntimeException e) { return false; }
    }

    private UpstreamTransport transport(Deployment d, UpstreamTransport primary) {
        var extra = env.anthropic(d);
        return extra == null ? primary : extra;
    }

    /** Keep the admission permit until either the caller owns the reply or the abandoned worker cleans up. */
    private static <T extends AutoCloseable> T withTimeout(Callable<T> call, int seconds, AutoCloseable permit) throws Exception {
        if (seconds <= 0) {
            try { return call.call(); }
            catch (Exception | Error e) { close(permit); throw e; }
        }
        var result = new CompletableFuture<T>();
        Thread worker = Thread.startVirtualThread(() -> {
            try {
                T reply = call.call();
                if (!result.complete(reply)) {
                    try { close(reply); } finally { close(permit); }
                }
            } catch (Throwable failure) {
                close(permit);
                result.completeExceptionally(failure);
            }
        });
        try { return result.get(seconds, TimeUnit.SECONDS); }
        catch (TimeoutException | InterruptedException e) {
            if (result.completeExceptionally(e)) worker.interrupt();
            else result.thenAcceptAsync(reply -> {
                try { close(reply); } finally { close(permit); }
            }, ATTEMPTS);
            if (e instanceof InterruptedException interrupted) throw interrupted;
            throw new IOException("No response headers within " + seconds + "s");
        } catch (ExecutionException e) {
            if (e.getCause() instanceof Exception cause) throw cause;
            if (e.getCause() instanceof Error cause) throw cause;
            throw e;
        }
    }

    static long backoff(int attempt, Long retryAfterMs) {
        long base = 500L * (long) Math.pow(3, attempt); // 0.5 s, 1.5 s, 4.5 s
        return retryAfterMs != null && retryAfterMs <= 5_000 ? Math.max(base, retryAfterMs) : base;
    }

    /** Records a transient failure; true when the deployment should not be retried now. */
    private boolean giveUp(Deployment d, String reason, RoutingSettings.Values s, int attempt) {
        boolean cooled = health.transientFailure(d.id(), reason, Math.max(1, s.allowedFails()), Math.max(5, s.cooldownSeconds()), clock.get());
        if (cooled) LOG.warn("Deployment {} cooling down for {}s after repeated failures ({})", d.id(), s.cooldownSeconds(), reason);
        // A failed paid call may already have incurred charges; never replay it automatically.
        return d.broker() || cooled || attempt >= s.transientRetries();
    }

    Outcome attemptAnthropic(Deployment d, UpstreamTransport transport, String method, String path, Map<String, String> headers,
                             byte[] body, boolean streaming, RoutingSettings.Values s) throws InterruptedException {
        Outcome last = new Outcome(Kind.SKIPPED, null);
        for (int attempt = 0; ; attempt++) {
            var permit = health.tryAcquire(d.id(), d.maxConcurrency());
            if (permit == null) return new Outcome(Kind.BUSY, null);
            long started = System.nanoTime();
            UpstreamTransport.Reply reply;
            try { reply = withTimeout(() -> transport.send(method, path, headers, body), streaming ? s.firstByteTimeoutSeconds() : 0, permit); }
            catch (InterruptedException e) { throw e; }
            catch (Exception e) {
                if (giveUp(d, e.getClass().getSimpleName(), s, attempt)) return last;
                env.sleep(backoff(attempt, null));
                continue;
            }
            int status = reply.status();
            if (status < 400) {
                health.success(d.id(), (System.nanoTime() - started) / 1_000_000);
                Closeable both = () -> { try { reply.close(); } finally { close(permit); } };
                return new Outcome(Kind.SUCCESS, new Routed(status, reply.headers(), reply.body(), "anthropic", d.account(), null, both));
            }
            byte[] bytes;
            Map<String, List<String>> replyHeaders = reply.headers();
            try (reply) { bytes = reply.body().readNBytes(64 * 1024); } catch (Exception e) { bytes = new byte[0]; }
            close(permit);
            var buffered = new Routed(status, replyHeaders, new ByteArrayInputStream(bytes), "anthropic", d.account(), null, null);
            Long retryAfter = number(first(replyHeaders, "retry-after"));
            if (status == 429) {
                Long reset = number(first(replyHeaders, "anthropic-ratelimit-unified-reset"));
                Instant now = clock.get();
                if (reset == null && !"rejected".equals(first(replyHeaders, "anthropic-ratelimit-unified-status"))) {
                    // Claude also answers 429 to a single request it won't serve on a subscription (such as a plain API
                    // call). Without its limit headers that says nothing about the account, so nobody else is blocked.
                    health.otherFailure(d.id(), "HTTP 429 without limit headers");
                    LOG.warn("Deployment {} refused one request with HTTP 429 and no limit headers", d.id());
                    return new Outcome(Kind.REFUSED, buffered);
                }
                health.quotaExhausted(d.id(), reset != null ? Instant.ofEpochSecond(reset) : now.plusSeconds(retryAfter != null ? retryAfter : 30),
                        "quota: " + Objects.requireNonNullElse(first(replyHeaders, "anthropic-ratelimit-unified-representative-claim"), "rate limit"));
                return new Outcome(Kind.QUOTA, buffered);
            }
            if (transientStatus(status)) {
                last = new Outcome(Kind.TRANSIENT, buffered);
                if (giveUp(d, "HTTP " + status, s, attempt)) return last;
                env.sleep(backoff(attempt, retryAfter == null ? null : retryAfter * 1000));
                continue;
            }
            if (status == 400 && contextTooLong(bytes)) return new Outcome(Kind.CONTEXT, buffered);
            health.otherFailure(d.id(), "HTTP " + status);
            return new Outcome(Kind.FATAL, buffered);
        }
    }

    Outcome attemptOpenAI(Deployment d, RoutingSettings.Values s, byte[] body, String member, String session, String gatewayKey) throws InterruptedException {
        var tier = env.openai(d);
        AnthropicToResponses.Translation t;
        try { t = AnthropicToResponses.translate(body, s.mapping(), session, d.broker()); }
        catch (AnthropicToResponses.Unsupported e) { return new Outcome(Kind.FATAL, anthropicError(400, "invalid_request_error", e.getMessage())); }
        byte[] request = AnthropicToResponses.JSON.writeValueAsBytes(t.body());
        String label = d.codex() ? "Codex" : "OpenAI API";
        Outcome last = new Outcome(Kind.SKIPPED, null);
        for (int attempt = 0; ; attempt++) {
            var permit = health.tryAcquire(d.id(), d.maxConcurrency());
            if (permit == null) return new Outcome(Kind.BUSY, null);
            long started = System.nanoTime();
            HttpResponse<InputStream> response;
            try { response = withTimeout(() -> new ClosableResponse(tier.send(request, member, session, gatewayKey)), s.firstByteTimeoutSeconds(), permit).response(); }
            catch (InterruptedException e) { throw e; }
            catch (Exception e) {
                LOG.warn("Deployment {} unreachable ({})", d.id(), e.getClass().getSimpleName());
                if (giveUp(d, e.getClass().getSimpleName(), s, attempt)) return last;
                env.sleep(backoff(attempt, null));
                continue;
            }
            InputStream upstream = new IdleResponseBody(response.body(), permit, s.firstByteTimeoutSeconds());
            try { tier.observe(response); }
            catch (RuntimeException | Error e) { close(upstream); throw e; }
            int status = response.statusCode();
            if (status == 200) {
                health.success(d.id(), (System.nanoTime() - started) / 1_000_000);
                var converter = new ResponsesToAnthropic(t.requestedModel(), t.toolNames());
                var hs = new LinkedHashMap<String, List<String>>();
                hs.put("request-id", List.of(response.headers().firstValue("x-request-id").orElse(d.account() + "-" + UUID.randomUUID())));
                Closeable both = upstream;
                InputStream out;
                if (t.clientStreaming()) {
                    hs.put("content-type", List.of("text/event-stream"));
                    out = ResponsesToAnthropic.streaming(upstream, converter);
                } else {
                    hs.put("content-type", List.of("application/json"));
                    try { out = new ByteArrayInputStream(ResponsesToAnthropic.aggregate(upstream, converter)); }
                    catch (ResponsesToAnthropic.Failed e) {
                        // A failure reported inside the reply is still a failure: never send it with HTTP 200.
                        close(both);
                        if (contextTooLong(e.body())) return new Outcome(Kind.CONTEXT, json(400,
                                Map.of("type", "error", "error", Map.of("type", "invalid_request_error", "message", label + ": prompt is too long. " + e.getMessage())),
                                "openai", d.account(), t.upstreamModel()));
                        last = new Outcome(Kind.TRANSIENT, json(529,
                                Map.of("type", "error", "error", Map.of("type", "overloaded_error", "message", e.getMessage())), "openai", d.account(), t.upstreamModel()));
                        if (giveUp(d, "reply failed", s, attempt)) return last;
                        env.sleep(backoff(attempt, null));
                        continue;
                    }
                    catch (IOException e) {
                        close(both);
                        if (giveUp(d, "reply interrupted", s, attempt)) return last;
                        continue;
                    }
                }
                return new Outcome(Kind.SUCCESS, new Routed(200, hs, out, "openai", d.account(), t.upstreamModel(), both));
            }
            byte[] error;
            try (InputStream in = upstream) { error = in.readNBytes(64 * 1024); } catch (IOException e) { error = new byte[0]; }
            String message = providerMessage(error);
            var refusal = json(status == 429 ? 429 : status >= 500 ? 529 : status,
                    Map.of("type", "error", "error", Map.of("type", errorType(status),
                            "message", label + " refused the request" + (message.isEmpty() ? "." : ": " + message))),
                    "openai", d.account(), t.upstreamModel());
            if (status == 429) {
                Long reset = number(response.headers().firstValue("x-codex-primary-reset-at").orElse(null));
                Instant now = clock.get();
                // The broker applies member-specific budgets and rate limits; one member's 429
                // must not disable paid fallback for every other member.
                if (!d.broker()) health.quotaExhausted(d.id(), reset != null ? Instant.ofEpochSecond(reset) : now.plusSeconds(900), "quota");
                return new Outcome(Kind.QUOTA, refusal);
            }
            if (transientStatus(status)) {
                last = new Outcome(Kind.TRANSIENT, refusal);
                if (giveUp(d, "HTTP " + status, s, attempt)) return last;
                env.sleep(backoff(attempt, null));
                continue;
            }
            if (status == 400 && contextTooLong(error)) return new Outcome(Kind.CONTEXT, refusal);
            health.otherFailure(d.id(), "HTTP " + status);
            LOG.warn("Deployment {} refused with HTTP {}", d.id(), status);
            // Credential failures make this deployment unavailable. Other refusals (including
            // invalid requests and policy denials) must not be replayed on the paid tier.
            if (!d.broker() && status == 401)
                return new Outcome(Kind.SKIPPED, anthropicError(502, "api_error", "The Codex subscription could not authenticate. Contact your administrator."));
            if (d.codex() && (status == 404 || status == 400) && modelNotFound(error))
                return new Outcome(Kind.SKIPPED, refusal);
            return new Outcome(Kind.FATAL, refusal);
        }
    }

    private record ClosableResponse(HttpResponse<InputStream> response) implements AutoCloseable {
        public void close() throws IOException { response.body().close(); }
    }

    private static void close(AutoCloseable c) { try { c.close(); } catch (Exception ignored) { } }

    private static String first(Map<String, List<String>> headers, String name) {
        for (var e : headers.entrySet()) if (e.getKey() != null && e.getKey().equalsIgnoreCase(name) && !e.getValue().isEmpty()) return e.getValue().getFirst();
        return null;
    }

    private static Long number(String value) {
        if (value == null) return null;
        try { return (long) Double.parseDouble(value.strip()); } catch (NumberFormatException e) { return null; }
    }

    private static Routed estimate(byte[] body) {
        // Rough local estimate (~4 bytes per token) when the Anthropic counter is unavailable.
        return json(200, Map.of("input_tokens", Math.max(1, body.length / 4)), "local", "gateway", null);
    }

    static byte[] withoutThinking(byte[] body) {
        try {
            var root = (tools.jackson.databind.node.ObjectNode) AnthropicToResponses.JSON.readTree(body);
            root.remove("thinking");
            root.remove("context_management"); // its thinking-clearing edits require thinking to be enabled
            return AnthropicToResponses.JSON.writeValueAsBytes(root);
        } catch (RuntimeException e) { return body; }
    }
}
