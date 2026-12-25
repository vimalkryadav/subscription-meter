package dev.subscriptionmeter.routing;

import dev.subscriptionmeter.broker.BrokerStore;
import dev.subscriptionmeter.upstream.UpstreamTransport;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import java.io.*;
import java.math.BigDecimal;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.SSLSession;
import org.junit.jupiter.api.*;
import static org.assertj.core.api.Assertions.*;

class FallbackRouterTest {
    static final String SSE_OK = "data: {\"type\":\"response.created\"}\n\n"
            + "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"type\":\"message\"}}\n\n"
            + "data: {\"type\":\"response.output_text.delta\",\"output_index\":0,\"delta\":\"hi\"}\n\n"
            + "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":10,\"output_tokens\":2}}}\n\n";
    static final Instant START = Instant.parse("2026-11-25T12:00:00Z");
    static final long RESET = START.plusSeconds(3600).getEpochSecond();
    final AtomicReference<Instant> now = new AtomicReference<>(START);

    record Values(boolean gpt, boolean fallback, String strategy, int allowedFails, int cooldown, int retries, int timeout) {
        Values(boolean gpt, boolean fallback) { this(gpt, fallback, "claude_first", 3, 60, 2, 90); }
        Values strategy(String s) { return new Values(gpt, fallback, s, allowedFails, cooldown, retries, timeout); }
    }

    static Deployment dep(String id, String kind, String account, int priority) {
        return new Deployment(id, id, kind, account, priority, 100, true, null, null, null);
    }

    Values values;
    RoutingState state;
    DeploymentHealth health;
    FakeTier codex, broker;
    FakeAnthropic anthropic, claude2;
    List<Deployment> deployments;
    final Map<String, Double> used = new HashMap<>();
    final Set<String> notServing = new HashSet<>();
    final List<Long> sleeps = new ArrayList<>();
    FallbackRouter router;
    KeyProfiles.Policy profile;

    static final class FakeTier implements ResponsesTarget {
        final String account; final List<String> bodies = new ArrayList<>(); final Deque<Integer> statuses = new ArrayDeque<>();
        int status = 200; String body = SSE_OK, okBody = SSE_OK; long delayMs;
        java.util.function.Function<String, HttpResponse<InputStream>> admission;
        FakeTier(String account) { this.account = account; }
        public String account() { return account; }
        public boolean available() { return true; }
        public HttpResponse<InputStream> send(byte[] b, String member, String session) throws IOException {
            bodies.add(new String(b, StandardCharsets.UTF_8));
            if (admission != null) return admission.apply(member);
            if (delayMs > 0) try { Thread.sleep(delayMs); } catch (InterruptedException e) { throw new IOException(e); }
            int code = statuses.isEmpty() ? status : statuses.removeFirst();
            return response(code, code == 200 ? okBody : body);
        }
    }

    static final class FakeAnthropic implements UpstreamTransport {
        final List<Map<String, String>> calls = new ArrayList<>(); final List<String> bodies = new ArrayList<>(); final Deque<Integer> statuses = new ArrayDeque<>();
        int status = 200; String errorBody = "{\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\"}}";
        Map<String, List<String>> headers = Map.of("content-type", List.of("application/json"));
        public Reply send(String method, String path, Map<String, String> h, byte[] body) {
            calls.add(h); bodies.add(new String(body, StandardCharsets.UTF_8));
            int code = statuses.isEmpty() ? status : statuses.removeFirst();
            byte[] bytes = (code == 200 ? "{\"type\":\"message\"}" : errorBody).getBytes();
            var hs = headers;
            return new Reply() {
                public int status() { return code; }
                public Map<String, List<String>> headers() { return hs; }
                public InputStream body() { return new ByteArrayInputStream(bytes); }
                public void close() { }
            };
        }
    }

    static HttpResponse<InputStream> response(int status, String body) {
        return new HttpResponse<>() {
            public int statusCode() { return status; }
            public HttpRequest request() { return null; }
            public Optional<HttpResponse<InputStream>> previousResponse() { return Optional.empty(); }
            public HttpHeaders headers() { return HttpHeaders.of(Map.of(), (a, b) -> true); }
            public InputStream body() { return new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)); }
            public Optional<SSLSession> sslSession() { return Optional.empty(); }
            public java.net.URI uri() { return java.net.URI.create("http://x"); }
            public HttpClient.Version version() { return HttpClient.Version.HTTP_1_1; }
        };
    }

    @BeforeEach void setUp() {
        values = new Values(true, true);
        state = new RoutingState();
        health = new DeploymentHealth(null, new java.time.Clock() {
            public java.time.ZoneId getZone() { return java.time.ZoneOffset.UTC; }
            public java.time.Clock withZone(java.time.ZoneId zone) { return this; }
            public Instant instant() { return now.get(); }
        });
        codex = new FakeTier("codex"); broker = new FakeTier("broker");
        anthropic = new FakeAnthropic(); claude2 = new FakeAnthropic();
        deployments = new ArrayList<>(List.of(dep("claude-primary", "anthropic", "primary", 1), dep("codex-primary", "codex", "codex", 1),
                dep("openai-api-key", "broker", "broker", 2)));
        RoutingSettings settings = new RoutingSettings(null) {
            @Override public RoutingSettings.Values get() {
                return new RoutingSettings.Values(values.gpt(), values.fallback(), true, true, "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna",
                        BigDecimal.TEN, values.strategy(), values.allowedFails(), values.cooldown(), values.retries(), values.timeout(), Instant.EPOCH, "test");
            }
        };
        var env = new FallbackRouter.Environment() {
            public KeyProfiles.Policy profile(String member, String key) { return profile; }
            public List<Deployment> deployments() { return deployments; }
            public Double usedPercent(Deployment d, Instant at) { return used.get(d.id()); }
            public boolean servesModel(Deployment d, String model) { return !notServing.contains(d.id() + ":" + model); }
            public UpstreamTransport anthropic(Deployment d) { return d.id().equals("claude-primary") ? null : claude2; }
            public ResponsesTarget openai(Deployment d) { return d.broker() ? broker : codex; }
            public void sleep(long millis) { sleeps.add(millis); }
        };
        router = new FallbackRouter(settings, state, health, env, now::get);
    }

    static Map<String, String> headers(String session) {
        var h = new HashMap<String, String>(Map.of("content-type", "application/json", FallbackRouter.MEMBER, "m1"));
        if (session != null) h.put(FallbackRouter.SESSION, session);
        return h;
    }

    static byte[] request(String model, boolean stream) {
        return ("{\"model\":\"" + model + "\",\"max_tokens\":100,\"stream\":" + stream + ",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}").getBytes();
    }

    static byte[] thinkingRequest(String model) {
        return ("{\"model\":\"" + model + "\",\"max_tokens\":100,\"stream\":true,\"thinking\":{\"type\":\"enabled\",\"budget_tokens\":2000},"
                + "\"context_management\":{\"edits\":[{\"type\":\"clear_thinking_20251015\"}]},\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}").getBytes();
    }

    UpstreamTransport.Reply send(String session, String model) throws Exception {
        return router.route(anthropic, "POST", "/v1/messages", headers(session), request(model, true));
    }

    static String body(UpstreamTransport.Reply reply) throws IOException { return new String(reply.body().readAllBytes(), StandardCharsets.UTF_8); }

    void claudeOutOfQuota() {
        anthropic.status = 429;
        anthropic.headers = Map.of("anthropic-ratelimit-unified-status", List.of("rejected"), "anthropic-ratelimit-unified-reset", List.of(String.valueOf(RESET)));
    }

    // ---- Existing behaviour ----

    @Test void profileFiltersBeforeScoringAndIgnoresReservationsHintsAndPriority() throws Exception {
        values = new Values(true, false);
        deployments.add(new Deployment("extra", "Extra", "anthropic", "extra", 9, 100, true, null, null, null, "other"));
        profile = new KeyProfiles.Policy("test", List.of("missing", "extra", "codex-primary"), false, false, null);
        used.put("extra", 95.0);
        var h = headers("same");
        h.put(FallbackRouter.PREFERRED_DEPLOYMENT, "claude-primary");
        state.assign("m1:same", "claude-primary", now.get());
        try (var reply = router.route(anthropic, "POST", "/v1/messages", h, request("claude-opus-5-5", true))) {
            assertThat(reply.routedAccount()).isEqualTo("extra");
        }
        profile = new KeyProfiles.Policy("test", profile.accounts(), true, false, null);
        try (var reply = send("same", "claude-opus-5-5")) { assertThat(reply.routedAccount()).isEqualTo("extra"); }
        try (var reply = send("new", "claude-opus-5-5")) { assertThat(reply.routedAccount()).isEqualTo("codex"); }
        used.put("extra", 100.0);
        used.put("codex-primary", 100.0);
        try (var reply = send("same", "claude-opus-5-5")) {
            assertThat(reply.status()).isEqualTo(429);
            assertThat(reply.headers()).containsEntry("x-should-retry", List.of("false"));
            assertThat(body(reply)).contains("Usage limit reached for your key. Please try again later.");
        }
        assertThat(anthropic.calls).isEmpty();
        assertThat(broker.bodies).isEmpty();
    }

    @Test void oneRefusedRequestNeverBlocksTheAccountForOthers() throws Exception {
        deployments.add(new Deployment("claude-second", "Second", "anthropic", "second", 1, 100, true, null, null, null));
        profile = new KeyProfiles.Policy("test", List.of("claude-primary", "claude-second"), true, false, null);
        anthropic.status = 429; claude2.status = 429; // no limit headers, as for a plain API call
        try (var reply = send("plain", "claude-opus-5-5")) {
            assertThat(reply.status()).isEqualTo(429);
            assertThat(body(reply)).contains("Claude refused this request").doesNotContain("Usage limit reached");
        }
        assertThat(anthropic.calls).hasSize(1);
        assertThat(claude2.calls).hasSize(1);
        anthropic.status = 200; claude2.status = 200;
        try (var reply = send("someone-else", "claude-opus-5-5")) { assertThat(reply.status()).isEqualTo(200); }

        // The same call is answered by Codex when the profile has it.
        anthropic.status = 429; claude2.status = 429;
        profile = new KeyProfiles.Policy("test", List.of("claude-primary", "claude-second", "codex-primary"), false, false, null);
        try (var reply = send("plain", "claude-opus-5-5")) { assertThat(reply.routedAccount()).isEqualTo("codex"); }

        // A real limit still blocks the account until its reset.
        profile = new KeyProfiles.Policy("test", List.of("claude-primary"), true, false, null);
        claudeOutOfQuota();
        try (var reply = send("s1", "claude-opus-5-5")) { assertThat(body(reply)).contains("Usage limit reached"); }
        int calls = anthropic.calls.size();
        try (var reply = send("s2", "claude-opus-5-5")) { assertThat(reply.status()).isEqualTo(429); }
        assertThat(anthropic.calls).hasSize(calls);
    }

    @Test void onlyAScriptCallThatClaudeRefusesReachesTheScriptAccount() throws Exception {
        profile = new KeyProfiles.Policy("test", List.of("claude-primary"), true, true, null, "codex-primary");
        var script = headers(null);
        script.put(FallbackRouter.CLIENT, "unknown");
        var claudeCode = headers("s1");
        claudeCode.put(FallbackRouter.CLIENT, "claude-code");
        String model = "claude-opus-5-5";
        // Claude answers: nothing changes for anyone.
        assertThat(routeAccount(script, model)).isEqualTo("primary");
        anthropic.status = 429; // refused without limit headers
        assertThat(routeAccount(script, model)).isEqualTo("codex");
        assertThat(broker.bodies).isEmpty();
        assertThat(anthropic.calls).allSatisfy(h -> assertThat(h).doesNotContainKey(FallbackRouter.CLIENT));
        // The same refusal never sends Claude Code to the script account.
        profile = new KeyProfiles.Policy("test", List.of("claude-primary"), true, false, null, "codex-primary");
        int served = codex.bodies.size();
        try (var reply = router.route(anthropic, "POST", "/v1/messages", claudeCode, request(model, true))) { assertThat(reply.status()).isEqualTo(429); }
        // Nor does a used-up script account, or a profile with it turned off.
        used.put("codex-primary", 100.0);
        try (var reply = router.route(anthropic, "POST", "/v1/messages", script, request(model, true))) { assertThat(reply.status()).isEqualTo(429); }
        used.clear();
        profile = new KeyProfiles.Policy("test", List.of("claude-primary"), true, false, null);
        try (var reply = router.route(anthropic, "POST", "/v1/messages", script, request(model, true))) { assertThat(reply.status()).isEqualTo(429); }
        // Claude's real limit is a limit, for scripts too.
        profile = new KeyProfiles.Policy("test", List.of("claude-primary"), true, false, null, "codex-primary");
        claudeOutOfQuota();
        try (var reply = router.route(anthropic, "POST", "/v1/messages", script, request(model, true))) { assertThat(body(reply)).contains("Usage limit reached"); }
        assertThat(codex.bodies).hasSize(served);
    }

    @Test void profileAllowsPaidAfterSaturationButNeverAfterContextOrSizeRefusal() throws Exception {
        deployments.set(0, new Deployment("claude-primary","Claude","anthropic","primary",1,100,true,1,null,null));
        profile = new KeyProfiles.Policy("test",List.of("claude-primary"),false,true,null);
        try (var held = health.tryAcquire("claude-primary",1); var reply = send("busy","claude-opus-5-5")) {
            assertThat(reply.routedAccount()).isEqualTo("broker");
        }
        anthropic.status = 400;
        anthropic.errorBody = CLAUDE_TOO_LONG;
        try (var reply = send("long","claude-opus-5-5")) {
            assertThat(reply.status()).isEqualTo(400);
            assertThat(body(reply)).contains("prompt is too long");
        }
        used.put("claude-primary",100.0);
        try (var reply = router.route(anthropic,"POST","/v1/messages",headers("huge"),largeRequest(true))) {
            assertThat(reply.status()).isEqualTo(429);
            assertThat(reply.headers()).containsEntry("x-should-retry",List.of("false"));
        }
        assertThat(codex.bodies).isEmpty();
        assertThat(broker.bodies).hasSize(1);
    }

    @Test void profilePotIsSharedAcrossMembersAndPreservesSpendWhenKeysMove() throws Exception {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:pot-" + UUID.randomUUID()
                + ";MODE=PostgreSQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql")).execute(ds);
        var jdbc = new JdbcTemplate(ds);
        var store = new BrokerStore(jdbc, Optional::empty);
        jdbc.update("UPDATE key_profiles SET paid_weekly_budget_usd=1 WHERE id='default'");
        var credentials = new HashMap<String,BrokerStore.Key>();
        for (String member : List.of("m1","m2")) {
            jdbc.update("INSERT INTO members(id,name,key_prefix,key_hash,rpm,concurrency_limit) VALUES(?,?,?, ?,1,1)",member,member,member,member);
            var issued = store.create("Fallback","member_fallback",member,BigDecimal.ZERO,1,null,1000,null,"test");
            jdbc.update("INSERT INTO member_broker_keys(member_id,broker_key_id,key_sealed) VALUES(?,?,'sealed')",member,issued.id());
            credentials.put(member,store.authenticate(issued.key(),START).orElseThrow());
        }
        jdbc.update("INSERT INTO member_gateway_keys(id,member_id,label,key_hash,key_prefix) VALUES('extra','m2','Laptop','extra','prefix')");
        var ids = Map.of("m1","m1","m2","extra");
        broker.admission = member -> {
            var check = store.admitGateway(credentials.get(member),"gpt-6.2-sol",true,BigDecimal.ONE,now.get(),ids.get(member));
            return check.ok() ? response(200,SSE_OK) : response(429,"{}");
        };
        used.put("claude-primary",100.0);
        used.put("codex-primary",100.0);
        for (String member : List.of("m1","m2")) {
            var h = headers("shared");
            h.put(FallbackRouter.MEMBER,member);
            h.put(FallbackRouter.GATEWAY_KEY,ids.get(member));
            profile = KeyProfiles.resolve(jdbc,member,ids.get(member));
            assertThat(profile.accounts()).containsExactly("claude-primary","codex-primary");
            try (var reply=router.route(anthropic,"POST","/v1/messages",h,request("claude-opus-5-5",true))) {
                if (member.equals("m1")) assertThat(reply.routedAccount()).isEqualTo("broker");
                else {
                    assertThat(reply.status()).isEqualTo(429);
                    assertThat(body(reply)).contains("Usage limit reached for your key. Please try again later.");
                    assertThat(reply.headers()).containsEntry("x-should-retry",List.of("false"));
                }
            }
        }
        var key = credentials.get("m2");
        assertThat(store.admitGateway(key,"gpt",true,BigDecimal.ONE,START,"m1").ok()).isFalse();
        assertThat(store.admit(key,"gpt",true,BigDecimal.ONE,START).ok()).isFalse();
        jdbc.update("UPDATE member_gateway_keys SET profile_id='admin' WHERE id='extra'");
        assertThat(store.admitGateway(key,"gpt",true,BigDecimal.TEN,START,"extra").ok()).isTrue();
        assertThat(store.admitGateway(key,"gpt",true,BigDecimal.TEN,START,"extra").ok()).isTrue();
        assertThat(store.admitGateway(key,"gpt",true,store.globalCap(),START,"extra").denial()).isEqualTo("broker_weekly_cap_reached");
        jdbc.update("UPDATE members SET gateway_key_profile_id='admin' WHERE id='m1'");
        assertThat(BrokerStore.profileSpent(jdbc,START,"default")).isEqualByComparingTo("1");
        String call = jdbc.queryForObject("SELECT id FROM broker_calls WHERE profile_id='default'",String.class);
        store.settle(call,200,new BrokerStore.Usage(2,0,3),new BigDecimal("0.75"),100,null);
        assertThat(BrokerStore.profileSpent(jdbc,START,"default")).isEqualByComparingTo("0.75");
        assertThat(BrokerStore.profileSpent(jdbc,BrokerStore.weekStart(START).plus(Duration.ofDays(7)),"default")).isZero();
    }

    @Test void routingOffIsAPlainPassThroughAndInternalHeadersNeverLeak() throws Exception {
        values = new Values(true, false);
        claudeOutOfQuota();
        var reply = send("s1", "claude-opus-5-5");
        assertThat(reply.status()).isEqualTo(429);
        assertThat(reply.routedProvider()).isEqualTo("anthropic");
        assertThat(anthropic.calls.getFirst()).doesNotContainKeys(FallbackRouter.MEMBER, FallbackRouter.SESSION).containsKey("content-type");
        assertThat(codex.bodies).isEmpty();
    }

    @Test void directClaudeRespectsTheCapWhileRoutingIsOff() throws Exception {
        values = new Values(true, false);
        deployments.set(0, new Deployment("claude-primary", "Claude", "anthropic", "primary", 1, 100, true, 1, null, null));
        try (var first = send("s1", "claude-opus-5-5"); var second = send("s2", "claude-opus-5-5")) {
            assertThat(first.status()).isEqualTo(200);
            assertThat(second.status()).isEqualTo(503);
            assertThat(second.routedProvider()).isEqualTo("local");
            assertThat(anthropic.calls).hasSize(1);
        }
        assertThat(health.view("claude-primary").inFlight()).isZero();
    }

    @Test void explicitGptReportsAnInvalidCodexCredentialWithoutSpending() throws Exception {
        codex.status = 401;
        try (var reply = send("s1", "gpt-6.2-astra")) {
            assertThat(reply.status()).isEqualTo(502);
            assertThat(body(reply)).contains("could not authenticate");
        }
        assertThat(broker.bodies).isEmpty();
    }

    @Test void claudeServesWhenItHasQuota() throws Exception {
        var reply = send("s1", "claude-opus-5-5");
        assertThat(reply.status()).isEqualTo(200);
        assertThat(reply.routedAccount()).isEqualTo("primary");
        assertThat(codex.bodies).isEmpty();
    }

    @Test void claudeQuotaRefusalMovesToCodexUntilResetAndSessionsStay() throws Exception {
        claudeOutOfQuota();
        var reply = send("s1", "claude-opus-5-5");
        assertThat(reply.routedAccount()).isEqualTo("codex");
        assertThat(reply.servedModel()).isEqualTo("gpt-6.2-sol");
        assertThat(body(reply)).contains("event: message_start", "\"model\":\"claude-opus-5-5\"", "message_stop");
        assertThat(codex.bodies.getFirst()).doesNotContain("max_output_tokens");
        anthropic.calls.clear();
        assertThat(send("s2", "claude-sonnet-5-5").routedAccount()).isEqualTo("codex"); // Claude known to be out: not even tried
        assertThat(anthropic.calls).isEmpty();
        now.set(Instant.ofEpochSecond(RESET + 1));
        anthropic.status = 200;
        assertThat(send("s1", "claude-opus-5-5").routedAccount()).isEqualTo("codex"); // a moved session stays
        assertThat(send("s3", "claude-opus-5-5").routedAccount()).isEqualTo("primary"); // a new one returns to Claude
        now.set(Instant.ofEpochSecond(RESET + 1).plus(RoutingState.STICKY).plusSeconds(1));
        assertThat(send("s1", "claude-opus-5-5").routedAccount()).isEqualTo("primary"); // idle beyond the window
    }

    @Test void codexOutOfQuotaMovesToTheMembersApiKeyAndIsThenSkipped() throws Exception {
        claudeOutOfQuota();
        codex.status = 429; codex.body = "{\"error\":{\"message\":\"usage limit reached\"}}";
        var reply = router.route(anthropic, "POST", "/v1/messages", headers("s1"), request("claude-haiku-5-5", false));
        assertThat(reply.routedAccount()).isEqualTo("broker");
        assertThat(body(reply)).contains("\"type\":\"message\"", "\"text\":\"hi\"");
        assertThat(broker.bodies.getFirst()).contains("\"max_output_tokens\":100", "gpt-6-luna");
        codex.bodies.clear();
        send("s2", "claude-haiku-5-5");
        assertThat(codex.bodies).isEmpty();
    }

    @Test void whenEverythingIsExhaustedClaudesOwnRefusalIsReturned() throws Exception {
        claudeOutOfQuota();
        codex.status = 429; broker.status = 429; broker.body = "{\"error\":{\"message\":\"budget used up\"}}";
        var reply = send("s1", "claude-opus-5-5");
        assertThat(reply.status()).isEqualTo(429);
        assertThat(body(reply)).contains("rate_limit_error");
    }

    @Test void brokerRejectionOtherThanQuotaIsFinal() throws Exception {
        claudeOutOfQuota();
        codex.status = 429;
        broker.status = 400; broker.body = "{\"error\":{\"message\":\"bad tool schema\"}}";
        var reply = send("s1", "claude-opus-5-5");
        assertThat(reply.status()).isEqualTo(400);
        assertThat(body(reply)).contains("invalid_request_error", "bad tool schema");
    }

    @Test void explicitOpenAIModelsSkipClaudeAndCanBeTurnedOff() throws Exception {
        values = new Values(true, false);
        assertThat(send("s1", "gpt-6.2-astra").routedAccount()).isEqualTo("codex");
        assertThat(anthropic.calls).isEmpty();
        assertThat(codex.bodies.getFirst()).contains("\"model\":\"gpt-6.2-astra\"");
        values = new Values(false, true);
        var off = send("s1", "gpt-6.2-astra");
        assertThat(off.status()).isEqualTo(400);
        assertThat(body(off)).contains("turned off");
    }

    @Test void explicitGptNeverUsesPaidFallbackWhenCodexRefuses() throws Exception {
        codex.status = 429;
        try (var reply = send("s1", "gpt-6.2-astra")) {
            assertThat(reply.status()).isEqualTo(429);
        }
        assertThat(anthropic.calls).isEmpty();
        assertThat(broker.bodies).isEmpty();
    }

    @Test void paidTransientFailureIsNotReplayed() throws Exception {
        claudeOutOfQuota();
        codex.status = 429;
        broker.status = 503;
        try (var reply = send("s1", "claude-opus-5-5")) {
            assertThat(reply.status()).isGreaterThanOrEqualTo(400);
        }
        assertThat(broker.bodies).hasSize(1);
        assertThat(sleeps).isEmpty();
    }

    @Test void codexPolicyDenialDoesNotTriggerPaidFallback() throws Exception {
        claudeOutOfQuota();
        codex.status = 403;
        try (var reply = send("s1", "claude-opus-5-5")) {
            assertThat(reply.status()).isEqualTo(403);
        }
        assertThat(broker.bodies).isEmpty();
    }

    @Test void oneMembersBrokerRejectionDoesNotBlockOtherMembers() throws Exception {
        claudeOutOfQuota();
        codex.status = 429;
        broker.status = 429;
        try (var first = send("s1", "claude-opus-5-5")) {
            assertThat(first.status()).isEqualTo(429);
        }
        broker.status = 200;
        var otherMember = headers("s2");
        otherMember.put(FallbackRouter.MEMBER, "m2");
        try (var second = router.route(anthropic, "POST", "/v1/messages", otherMember, request("claude-opus-5-5", true))) {
            assertThat(second.routedAccount()).isEqualTo("broker");
        }
        assertThat(broker.bodies).hasSize(2);
    }

    @Test void queryStringsAndCountTokensAreHandled() throws Exception {
        assertThat(router.route(anthropic, "POST", "/v1/messages?beta=true", headers("s1"), request("gpt-6.1-terra", true)).routedAccount()).isEqualTo("codex");
        assertThat(body(router.route(anthropic, "POST", "/v1/messages/count_tokens?beta=true", headers("s1"), request("gpt-6.1-terra", false)))).contains("input_tokens");
        assertThat(anthropic.calls).isEmpty();
        claudeOutOfQuota();
        assertThat(body(router.route(anthropic, "POST", "/v1/messages/count_tokens", headers("s2"), request("claude-opus-5-5", false)))).contains("input_tokens");
        anthropic.status = 200;
        assertThat(router.route(anthropic, "GET", "/v1/models", headers(null), new byte[0]).status()).isEqualTo(200);
    }

    // ---- Balanced strategy ----

    @Test void balancedSendsNewSessionsToMoreHeadroomKeepsThemAndTiesStayOnClaude() throws Exception {
        values = values.strategy("balanced");
        used.put("claude-primary", 70.0); used.put("codex-primary", 20.0);
        assertThat(send("s1", "claude-opus-5-5").routedAccount()).isEqualTo("codex");
        used.put("claude-primary", 30.0); used.put("codex-primary", 60.0);
        assertThat(send("s2", "claude-opus-5-5").routedAccount()).isEqualTo("primary");
        assertThat(send("s1", "claude-opus-5-5").routedAccount()).isEqualTo("codex");
        used.put("claude-primary", 50.0); used.put("codex-primary", 50.0);
        assertThat(send("s3", "claude-opus-5-5").routedAccount()).isEqualTo("primary");
        assertThat(state.sessionsByDeployment(now.get())).containsEntry("codex-primary", 1L).containsEntry("claude-primary", 2L);
    }

    @Test void preferredDeploymentAndStickySessionsAreIsolatedByKey() throws Exception {
        values = values.strategy("balanced");
        String model = "claude-opus-5-5";
        // New sessions compare measured response times too, so give Claude a clear lead instead of a tie.
        used.put("claude-primary", 10.0); used.put("codex-primary", 50.0);
        var legacy = headers("same-session");
        var keyA = headers("same-session");
        keyA.put(FallbackRouter.GATEWAY_KEY, "key-a");
        keyA.put(FallbackRouter.PREFERRED_DEPLOYMENT, "codex-primary");
        var keyB = headers("same-session");
        keyB.put(FallbackRouter.GATEWAY_KEY, "key-b");
        var explicitLegacy = headers("same-session");
        explicitLegacy.put(FallbackRouter.GATEWAY_KEY, "m1");
        assertThat(routeAccount(legacy, model)).isEqualTo("primary");
        assertThat(routeAccount(keyA, model)).isEqualTo("codex");
        assertThat(routeAccount(keyB, model)).isEqualTo("primary");
        keyA.remove(FallbackRouter.PREFERRED_DEPLOYMENT);
        used.put("codex-primary", 90.0);
        assertThat(routeAccount(keyA, model)).isEqualTo("codex");
        used.put("codex-primary", 0.0);
        used.put("claude-primary", 90.0);
        assertThat(routeAccount(explicitLegacy, model)).isEqualTo("primary");
        assertThat(routeAccount(keyB, model)).isEqualTo("primary");
        assertThat(anthropic.calls).allSatisfy(headers -> assertThat(headers)
                .doesNotContainKeys(FallbackRouter.GATEWAY_KEY, FallbackRouter.PREFERRED_DEPLOYMENT));
        assertThat(codex.bodies).allSatisfy(body -> assertThat(body).doesNotContain("same-session", "key-a"));
    }

    private String routeAccount(Map<String, String> headers, String model) throws Exception {
        try (var reply = router.route(anthropic, "POST", "/v1/messages", headers, request(model, true))) {
            return reply.routedAccount();
        }
    }

    @Test void aCodexSessionMovesToClaudeWithoutThinkingBeforeTheApiKey() throws Exception {
        values = values.strategy("balanced");
        used.put("claude-primary", 80.0); used.put("codex-primary", 10.0);
        router.route(anthropic, "POST", "/v1/messages", headers("s1"), thinkingRequest("claude-opus-5-5"));
        codex.status = 429;
        var reply = router.route(anthropic, "POST", "/v1/messages", headers("s1"), thinkingRequest("claude-opus-5-5"));
        assertThat(reply.routedAccount()).isEqualTo("primary");
        assertThat(anthropic.bodies.getFirst()).doesNotContain("thinking", "context_management");
        assertThat(broker.bodies).isEmpty();
        router.route(anthropic, "POST", "/v1/messages", headers("s9"), thinkingRequest("claude-opus-5-5"));
        assertThat(anthropic.bodies.getLast()).contains("thinking");
    }

    // ---- Reliability ----

    @Test void transientErrorsAreRetriedWithBackoffOnTheSameDeployment() throws Exception {
        anthropic.statuses.addAll(List.of(529, 503));
        var reply = send("s1", "claude-opus-5-5");
        assertThat(reply.routedAccount()).isEqualTo("primary");
        assertThat(anthropic.calls).hasSize(3);
        assertThat(sleeps).containsExactly(500L, 1500L);
        assertThat(codex.bodies).isEmpty();
        assertThat(health.view("claude-primary").errorRate()).isGreaterThan(0);
    }

    @Test void repeatedFailuresCoolADeploymentDownAndTheNextOneServes() throws Exception {
        anthropic.status = 503; anthropic.errorBody = "{\"type\":\"error\",\"error\":{\"type\":\"api_error\"}}";
        var reply = send("s1", "claude-opus-5-5");
        assertThat(reply.routedAccount()).isEqualTo("codex"); // 3 failed attempts, then Codex
        assertThat(anthropic.calls).hasSize(3);
        assertThat(health.view("claude-primary").cooldownUntil()).isAfter(now.get());
        anthropic.calls.clear();
        assertThat(send("s2", "claude-opus-5-5").routedAccount()).isEqualTo("codex"); // in cooldown: skipped
        assertThat(anthropic.calls).isEmpty();
        now.set(now.get().plusSeconds(61));
        anthropic.status = 200;
        assertThat(send("s3", "claude-opus-5-5").routedAccount()).isEqualTo("primary"); // cooldown over
    }

    @Test void aSlowFirstByteFailsOverInsteadOfHanging() throws Exception {
        values = new Values(true, true, "balanced", 1, 60, 0, 1);
        used.put("claude-primary", 90.0); used.put("codex-primary", 5.0);
        codex.delayMs = 2_500;
        long started = System.nanoTime();
        var reply = send("s1", "claude-opus-5-5");
        assertThat((System.nanoTime() - started) / 1_000_000).isLessThan(2_400);
        assertThat(reply.routedAccount()).isEqualTo("primary");
        assertThat(health.view("codex-primary").lastError()).isEqualTo("IOException");
    }

    @Test void contextTooLongMovesToAnotherDeployment() throws Exception {
        anthropic.status = 400; anthropic.errorBody = "{\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"prompt is too long: 250000 tokens > 200000 maximum\"}}";
        assertThat(send("s1", "claude-opus-5-5").routedAccount()).isEqualTo("codex");
        anthropic.errorBody = "{\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"bad field\"}}";
        var fatal = send("s2", "claude-opus-5-5");
        assertThat(fatal.status()).isEqualTo(400); // other 400s are the client's problem: returned as is
        assertThat(codex.bodies).hasSize(1);
    }

    @Test void aNonStreamingFallbackThatFailsMidReplyIsNeverA200() throws Exception {
        // Compaction: a large non-streaming request. Claude says it is too long; Codex accepts the stream, then fails in it.
        anthropic.status = 400; anthropic.errorBody = "{\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"prompt is too long: 250000 tokens > 200000 maximum\"}}";
        codex.okBody = "data: {\"type\":\"response.created\",\"response\":{\"id\":\"r\"}}\n\n"
                + "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"Your input exceeds the context window of this model.\"}}}\n\n";
        broker.okBody = codex.okBody;
        var tooLong = router.route(anthropic, "POST", "/v1/messages", headers("s1"), request("claude-opus-5-5", false));
        assertThat(tooLong.status()).isEqualTo(400);
        assertThat(body(tooLong)).contains("\"type\":\"error\"", "too long");

        // Any other failure inside the reply is retried, and at worst returned as an error status.
        anthropic.status = 429;
        codex.okBody = "data: {\"type\":\"response.created\",\"response\":{\"id\":\"r\"}}\n\n"
                + "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"server error\"}}}\n\n";
        broker.okBody = codex.okBody;
        var failed = router.route(anthropic, "POST", "/v1/messages", headers("s2"), request("claude-opus-5-5", false));
        assertThat(failed.status()).isNotEqualTo(200);
        assertThat(body(failed)).contains("\"type\":\"error\"");
    }

    static final String CLAUDE_TOO_LONG = "{\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"prompt is too long: 250000 tokens > 200000 maximum\"}}";
    static final String CODEX_TOO_LONG = "{\"error\":{\"message\":\"Your input exceeds the context window of this model.\",\"code\":\"context_length_exceeded\"}}";

    @Test void aPromptTooLongForTheSubscriptionsIsNeverSentToThePaidKey() throws Exception {
        anthropic.status = 400; anthropic.errorBody = CLAUDE_TOO_LONG;
        codex.status = 400; codex.body = CODEX_TOO_LONG;
        for (boolean streaming : List.of(true, false)) {
            try (var reply = router.route(anthropic, "POST", "/v1/messages", headers("s-" + streaming), request("claude-opus-5-5", streaming))) {
                assertThat(reply.status()).isEqualTo(400);
                assertThat(body(reply)).contains("\"invalid_request_error\"", "prompt is too long: 250000 tokens > 200000 maximum");
            }
        }
        assertThat(codex.bodies).hasSize(2); // another subscription may have a larger window, so it is still tried
        assertThat(broker.bodies).isEmpty();
    }

    @Test void aNonStreamingCompactionTooLongEverywhereIsNeverBilled() throws Exception {
        // Production: Claude refused a huge compaction as too long, Codex failed inside its reply, then the paid key took it.
        anthropic.status = 400; anthropic.errorBody = CLAUDE_TOO_LONG;
        codex.okBody = "data: {\"type\":\"response.created\",\"response\":{\"id\":\"r\"}}\n\n"
                + "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"Your input exceeds the context window of this model.\"}}}\n\n";
        try (var reply = router.route(anthropic, "POST", "/v1/messages", headers("s1"), request("claude-opus-5-5", false))) {
            assertThat(reply.status()).isEqualTo(400);
            assertThat(body(reply)).contains("\"type\":\"error\"", "\"invalid_request_error\"", "prompt is too long");
        }
        assertThat(codex.bodies).hasSize(1);
        assertThat(broker.bodies).isEmpty();
    }

    @Test void tooLongForCodexWhileClaudeIsOutOfQuotaIsStillNotBilled() throws Exception {
        claudeOutOfQuota();
        codex.status = 400; codex.body = CODEX_TOO_LONG;
        for (boolean streaming : List.of(true, false)) {
            try (var reply = router.route(anthropic, "POST", "/v1/messages", headers("s-" + streaming), request("claude-opus-5-5", streaming))) {
                assertThat(reply.status()).isEqualTo(400);
                assertThat(reply.routedProvider()).isEqualTo("local");
                assertThat(body(reply)).contains("\"type\":\"error\"", "\"invalid_request_error\"", "prompt is too long");
            }
        }
        assertThat(broker.bodies).isEmpty();
    }

    @Test void tooLongForClaudeAndCodexOutOfQuotaIsNotBilled() throws Exception {
        anthropic.status = 400; anthropic.errorBody = CLAUDE_TOO_LONG;
        codex.status = 429;
        try (var reply = send("s1", "claude-opus-5-5")) {
            assertThat(reply.status()).isEqualTo(400);
            assertThat(body(reply)).contains("prompt is too long");
        }
        assertThat(broker.bodies).isEmpty();
    }

    @Test void quotaRefusalsStillFallBackToThePaidKey() throws Exception {
        claudeOutOfQuota();
        codex.status = 429;
        for (boolean streaming : List.of(true, false)) {
            try (var reply = router.route(anthropic, "POST", "/v1/messages", headers("s-" + streaming), request("claude-opus-5-5", streaming))) {
                assertThat(reply.status()).isEqualTo(200);
                assertThat(reply.routedAccount()).isEqualTo("broker");
            }
        }
        assertThat(broker.bodies).hasSize(2);
    }

    @Test void gatewayKeysShareTheirMembersPaidBudgetAndBrokerRateAdmission() throws Exception {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:broker-routing-" + UUID.randomUUID()
                + ";MODE=PostgreSQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql")).execute(ds);
        var jdbc = new JdbcTemplate(ds);
        var store = new BrokerStore(jdbc, Optional::empty);
        var budget = store.create("Budget", "member_fallback", "budget-member", BigDecimal.ONE, 100, null, 1000, null, "test");
        var rate = store.create("Rate", "member_fallback", "rate-member", BigDecimal.TEN, 1, null, 1000, null, "test");
        var credentials = Map.of("budget-member", budget.key(), "rate-member", rate.key());
        broker.admission = member -> {
            var key = store.authenticate(credentials.get(member), now.get()).orElseThrow();
            var checked = store.admit(key, "gpt-6.2-sol", true, BigDecimal.ONE, now.get());
            return checked.ok() ? response(200, SSE_OK)
                    : response(429, "{\"error\":{\"message\":\"" + checked.denial() + "\"}}");
        };
        claudeOutOfQuota();
        codex.status = 429;
        for (var memberId : List.of("budget-member", "rate-member")) {
            for (int i = 0; i < 2; i++) {
                var h = headers("shared-client-session");
                h.put(FallbackRouter.MEMBER, memberId);
                h.put(FallbackRouter.GATEWAY_KEY, memberId + "-gateway-key-" + i);
                try (var reply = router.route(anthropic, "POST", "/v1/messages", h, request("claude-opus-5-5", true))) {
                    assertThat(reply.status()).isEqualTo(i == 0 ? 200 : 429);
                }
            }
        }
        assertThat(jdbc.queryForList("SELECT member_id FROM broker_calls WHERE state='reserved'", String.class))
                .containsExactlyInAnyOrder("budget-member", "rate-member");
        assertThat(jdbc.queryForObject("SELECT error_type FROM broker_calls WHERE state='denied' AND key_id=?", String.class, budget.id()))
                .isEqualTo("broker_key_budget_exhausted");
        assertThat(jdbc.queryForObject("SELECT error_type FROM broker_calls WHERE state='denied' AND key_id=?", String.class, rate.id()))
                .isEqualTo("broker_rate_limited");
    }

    @Test void aBusyDeploymentIsStillPreferredOverTheApiKey() throws Exception {
        values = values.strategy("balanced");
        deployments.set(1, new Deployment("codex-primary", "Codex", "codex", "codex", 1, 100, true, 1, null, null));
        used.put("claude-primary", 90.0); used.put("codex-primary", 5.0);
        try (var busy = health.acquire("codex-primary")) {
            var preferred = headers("s1");
            preferred.put(FallbackRouter.GATEWAY_KEY, "extra-key");
            preferred.put(FallbackRouter.PREFERRED_DEPLOYMENT, "codex-primary");
            assertThat(routeAccount(preferred, "claude-opus-5-5")).isEqualTo("primary"); // Codex at its cap: Claude serves
            claudeOutOfQuota();
            try (var reply = router.route(anthropic, "POST", "/v1/messages", preferred, request("claude-opus-5-5", true))) {
                assertThat(reply.status()).isEqualTo(503);
            }
            assertThat(codex.bodies).isEmpty();
            assertThat(broker.bodies).isEmpty();
        }
    }

    @Test void theApiKeyIsUsedOnlyWhenEverySubscriptionIsUnavailable() throws Exception {
        values = values.strategy("balanced");
        used.put("claude-primary", 10.0); used.put("codex-primary", 90.0);
        claudeOutOfQuota();
        assertThat(send("s1", "claude-opus-5-5").routedAccount()).isEqualTo("codex");
        codex.status = 429;
        assertThat(send("s2", "claude-opus-5-5").routedAccount()).isEqualTo("broker");
        anthropic.calls.clear(); codex.bodies.clear();
        assertThat(send("s3", "claude-opus-5-5").routedAccount()).isEqualTo("broker");
        assertThat(anthropic.calls).isEmpty();
        assertThat(codex.bodies).isEmpty();
    }

    // ---- Paid input cap ----

    /** A request whose ~4-bytes-per-token estimate is above the paid input cap. */
    static byte[] largeRequest(boolean stream) {
        int filler = (int) (FallbackRouter.PAID_MAX_INPUT_TOKENS * 4) + 1_000;
        return new String(request("claude-opus-5-5", stream)).replace("\"hi\"", "\"" + "x".repeat(filler) + "\"").getBytes();
    }

    @Test void aLargeRequestIsNeverSentToThePaidKeyAndMembersSeeAGenericLimit() throws Exception {
        claudeOutOfQuota();
        codex.status = 429;
        for (boolean streaming : List.of(true, false)) {
            byte[] large = largeRequest(streaming);
            assertThat((long) large.length / 4).isGreaterThan(FallbackRouter.PAID_MAX_INPUT_TOKENS);
            try (var reply = router.route(anthropic, "POST", "/v1/messages", headers("s-" + streaming), large)) {
                assertThat(reply.status()).isEqualTo(429);
                assertThat(reply.routedProvider()).isEqualTo("local");
                assertThat(reply.headers()).containsEntry("x-should-retry", List.of("false"));
                assertThat(AnthropicToResponses.JSON.readTree(body(reply))).isEqualTo(AnthropicToResponses.JSON.readTree("{\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\","
                        + "\"message\":\"Session limit exhausted. Please try again later.\"}}"));
            }
        }
        assertThat(broker.bodies).isEmpty();
    }

    @Test void aSmallRequestInTheSameSituationStillReachesThePaidKey() throws Exception {
        claudeOutOfQuota();
        codex.status = 429;
        try (var reply = send("s1", "claude-opus-5-5")) {
            assertThat(reply.status()).isEqualTo(200);
            assertThat(reply.routedAccount()).isEqualTo("broker");
        }
        assertThat(broker.bodies).hasSize(1);
    }

    @Test void aLargeRequestIsServedNormallyBySubscriptions() throws Exception {
        try (var reply = router.route(anthropic, "POST", "/v1/messages", headers("s1"), largeRequest(true))) {
            assertThat(reply.status()).isEqualTo(200);
            assertThat(reply.routedAccount()).isEqualTo("primary");
        }
        claudeOutOfQuota();
        try (var reply = router.route(anthropic, "POST", "/v1/messages", headers("s2"), largeRequest(true))) {
            assertThat(reply.status()).isEqualTo(200);
            assertThat(reply.routedAccount()).isEqualTo("codex");
        }
        assertThat(broker.bodies).isEmpty();
    }

    @Test void aLargeRequestTooLongForASubscriptionStillGetsTheTooLongReply() throws Exception {
        anthropic.status = 400; anthropic.errorBody = CLAUDE_TOO_LONG;
        codex.status = 429;
        try (var reply = router.route(anthropic, "POST", "/v1/messages", headers("s1"), largeRequest(true))) {
            assertThat(reply.status()).isEqualTo(400);
            assertThat(body(reply)).contains("\"invalid_request_error\"", "prompt is too long");
        }
        assertThat(broker.bodies).isEmpty();
    }

    @Test void aLargeRequestWithNoPaidKeyKeepsClaudesOwnRefusal() throws Exception {
        deployments.remove(2); // no paid key configured: the cap played no part
        claudeOutOfQuota();
        codex.status = 429;
        try (var reply = router.route(anthropic, "POST", "/v1/messages", headers("s1"), largeRequest(true))) {
            assertThat(reply.status()).isEqualTo(429);
            assertThat(reply.routedProvider()).isEqualTo("anthropic");
            assertThat(body(reply)).doesNotContain("Session limit exhausted");
        }
    }

    // ---- Pools and pre-checks ----

    @Test void aSecondClaudeAccountIsBalancedLikeAnyOtherDeployment() throws Exception {
        values = values.strategy("balanced");
        deployments.add(new Deployment("claude-two", "Claude 2", "anthropic", "claude-two", 1, 100, true, null, null, "/run/control-usage-extra/claude-two"));
        used.put("claude-primary", 80.0); used.put("codex-primary", 70.0); used.put("claude-two", 10.0);
        var reply = send("s1", "claude-opus-5-5");
        assertThat(reply.routedProvider()).isEqualTo("anthropic");
        assertThat(reply.routedAccount()).isEqualTo("claude-two");
        assertThat(claude2.calls).hasSize(1);
        assertThat(anthropic.calls).isEmpty();
    }

    @Test void deploymentsThatCannotServeTheModelOrContextAreSkipped() throws Exception {
        claudeOutOfQuota();
        notServing.add("codex-primary:gpt-6.2-sol");
        assertThat(send("s1", "claude-opus-5-5").routedAccount()).isEqualTo("broker");
        assertThat(codex.bodies).isEmpty();
        deployments.set(2, new Deployment("openai-api-key", "Key", "broker", "broker", 2, 100, true, null, 1000, null));
        var tooBig = new String(request("claude-opus-5-5", true)).replace("\"hi\"", "\"" + "x".repeat(8000) + "\"");
        var reply = router.route(anthropic, "POST", "/v1/messages", headers("s2"), tooBig.getBytes());
        assertThat(reply.status()).isEqualTo(429); // nothing left that fits: Claude's refusal
    }
}
