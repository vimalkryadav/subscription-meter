package dev.subscriptionmeter;

import dev.subscriptionmeter.portal.*;
import dev.subscriptionmeter.security.*;
import jakarta.servlet.http.Cookie;
import java.nio.file.*;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import org.junit.jupiter.api.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.*;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import static org.assertj.core.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;

@SpringBootTest(properties={"spring.sql.init.mode=always","spring.datasource.url=jdbc:h2:mem:portal;MODE=PostgreSQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.username=sa","spring.datasource.password=","meter.audit.timescale-enabled=false","meter.mode=subscription"})
class PortalFlowTest {
    private static final String ADMIN="test-admin-"+UUID.randomUUID();
    private static final JsonMapper JSON=JsonMapper.builder().build();
    @DynamicPropertySource static void secrets(DynamicPropertyRegistry r) throws Exception {
        Path dir=Files.createTempDirectory("portal-test-");
        Files.writeString(dir.resolve("admin"),ADMIN);Files.writeString(dir.resolve("metrics"),"metrics-"+UUID.randomUUID());Files.writeString(dir.resolve("upstream"),"");
        r.add("meter.admin-token-file",()->dir.resolve("admin").toString());
        r.add("meter.metrics-token-file",()->dir.resolve("metrics").toString());
        r.add("meter.upstream-token-file",()->dir.resolve("upstream").toString());
    }
    @Autowired WebApplicationContext context;
    @Autowired PortalAuthFilter portalFilter;
    @Autowired AdminAuthFilter adminFilter;
    @Autowired JdbcTemplate jdbc;
    @Autowired MemberService members;
    @Autowired PortalAccessService access;
    @Autowired SessionService sessions;
    @Autowired AccountService accounts;
    MockMvc mvc;
    private org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder post(String path) {
        return org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post(path).servletPath(path);
    }
    private org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder get(String path) {
        return org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get(path).servletPath(path);
    }
    record Login(String id,String username,Cookie cookie,String csrf) {}
    @BeforeEach void setup(){mvc=MockMvcBuilders.webAppContextSetup(context).addFilters(portalFilter,adminFilter).build();}
    JsonNode json(MvcResult result) throws Exception{return JSON.readTree(result.getResponse().getContentAsString());}
    Login register() throws Exception {
        String username="u"+UUID.randomUUID().toString().replace("-","").substring(0,12);
        var result=mvc.perform(post("/portal/api/register").contentType("application/json").header("X-Portal-Request","1")
                .content(JSON.writeValueAsString(Map.of("username",username,"displayName","Portal Tester","password","a strong test password")))).andReturn();
        assertThat(result.getResponse().getStatus()).isEqualTo(201);
        assertThat(result.getResponse().getHeader("Set-Cookie")).contains("HttpOnly","Secure","SameSite=Strict","Path=/");
        var body=json(result);
        return new Login(body.path("user").path("id").asString(),username,result.getResponse().getCookie("meter_session"),body.path("csrfToken").asString());
    }
    MvcResult write(Login login,String path,Object body) throws Exception {
        return mvc.perform(post("/portal/api"+path).cookie(login.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",login.csrf())
                .contentType("application/json").content(JSON.writeValueAsString(body))).andReturn();
    }
    String request(Login login) throws Exception {
        var result=write(login,"/key-requests",Map.of("reason","Test gateway access"));
        assertThat(result.getResponse().getStatus()).isEqualTo(200);
        return json(result).path("access").path("request").path("id").asString();
    }
    void approve(String id) throws Exception {
        var result=mvc.perform(post("/admin/key-requests/"+id+"/decision").header("Authorization","Bearer "+ADMIN).contentType("application/json")
                .content("{\"approve\":true,\"rpm\":60,\"concurrency\":4}")).andReturn();
        assertThat(result.getResponse().getStatus()).isEqualTo(200);
    }
    @Test void connectorSettingsRequireAdminAndFilterMemberCatalog() throws Exception {
        Login member = register(), admin = register();
        String portal = "/portal/api/connectors", path = "/admin/api/connectors", item = path + "/notion";
        assertThat(mvc.perform(get(portal)).andReturn().getResponse().getStatus()).isEqualTo(401);
        assertThat(mvc.perform(get(path).cookie(member.cookie())).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(put(item).servletPath(item).cookie(member.cookie()).header("X-Portal-Request","1")
                .header("X-CSRF-Token",member.csrf()).contentType("application/json").content("{\"enabled\":false}"))
                .andReturn().getResponse().getStatus()).isEqualTo(403);
        jdbc.update("UPDATE portal_accounts SET role='admin' WHERE id=?",admin.id());
        try {
            assertThat(mvc.perform(put(item).servletPath(item).cookie(admin.cookie()).contentType("application/json")
                    .content("{\"enabled\":false}")).andReturn().getResponse().getStatus()).isEqualTo(403);
            assertThat(json(mvc.perform(get(portal).cookie(member.cookie())).andReturn()).size()).isEqualTo(18);
            for (boolean enabled : List.of(false,true)) {
                assertThat(mvc.perform(put(item).servletPath(item).cookie(admin.cookie()).header("X-Portal-Request","1")
                        .header("X-CSRF-Token",admin.csrf()).contentType("application/json")
                        .content(JSON.writeValueAsString(Map.of("enabled",enabled)))).andReturn().getResponse().getStatus()).isEqualTo(204);
                var settings = json(mvc.perform(get(path).cookie(admin.cookie())).andReturn());
                assertThat(settings.size()).isEqualTo(18);
                assertThat(settings.valueStream().filter(e -> e.get("id").asString().equals("notion"))
                        .findFirst().orElseThrow().get("enabled").asBoolean()).isEqualTo(enabled);
                var available = json(mvc.perform(get(portal).cookie(member.cookie())).andReturn());
                assertThat(available.size()).isEqualTo(enabled ? 18 : 17);
                assertThat(available.valueStream().anyMatch(e -> e.get("id").asString().equals("notion"))).isEqualTo(enabled);
            }
            assertThat(jdbc.queryForList("SELECT details_json FROM admin_action_log WHERE actor_id=? AND action='connector.update' AND target_id='notion'",
                    String.class,admin.id())).hasSize(2).anyMatch(details -> details.contains("\"enabled\":false"));
        } finally {
            jdbc.update("UPDATE portal_accounts SET role='member' WHERE id=?",admin.id());
        }
    }

    @Test void registrationApprovalIssueRotationAndRevocation() throws Exception {
        Login user=register();
        assertThat(jdbc.queryForObject("SELECT password_hash FROM portal_accounts WHERE id=?",String.class,user.id())).doesNotContain("a strong test password");
        assertThat(write(user,"/token",Map.of()).getResponse().getStatus()).isEqualTo(409);
        String id=request(user);
        assertThat(write(user,"/key-requests",Map.of("reason","duplicate")).getResponse().getStatus()).isEqualTo(409);
        assertThat(write(user,"/token",Map.of()).getResponse().getStatus()).isEqualTo(409);
        approve(id);
        var issued=write(user,"/token",Map.of());assertThat(issued.getResponse().getStatus()).isEqualTo(200);
        String token=json(issued).path("key").asString(),memberId=members.authenticate(token).id();
        assertThat(write(user,"/token",Map.of()).getResponse().getStatus()).isEqualTo(409);
        jdbc.update("UPDATE members SET gateway_key_profile_id='admin' WHERE id=?",memberId);
        String rotated=json(write(user,"/token/rotate",Map.of())).path("key").asString();
        assertThat(members.authenticate(rotated).rpm()).isNull();
        assertThat(members.authenticate(rotated).id()).isEqualTo(memberId);
        assertThat(access.status(user.id()).get("token")).isEqualTo(rotated);
        assertThatThrownBy(()->members.authenticate(token)).hasMessageContaining("401");
        assertThat(jdbc.queryForObject("SELECT key_hash FROM members WHERE id=?",String.class,memberId)).doesNotContain(rotated);
        members.revoke(memberId); // Legacy admin revocation must also block portal rotation.
        assertThat(access.status(user.id()).get("state")).isEqualTo("revoked");
        assertThat(access.status(user.id())).doesNotContainKey("token");
        assertThat(write(user,"/token/rotate",Map.of()).getResponse().getStatus()).isEqualTo(409);
        request(user);approve(id);
        String replacement=json(write(user,"/token",Map.of())).path("key").asString();
        assertThat(members.authenticate(replacement).id()).isEqualTo(memberId);
        assertThat(members.authenticate(replacement).rpm()).isEqualTo(120);
        assertThat(members.authenticate(replacement).concurrency()).isEqualTo(10);
        access.revoke(id);
        assertThatThrownBy(()->members.authenticate(replacement)).hasMessageContaining("401");
    }
    @Test void gatewayKeyCrudIsAccountScopedAndDoesNotRevealExtraSecrets() throws Exception {
        String path="/portal/api/gateway-keys";
        Login user=register(), stranger=register();
        assertThat(mvc.perform(get(path).cookie(user.cookie())).andReturn().getResponse().getStatus()).isEqualTo(403);
        approve(request(user)); approve(request(stranger));
        String original=json(write(user,"/token",Map.of())).path("key").asString();
        String originalId=members.authenticate(original).id();
        write(stranger,"/token",Map.of());
        var listing=mvc.perform(get(path).cookie(user.cookie())).andReturn();
        assertThat(listing.getResponse().getHeader("Cache-Control")).isEqualTo("no-store");
        assertThat(listing.getResponse().getContentAsString()).doesNotContain(original);
        assertThat(json(listing).path("keys").get(0).path("id").asString()).isEqualTo(originalId);
        assertThat(json(listing).path("keys").get(0).path("legacy").asBoolean()).isTrue();
        assertThat(write(user,"/gateway-keys",Map.of("label","Bad preference","preferredDeployment","nonexistent-key"))
                .getResponse().getStatus()).isEqualTo(400);
        var created=write(user,"/gateway-keys",Map.of("label","Laptop","profileId","admin"));
        assertThat(created.getResponse().getStatus()).isEqualTo(201);
        assertThat(created.getResponse().getHeader("Cache-Control")).isEqualTo("no-store");
        var response=json(created);
        String secret=response.path("key").asString(), keyId=response.path("gatewayKey").path("id").asString();
        String keyPath=path+"/"+keyId;
        assertThat(secret).isNotBlank();
        assertThat(members.authenticate(secret).id()).isEqualTo(originalId);
        assertThat(response.path("gatewayKey").path("profileName").asString()).isEqualTo("Default");
        jdbc.update("INSERT INTO requests(id,member_id,path,model,gateway_key_id,input_tokens,output_tokens) VALUES(?,?,'/v1/messages','test',?,17,23)",
                UUID.randomUUID().toString(),originalId,keyId);
        assertThat(mvc.perform(delete(keyPath).servletPath(keyPath).cookie(user.cookie()).header("X-Portal-Request","1"))
                .andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(write(stranger,"/gateway-keys/"+keyId+"/rotate",Map.of()).getResponse().getStatus()).isEqualTo(404);
        assertThat(mvc.perform(patch(keyPath).servletPath(keyPath).cookie(stranger.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",stranger.csrf())
                .contentType("application/json").content("{\"label\":\"Not yours\"}"))
                .andReturn().getResponse().getStatus()).isEqualTo(404);
        assertThat(mvc.perform(delete(keyPath).servletPath(keyPath).cookie(stranger.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",stranger.csrf()))
                .andReturn().getResponse().getStatus()).isEqualTo(404);
        assertThat(mvc.perform(patch(keyPath).servletPath(keyPath).cookie(user.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",user.csrf())
                .contentType("application/json").content("{\"label\":\"Work laptop\",\"preferredDeployment\":null}"))
                .andReturn().getResponse().getStatus()).isEqualTo(204);
        var rotatedResult=write(user,"/gateway-keys/"+keyId+"/rotate",Map.of());
        assertThat(rotatedResult.getResponse().getStatus()).isEqualTo(200);
        var rotated=json(rotatedResult);
        String replacement=rotated.path("key").asString();
        assertThat(rotated.path("gatewayKey").path("label").asString()).isEqualTo("Work laptop");
        assertThat(rotated.path("gatewayKey").path("profileId").asString()).isEqualTo("default");
        assertThatThrownBy(()->members.authenticate(secret)).hasMessageContaining("401");
        assertThat(members.authenticate(replacement).id()).isEqualTo(originalId);
        var updated=mvc.perform(get(path).cookie(user.cookie())).andReturn();
        assertThat(updated.getResponse().getContentAsString()).doesNotContain(original,secret,replacement);
        var usage=json(updated).path("usage").get(0);
        assertThat(usage.path("gatewayKeyId").asString()).isEqualTo(keyId);
        assertThat(usage.path("requests").asLong()).isEqualTo(1);
        assertThat(usage.path("inputTokens").asLong()).isEqualTo(17);
        assertThat(usage.path("outputTokens").asLong()).isEqualTo(23);
        assertThat(json(mvc.perform(get(path).cookie(stranger.cookie())).andReturn()).path("usage").size()).isZero();
        assertThat(mvc.perform(get("/portal/api/access").cookie(user.cookie())).andReturn().getResponse().getContentAsString())
                .contains(original).doesNotContain(secret,replacement);
        assertThat(mvc.perform(delete(keyPath).servletPath(keyPath).cookie(user.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",user.csrf()))
                .andReturn().getResponse().getStatus()).isEqualTo(204);
        assertThatThrownBy(()->members.authenticate(replacement)).hasMessageContaining("401");
        assertThat(members.authenticate(original).id()).isEqualTo(originalId);
    }

    @Test void gatewayKeyCapIncludesOriginalAndRevocationFreesASlot() throws Exception {
        Login user=register(); approve(request(user)); write(user,"/token",Map.of());
        String id=null;
        for(int i=0;i<4;i++) {
            var result=write(user,"/gateway-keys",Map.of("label","Device "+i));
            assertThat(result.getResponse().getStatus()).isEqualTo(201);
            id=json(result).path("gatewayKey").path("id").asString();
        }
        assertThat(write(user,"/gateway-keys",Map.of("label","At capacity")).getResponse().getStatus()).isEqualTo(409);
        String path="/portal/api/gateway-keys/"+id;
        assertThat(mvc.perform(delete(path).servletPath(path).cookie(user.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",user.csrf()))
                .andReturn().getResponse().getStatus()).isEqualTo(204);
        assertThat(write(user,"/gateway-keys",Map.of("label","Replacement device")).getResponse().getStatus()).isEqualTo(201);
    }

    @Test void cookieCsrfOwnershipAndAdminBoundaries() throws Exception {
        Login a=register(),b=register();String id=request(a);approve(id);
        String key=json(write(a,"/token",Map.of())).path("key").asString();
        assertThat(mvc.perform(get("/portal/api/access")).andReturn().getResponse().getStatus()).isEqualTo(401);
        assertThat(mvc.perform(get("/portal/api/access").header("Authorization","Bearer "+key)).andReturn().getResponse().getStatus()).isEqualTo(401);
        assertThat(mvc.perform(post("/portal/api/token/rotate").cookie(a.cookie()).header("X-Portal-Request","1")).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(post("/portal/api/token/rotate").cookie(a.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",a.csrf()).header("Sec-Fetch-Site","cross-site")).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(post("/portal/api/login").contentType("application/json").content("{}")).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(get("/admin/key-requests").cookie(a.cookie())).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(get("/admin/sessions").cookie(a.cookie())).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(get("/admin/openai-api").cookie(a.cookie())).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(put("/admin/openai-api").servletPath("/admin/openai-api").cookie(a.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",a.csrf())
                .contentType("application/json").content("{\"weeklyCapUsd\":1000}")).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(get("/admin/sessions")).andReturn().getResponse().getStatus()).isEqualTo(401);
        assertThat(mvc.perform(get("/admin/broker/state").cookie(a.cookie())).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(get("/admin/broker/state")).andReturn().getResponse().getStatus()).isEqualTo(401);
        assertThat(mvc.perform(get("/admin/routing").cookie(a.cookie())).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(get("/admin/routing")).andReturn().getResponse().getStatus()).isEqualTo(401);
        assertThat(mvc.perform(post("/admin/broker/keys").cookie(a.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",a.csrf())
                .contentType("application/json").content("{\"name\":\"x\",\"purpose\":\"other\"}")).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(get("/admin/key-requests").header("Authorization","Bearer "+key)).andReturn().getResponse().getStatus()).isEqualTo(401);
        var own=mvc.perform(get("/portal/api/access").cookie(b.cookie()).param("accountId",a.id())).andReturn();
        assertThat(json(own).path("access").path("state").asString()).isEqualTo("none");
        assertThat(own.getResponse().getContentAsString()).doesNotContain(a.username(),key);
        assertThat(write(b,"/token",Map.of("accountId",a.id())).getResponse().getStatus()).isEqualTo(409);
        assertThat(write(a,"/logout",Map.of()).getResponse().getStatus()).isEqualTo(200);
        assertThat(mvc.perform(get("/portal/api/session").cookie(a.cookie())).andReturn().getResponse().getStatus()).isEqualTo(401);
    }
    @Test void concurrentClaimsIssueExactlyOneKey() throws Exception {
        Login user=register();approve(request(user));
        try(var pool=Executors.newFixedThreadPool(4)) {
            List<Callable<Boolean>> calls=new ArrayList<>();
            for(int i=0;i<4;i++) calls.add(()->{try{access.issue(user.id(),false);return true;}catch(org.springframework.web.server.ResponseStatusException e){assertThat(e.getStatusCode().value()).isEqualTo(409);return false;}});
            int successes=0;for(var future:pool.invokeAll(calls)) if(future.get())successes++;
            assertThat(successes).isEqualTo(1);
        }
    }
    @Test void passwordLoginSessionReplacementAndExpiry() throws Exception {
        Login user=register();
        assertThatThrownBy(()->accounts.login(user.username(),"wrong password")).hasMessageContaining("401");
        assertThat(accounts.login(user.username().toUpperCase(Locale.ROOT),"a strong test password").id()).isEqualTo(user.id());
        assertThatThrownBy(()->accounts.register(user.username(),"Duplicate","a strong test password")).hasMessageContaining("409");
        String raw=sessions.create(user.id(),user.cookie().getValue());
        assertThatThrownBy(()->sessions.authenticate(user.cookie().getValue())).hasMessageContaining("401");
        assertThat(sessions.authenticate(raw)).isEqualTo(user.id());
        jdbc.update("UPDATE portal_sessions SET last_seen_at=? WHERE account_id=?",java.sql.Timestamp.from(Instant.now().minusSeconds(3601)),user.id());
        assertThatThrownBy(()->sessions.authenticate(raw)).hasMessageContaining("401");
        String next=sessions.create(user.id(),null);
        jdbc.update("UPDATE portal_sessions SET expires_at=? WHERE account_id=?",java.sql.Timestamp.from(Instant.now().minusSeconds(1)),user.id());
        assertThatThrownBy(()->sessions.authenticate(next)).hasMessageContaining("401");
    }
    @Test
    @org.springframework.transaction.annotation.Transactional
    void staleRoutingFormCannotOverwriteNewMapping() throws Exception {
        String path = "/admin/routing";
        String auth = "Bearer " + ADMIN;
        String revision = json(mvc.perform(get(path).header("Authorization", auth)).andReturn()).path("updatedAt").asString();
        String body = """
                {"gptModelsEnabled":true,"fallbackEnabled":true,"strategy":"balanced",
                 "mapOpus":"new-model","mapSonnet":"sonnet","mapHaiku":"haiku","memberWeeklyBudgetUsd":10,
                 "allowedFails":3,"cooldownSeconds":60,"transientRetries":1,"firstByteTimeoutSeconds":30}
                """;
        var saved = mvc.perform(put(path).servletPath(path).header("Authorization", auth)
                .param("expectedUpdatedAt", revision).contentType("application/json").content(body)).andReturn();
        assertThat(saved.getResponse().getStatus()).isEqualTo(200);
        var stale = mvc.perform(put(path).servletPath(path).header("Authorization", auth)
                .param("expectedUpdatedAt", revision).contentType("application/json")
                .content(body.replace("new-model", "old-model").replace("balanced", "latency"))).andReturn();
        assertThat(stale.getResponse().getStatus()).isEqualTo(409);
        var current = json(mvc.perform(get(path).header("Authorization", auth)).andReturn());
        assertThat(current.path("mapOpus").asString()).isEqualTo("new-model");
        assertThat(current.path("strategy").asString()).isEqualTo("balanced");
        assertThat(mvc.perform(put(path).servletPath(path).header("Authorization", auth)
                .contentType("application/json").content(body)).andReturn().getResponse().getStatus()).isEqualTo(200);
    }

    @Test void adminRoleControlsAccessAndDisablesBootstrapKey() throws Exception {
        Login owner=register(),member=register();
        jdbc.update("UPDATE portal_accounts SET role='admin' WHERE id=?",owner.id());
        try {
            assertThat(mvc.perform(get("/admin/status").header("Authorization","Bearer "+ADMIN)).andReturn().getResponse().getStatus()).isEqualTo(401);
            assertThat(mvc.perform(get("/admin/status").cookie(owner.cookie())).andReturn().getResponse().getStatus()).isEqualTo(200);
            var routing=mvc.perform(get("/admin/routing").cookie(owner.cookie())).andReturn();
            assertThat(routing.getResponse().getStatus()).isEqualTo(200);
            assertThat(json(routing).path("fallbackEnabled").asBoolean(true)).isFalse();
            assertThat(json(routing).path("mapOpus").asString()).isEqualTo("gpt-6.2-sol");
            assertThat(mvc.perform(get("/admin/status").cookie(member.cookie())).andReturn().getResponse().getStatus()).isEqualTo(403);
            assertThat(mvc.perform(get("/admin/metrics")).andReturn().getResponse().getStatus()).isEqualTo(401);
            assertThat(mvc.perform(get("/admin/metrics").cookie(member.cookie())).andReturn().getResponse().getStatus()).isEqualTo(403);
            assertThat(mvc.perform(get("/admin/metrics").cookie(owner.cookie())).andReturn().getResponse().getStatus()).isEqualTo(200);
            assertThat(mvc.perform(get("/admin/metrics").cookie(owner.cookie()).param("hours","10000")).andReturn().getResponse().getStatus()).isEqualTo(400);
            assertThat(mvc.perform(get("/admin/metrics").cookie(owner.cookie()).param("mode","invalid")).andReturn().getResponse().getStatus()).isEqualTo(400);
            assertThat(mvc.perform(get("/admin/metrics").cookie(owner.cookie()).param("mode","mock")).andReturn().getResponse().getStatus()).isEqualTo(400);
            assertThat(json(mvc.perform(get("/portal/api/session").cookie(owner.cookie())).andReturn()).path("user").path("role").asString()).isEqualTo("admin");
            assertThat(mvc.perform(post("/admin/members").cookie(owner.cookie()).contentType("application/json").content("{}")).andReturn().getResponse().getStatus()).isEqualTo(403);
            var created=mvc.perform(post("/admin/members").cookie(owner.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",owner.csrf())
                    .contentType("application/json").content("{\"name\":\"role-test\",\"rpm\":10,\"concurrency\":1}")).andReturn();
            assertThat(created.getResponse().getStatus()).isEqualTo(201);
            String createdId=json(created).path("member").path("id").asString(),createdKey=json(created).path("key").asString();
            // Admins can view a member key again; members cannot; every reveal is logged without the key.
            var shown=mvc.perform(get("/admin/members/"+createdId+"/key").cookie(owner.cookie())).andReturn();
            assertThat(shown.getResponse().getStatus()).isEqualTo(200);
            assertThat(json(shown).path("key").asString()).isEqualTo(createdKey);
            assertThat(mvc.perform(get("/admin/members/"+createdId+"/key").cookie(member.cookie())).andReturn().getResponse().getStatus()).isEqualTo(403);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM admin_action_log WHERE action='member.key.reveal' AND target_id=?",Integer.class,createdId)).isEqualTo(1);
            assertThat(jdbc.queryForObject("SELECT details_json FROM admin_action_log WHERE action='member.key.reveal' AND target_id=?",String.class,createdId)).doesNotContain(createdKey);
            members.revoke(createdId);
            assertThat(mvc.perform(get("/admin/members/"+createdId+"/key").cookie(owner.cookie())).andReturn().getResponse().getStatus()).isEqualTo(409);
            jdbc.update("UPDATE portal_accounts SET role='member' WHERE id=?",owner.id());
            assertThat(mvc.perform(get("/admin/status").cookie(owner.cookie())).andReturn().getResponse().getStatus()).isEqualTo(403);
        } finally { jdbc.update("UPDATE portal_accounts SET role='member' WHERE id=?",owner.id()); }
    }
    @Test void dashboardDocumentRequiresAnActiveAdminSession() throws Exception {
        for(String path:List.of("/manage","/manage/")) {
            var signedOut=mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get(path)).andReturn().getResponse();
            assertThat(signedOut.getStatus()).isEqualTo(303);
            assertThat(signedOut.getHeader("Location")).isEqualTo("/");
            assertThat(signedOut.getContentAsString()).doesNotContain("metricsData");
        }
        Login owner=register(),member=register();
        jdbc.update("UPDATE portal_accounts SET role='admin' WHERE id=?",owner.id());
        try {
            assertThat(mvc.perform(get("/manage").cookie(member.cookie())).andReturn().getResponse().getStatus()).isEqualTo(403);
            var page=mvc.perform(get("/manage").cookie(owner.cookie())).andReturn().getResponse();
            assertThat(page.getStatus()).isEqualTo(200);
            assertThat(page.getHeader("Cache-Control")).contains("no-store");
            assertThat(page.getContentAsString()).contains("id=\"root\"","vimal-code","/assets/react/");
            assertThat(mvc.perform(get("/manage.html")).andReturn().getResponse().getStatus()).isEqualTo(404);
            sessions.logout(owner.cookie().getValue());
            assertThat(mvc.perform(get("/manage").cookie(owner.cookie())).andReturn().getResponse().getStatus()).isEqualTo(303);
            assertThat(mvc.perform(get("/manage").cookie(new Cookie("meter_session","invalid"))).andReturn().getResponse().getStatus()).isEqualTo(303);
        } finally { jdbc.update("UPDATE portal_accounts SET role='member' WHERE id=?",owner.id()); }
    }
    @Test void adminApprovalAndRevocationRecordActorWithoutCredentials() throws Exception {
        Login owner=register(),user=register();String id=request(user);
        jdbc.update("UPDATE portal_accounts SET role='admin' WHERE id=?",owner.id());
        try {
            String path="/admin/key-requests/"+id+"/decision";
            var denied=mvc.perform(post(path).cookie(owner.cookie()).contentType("application/json")
                    .content("{\"approve\":true,\"rpm\":60,\"concurrency\":4}")).andReturn();
            assertThat(denied.getResponse().getStatus()).isEqualTo(403);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM admin_action_log WHERE target_id=?",Integer.class,id)).isZero();
            var approved=mvc.perform(post(path).cookie(owner.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",owner.csrf())
                    .header("X-Control-Usage-Client","mcp").contentType("application/json")
                    .content("{\"approve\":true,\"rpm\":60,\"concurrency\":4}")).andReturn();
            assertThat(approved.getResponse().getStatus()).isEqualTo(200);
            var action=jdbc.queryForMap("SELECT actor_id,action,details_json FROM admin_action_log WHERE target_id=?",id);
            assertThat(action.get("actor_id")).isEqualTo(owner.id());assertThat(action.get("action")).isEqualTo("key_request.approve");
            assertThat(action.get("details_json").toString()).contains("mcp").doesNotContain(owner.cookie().getValue(),owner.csrf());
            String memberId=json(write(user,"/token",Map.of())).path("member").path("id").asString();
            String revoke="/admin/members/"+memberId;
            var result=mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete(revoke).servletPath(revoke)
                    .cookie(owner.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",owner.csrf())).andReturn();
            assertThat(result.getResponse().getStatus()).isEqualTo(200);
            assertThat(members.find(memberId).active()).isFalse();
            assertThat(jdbc.queryForObject("SELECT actor_id FROM admin_action_log WHERE target_id=? AND action='member.revoke'",String.class,memberId)).isEqualTo(owner.id());
            // Restoring needs an administrator, brings the same key back, and works once.
            String prefix=members.find(memberId).keyPrefix(),restore=revoke+"/restore";
            assertThat(mvc.perform(post(restore).cookie(user.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",user.csrf())).andReturn().getResponse().getStatus()).isEqualTo(403);
            jdbc.update("UPDATE portal_key_requests SET state='revoked' WHERE member_id=?",memberId);
            for(int expected:new int[]{200,409})
                assertThat(mvc.perform(post(restore).cookie(owner.cookie()).header("X-Portal-Request","1").header("X-CSRF-Token",owner.csrf())).andReturn().getResponse().getStatus()).isEqualTo(expected);
            assertThat(members.find(memberId).active()).isTrue();
            assertThat(members.authenticate(members.currentKey(memberId).orElseThrow()).keyPrefix()).isEqualTo(prefix);
            assertThat(jdbc.queryForObject("SELECT state FROM portal_key_requests WHERE member_id=?",String.class,memberId)).isEqualTo("active");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM admin_action_log WHERE target_id=? AND action='member.restore'",Integer.class,memberId)).isEqualTo(1);
        } finally { jdbc.update("UPDATE portal_accounts SET role='member' WHERE id=?",owner.id()); }
    }
    @Test void rejectionCanBeResubmittedAndLimitsAreValidated() throws Exception {
        Login user=register();String id=request(user);
        access.decide(id,false,60,4);
        assertThat(write(user,"/token",Map.of()).getResponse().getStatus()).isEqualTo(409);
        request(user);
        var invalid=mvc.perform(post("/admin/key-requests/"+id+"/decision").header("Authorization","Bearer "+ADMIN)
                .contentType("application/json").content("{\"approve\":true,\"rpm\":0,\"concurrency\":21}")).andReturn();
        assertThat(invalid.getResponse().getStatus()).isEqualTo(400);
        assertThat(access.status(user.id()).get("state")).isEqualTo("pending");
        for(int i=0;i<10;i++) {
            try{accounts.login("nonexistent-test-user","wrong");}catch(org.springframework.web.server.ResponseStatusException ignored){}
        }
        assertThatThrownBy(()->accounts.login("nonexistent-test-user","wrong")).hasMessageContaining("429");
    }
    MvcResult persistentLogin(Login user) throws Exception {
        return mvc.perform(post("/portal/api/login").header("X-Portal-Request","1").header("X-Portal-Persistent","1")
            .contentType("application/json").content(JSON.writeValueAsString(Map.of("username",user.username(),"password","a strong test password")))).andReturn();
    }
    @Test void persistentHttpCookiesRotateAndLogoutRevokesFamily()throws Exception{
        var user=register();var signed=persistentLogin(user);assertThat(signed.getResponse().getStatus()).isEqualTo(200);
        var cookies=signed.getResponse().getHeaders("Set-Cookie");
        assertThat(cookies).anySatisfy(value->assertThat(value).contains("meter_session=","Path=/;","Max-Age=900;","HttpOnly","Secure","SameSite=Strict"));
        assertThat(cookies).anySatisfy(value->assertThat(value).contains("meter_refresh=","Path=/portal/api;","Max-Age=34560000;","HttpOnly","Secure","SameSite=Strict"));
        Cookie access=signed.getResponse().getCookie("meter_session"),refresh=signed.getResponse().getCookie("meter_refresh");
        String csrf=json(signed).path("csrfToken").asString();
        assertThat(signed.getResponse().getContentAsString()).doesNotContain(access.getValue(),refresh.getValue());
        jdbc.update("UPDATE portal_access_tokens SET expires_at=? WHERE token_hash=?",java.sql.Timestamp.from(Instant.now().minusSeconds(1)),PersistentSessionTest.hash(access.getValue()));
        jdbc.update("UPDATE portal_refresh_tokens SET created_at=? WHERE token_hash=?",java.sql.Timestamp.from(Instant.now().minusSeconds(60)),PersistentSessionTest.hash(refresh.getValue()));
        assertThat(mvc.perform(get("/portal/api/session").cookie(access)).andReturn().getResponse().getStatus()).isEqualTo(401);
        var renewed=mvc.perform(post("/portal/api/refresh").cookie(refresh).header("X-Portal-Request","1")).andReturn();
        assertThat(renewed.getResponse().getStatus()).isEqualTo(200);assertThat(renewed.getResponse().getHeader("Cache-Control")).isEqualTo("no-store");
        assertThat(json(renewed).path("csrfToken").asString()).isEqualTo(csrf);
        Cookie next=renewed.getResponse().getCookie("meter_session"),nextRefresh=renewed.getResponse().getCookie("meter_refresh");
        assertThat(mvc.perform(get("/portal/api/session").cookie(next)).andReturn().getResponse().getStatus()).isEqualTo(200);
        var out=mvc.perform(post("/portal/api/logout").cookie(next,nextRefresh).header("X-Portal-Request","1").header("X-CSRF-Token",csrf)).andReturn();
        assertThat(out.getResponse().getStatus()).isEqualTo(200);
        assertThat(out.getResponse().getHeaders("Set-Cookie")).allSatisfy(value->assertThat(value).contains("Max-Age=0"));
        assertThat(mvc.perform(post("/portal/api/refresh").cookie(nextRefresh).header("X-Portal-Request","1")).andReturn().getResponse().getStatus()).isEqualTo(401);
    }
    @Test void refreshRejectsCrossSiteAndMissingHeaderWithoutRevokingValidLogin()throws Exception{
        var signed=persistentLogin(register());Cookie cookie=signed.getResponse().getCookie("meter_refresh");
        assertThat(mvc.perform(post("/portal/api/refresh").cookie(cookie)).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(post("/portal/api/refresh").cookie(cookie).header("X-Portal-Request","1").header("Sec-Fetch-Site","cross-site")).andReturn().getResponse().getStatus()).isEqualTo(403);
        assertThat(mvc.perform(post("/portal/api/refresh").header("X-Portal-Request","1")).andReturn().getResponse().getStatus()).isEqualTo(401);
        assertThat(mvc.perform(post("/portal/api/refresh").cookie(cookie).header("X-Portal-Request","1")).andReturn().getResponse().getStatus()).isEqualTo(200);
    }
    @Test void refreshedAdminSessionChecksCurrentRoleAndStableCsrf()throws Exception{
        var user=register();var signed=persistentLogin(user);Cookie cookie=signed.getResponse().getCookie("meter_session");String csrf=json(signed).path("csrfToken").asString();
        jdbc.update("UPDATE portal_accounts SET role='admin' WHERE id=?",user.id());
        try{
            assertThat(mvc.perform(get("/admin/accounts").cookie(cookie)).andReturn().getResponse().getStatus()).isEqualTo(200);
            String path="/admin/members";
            assertThat(mvc.perform(post(path).cookie(cookie).header("X-Portal-Request","1").header("X-CSRF-Token",PortalTokens.csrf(cookie.getValue())).contentType("application/json").content("{}")).andReturn().getResponse().getStatus()).isEqualTo(403);
            var created=mvc.perform(post(path).cookie(cookie).header("X-Portal-Request","1").header("X-CSRF-Token",csrf).contentType("application/json").content("{\"name\":\"persistent-test\",\"rpm\":10,\"concurrency\":1}")).andReturn();
            assertThat(created.getResponse().getStatus()).isEqualTo(201);members.revoke(json(created).path("member").path("id").asString());
            jdbc.update("UPDATE portal_accounts SET role='member' WHERE id=?",user.id());
            assertThat(mvc.perform(get("/admin/accounts").cookie(cookie)).andReturn().getResponse().getStatus()).isEqualTo(403);
        }finally{jdbc.update("UPDATE portal_accounts SET role='member' WHERE id=?",user.id());}
    }

    private MvcResult adminCall(Login user,String method,String path,Object body,int status) throws Exception {
        var req=org.springframework.test.web.servlet.request.MockMvcRequestBuilders.request(
                org.springframework.http.HttpMethod.valueOf(method),path).servletPath(path).cookie(user.cookie())
                .header("X-Portal-Request","1").header("X-CSRF-Token",user.csrf());
        if(body!=null) req.contentType("application/json").content(JSON.writeValueAsString(body));
        var result=mvc.perform(req).andReturn();
        assertThat(result.getResponse().getStatus()).as("%s %s",method,path).isEqualTo(status);
        return result;
    }
    @Test void exhaustedProfileRefusesOverHttpWithoutContactingAnotherAccount() throws Exception {
        var issued=members.create("No accounts",60,4);
        jdbc.update("""
                INSERT INTO key_profiles(id,name,account_mode,paid_fallback_enabled,created_by,updated_by)
                VALUES('offline','Offline','in_order',FALSE,'test','test')
                """);
        jdbc.update("UPDATE members SET gateway_key_profile_id='offline' WHERE id=?",issued.member().id());
        var gateway=MockMvcBuilders.webAppContextSetup(context)
                .addFilters(context.getBean(dev.subscriptionmeter.audit.GatewayAccessFilter.class)).build();
        var result=gateway.perform(post("/v1/messages").header("Authorization","Bearer "+issued.key())
                .header("x-meter-gateway-key","admin").contentType("application/json")
                .content("{\"model\":\"claude-opus-5-5\",\"messages\":[]}")).andReturn();
        assertThat(result.getResponse().getStatus()).isEqualTo(429);
        assertThat(result.getResponse().getHeader("x-should-retry")).isEqualTo("false");
        assertThat(json(result).path("error").path("message").asString())
                .isEqualTo("Usage limit reached for your key. Please try again later.");
    }

    @Test void profilesRequireAdminSessionAndAuditEveryMutation() throws Exception {
        Login admin=register(), user=register();
        var original=members.create("Key profiles",60,4);
        String id=original.member().id(), base="/admin/api/profiles";
        link(user,id);
        var extra=members.createGatewayKey(id,"Laptop",null);
        String keyId=extra.gatewayKey().id(), path="/admin/api/keys/"+id+"/"+keyId+"/profile";
        var input=new HashMap<String,Object>(Map.of("name","Writers","rpm",7,"accountMode","in_order",
                "allowedDeployments",List.of("codex-primary","claude-primary"),"paidFallbackEnabled",false));
        jdbc.update("UPDATE portal_accounts SET role='admin' WHERE id=?",admin.id());
        try {
            assertThat(mvc.perform(get(base).servletPath(base)).andReturn().getResponse().getStatus()).isEqualTo(401);
            adminCall(user,"GET",base,null,403);
            adminCall(user,"POST",base,input,403);
            adminCall(user,"PUT",path,Map.of("profileId","admin"),403);
            assertThat(mvc.perform(post(base).servletPath(base).cookie(admin.cookie()).contentType("application/json")
                    .content(JSON.writeValueAsString(input))).andReturn().getResponse().getStatus()).isEqualTo(403);
            var profile=json(adminCall(admin,"POST",base,input,201));
            String pid=profile.path("id").asString(), url=base+"/"+pid;
            assertThat(profile.path("allowedDeployments").get(0).asString()).isEqualTo("codex-primary");
            adminCall(admin,"POST",base,input,409);
            input.put("allowedDeployments",List.of("openai-api-key"));
            adminCall(admin,"PUT",url,input,400);
            input.put("allowedDeployments",List.of("claude-primary"));
            adminCall(admin,"PUT",url,input,200);
            // Script calls: off until chosen, Codex only, kept when an older page omits it, cleared when empty.
            assertThat(profile.path("scriptDeployment").isNull()).isTrue();
            input.put("scriptDeployment","claude-primary");
            adminCall(admin,"PUT",url,input,400);
            input.put("scriptDeployment","codex-primary");
            assertThat(json(adminCall(admin,"PUT",url,input,200)).path("scriptDeployment").asString()).isEqualTo("codex-primary");
            input.remove("scriptDeployment");
            assertThat(json(adminCall(admin,"PUT",url,input,200)).path("scriptDeployment").asString()).isEqualTo("codex-primary");
            assertThat(dev.subscriptionmeter.routing.KeyProfiles.resolve(jdbc,id,id).scriptAccount()).isEqualTo("codex-primary");
            input.put("scriptDeployment","");
            assertThat(json(adminCall(admin,"PUT",url,input,200)).path("scriptDeployment").isNull()).isTrue();
            adminCall(admin,"PUT",path,Map.of("profileId",pid),204);
            // The profile lists keys of any member, not just managed ones, and only those assigned to it.
            adminCall(user,"GET",url+"/keys",null,403);
            adminCall(admin,"GET",base+"/missing/keys",null,404);
            String listed=adminCall(admin,"GET",url+"/keys",null,200).getResponse().getContentAsString();
            adminCall(user,"GET","/admin/api/member-keys",null,403);
            var everyone=JSON.readTree(adminCall(admin,"GET","/admin/api/member-keys",null,200).getResponse().getContentAsString());
            for(var use:JSON.readTree(listed)) {
                var same=java.util.stream.StreamSupport.stream(everyone.path(use.path("memberId").asString()).spliterator(),false)
                        .filter(k->k.path("id").equals(use.path("id"))).findFirst().orElseThrow();
                assertThat(same.path("requests")).isEqualTo(use.path("requests"));
                assertThat(same.path("profileId").asString()).isNotBlank();
            }
            assertThat(everyone.toString()).doesNotContain("hash","sealed");
            assertThat(listed).doesNotContain(extra.key(), original.key());
            var uses=JSON.readTree(listed);
            assertThat(uses.size()).isEqualTo(1);
            assertThat(uses.get(0).path("memberId").asString()).isEqualTo(id);
            assertThat(uses.get(0).path("id").asString()).isEqualTo(keyId);
            assertThat(uses.get(0).path("profileId").asString()).isEqualTo(pid);
            assertThat(uses.get(0).path("requests").asInt(-1)).isZero();
            assertThat(members.authenticate(original.key()).rpm()).isEqualTo(120);
            assertThat(members.authenticate(extra.key()).rpm()).isEqualTo(7);
            assertThat(members.authenticate(extra.key()).concurrency()).isNull();
            var batch=Map.of("keys",List.of(Map.of("memberId",id,"keyId",id),Map.of("memberId",id,"keyId",keyId)));
            adminCall(admin,"POST",url+"/assign",batch,204);
            var result=json(adminCall(admin,"GET",url,null,200));
            assertThat(result.path("keys").size()).isEqualTo(2);
            assertThat(result.path("spentUsd").asDouble()).isZero();
            assertThat(result.path("allowedDeployments").size()).isOne();
            adminCall(admin,"POST",url+"/archive",null,409);
            adminCall(admin,"POST",base+"/default/archive",null,409);
            var copy=json(adminCall(admin,"POST",url+"/duplicate",null,201));
            assertThat(copy.path("keys").size()).isZero();
            adminCall(admin,"POST",base+"/default/assign",batch,204);
            adminCall(admin,"POST",url+"/archive",null,204);
            adminCall(admin,"PUT",path,Map.of("profileId",pid),404);
            assertThat(jdbc.queryForList("SELECT action FROM admin_action_log WHERE actor_id=?",String.class,admin.id()))
                    .contains("profile.create","profile.update","profile.duplicate","member.key.profile.assign","profile.archive");
        } finally { jdbc.update("UPDATE portal_accounts SET role='member' WHERE id=?",admin.id()); }
    }

    private void link(Login account,String memberId) {
        jdbc.update("INSERT INTO portal_key_requests(id,account_id,state,reason,member_id) VALUES(?,?,'active','test',?)",
                UUID.randomUUID().toString(),account.id(),memberId);
    }
    @Test void disablingLinkedLoginsExpiresDevicesAndProtectsTheAdmin() throws Exception {
        Login owner=register(),user=register(),second=register();
        var device=persistentLogin(user).getResponse();
        Cookie accessCookie=device.getCookie("meter_session"),refreshCookie=device.getCookie("meter_refresh");
        var original=members.create("Owned member",20,2);
        String memberId=original.member().id(), manage="/admin/api/managed-members/"+memberId;
        for(var login:List.of(user,second,owner)) link(login,memberId);
        jdbc.update("UPDATE portal_accounts SET role='admin' WHERE id=?",owner.id());
        try {
            String base="/admin/api/portal-accounts/";
            adminCall(owner,"POST",base+owner.id()+"/disable",null,409);
            adminCall(owner,"POST",manage,Map.of("disableLogin",true),204);
            var report=json(adminCall(owner,"GET","/admin/api/managed-keys",null,200)).get(0);
            assertThat(report.path("accounts").size()).isEqualTo(3);
            var directory=json(adminCall(owner,"GET","/admin/members",null,200));
            var entry=directory.valueStream().filter(m->m.path("id").asString().equals(memberId)).findFirst().orElseThrow();
            assertThat(entry.path("managedByMe").asBoolean()).isTrue();
            assertThat(entry.path("loginDisabled").asBoolean()).isTrue();
            for(var linked:report.path("accounts"))
                assertThat(linked.path("disabled").asBoolean()).isEqualTo(!linked.path("id").asString().equals(owner.id()));
            assertThat(members.authenticate(original.key()).id()).isEqualTo(memberId);
            assertThat(persistentLogin(user).getResponse().getStatus()).isEqualTo(401);
            assertThat(persistentLogin(second).getResponse().getStatus()).isEqualTo(401);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM portal_sessions WHERE account_id=? AND expires_at<=CURRENT_TIMESTAMP",Integer.class,user.id())).isEqualTo(2);
            for(var cookie:List.of(user.cookie(),accessCookie)) {
                assertThat(mvc.perform(get("/portal/api/session").cookie(cookie)).andReturn().getResponse().getStatus()).isEqualTo(401);
                assertThat(mvc.perform(get("/admin/status").cookie(cookie)).andReturn().getResponse().getStatus()).isEqualTo(401);
            }
            assertThat(mvc.perform(post("/portal/api/refresh").cookie(refreshCookie).header("X-Portal-Request","1")).andReturn().getResponse().getStatus()).isEqualTo(401);
            adminCall(owner,"DELETE",manage,null,204);
            assertThat(persistentLogin(user).getResponse().getStatus()).isEqualTo(401);
            adminCall(owner,"POST",base+user.id()+"/enable",null,204);
            for(var cookie:List.of(user.cookie(),accessCookie))
                assertThat(mvc.perform(get("/portal/api/session").cookie(cookie)).andReturn().getResponse().getStatus()).isEqualTo(401);
            assertThat(mvc.perform(post("/portal/api/refresh").cookie(refreshCookie).header("X-Portal-Request","1")).andReturn().getResponse().getStatus()).isEqualTo(401);
            assertThat(persistentLogin(user).getResponse().getStatus()).isEqualTo(200);
            adminCall(owner,"POST",base+user.id()+"/disable",null,204);
            assertThat(persistentLogin(user).getResponse().getStatus()).isEqualTo(401);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM portal_key_requests WHERE member_id=?",Integer.class,memberId)).isEqualTo(3);
        } finally { jdbc.update("UPDATE portal_accounts SET role='member' WHERE id=?",owner.id()); }
    }

    private void usage(String memberId,String keyId,Instant time,int input,int output) {
        jdbc.update("""
                INSERT INTO requests(id,member_id,path,model,gateway_key_id,started_at,input_tokens,output_tokens)
                VALUES(?,?,'/v1/messages','test',?,?,?,?)
                """,UUID.randomUUID().toString(),memberId,keyId,java.sql.Timestamp.from(time),input,output);
    }
    @Test void managedKeysRequireOwnershipAndKeepAttributedUsageAcrossRotationAndRevocation() throws Exception {
        Login owner=register(),other=register(),user=register();
        var original=members.create("Managed key test",20,2);
        String memberId=original.member().id(), list="/admin/api/managed-keys", path=list+"/"+memberId;
        String manage="/admin/api/managed-members/"+memberId;
        link(user,memberId);
        assertThat(mvc.perform(get(list).header("Authorization","Bearer "+ADMIN)).andReturn().getResponse().getStatus()).isEqualTo(401);
        jdbc.update("UPDATE portal_accounts SET role='admin' WHERE id IN (?,?)",owner.id(),other.id());
        try {
            adminCall(user,"GET",list,null,404);
            for(var login:List.of(owner,user)) {
                adminCall(login,"POST",path,Map.of("label","Device"),404);
                adminCall(login,"PATCH",path+"/"+memberId,Map.of("label","Changed"),404);
                adminCall(login,"POST",path+"/"+memberId+"/rotate",null,404);
                adminCall(login,"DELETE",path+"/"+memberId,null,404);
            }
            assertThat(mvc.perform(post(manage).cookie(owner.cookie()).header("X-Portal-Request","1")).andReturn().getResponse().getStatus()).isEqualTo(403);
            adminCall(owner,"POST",manage,null,204);
            adminCall(other,"POST",manage,Map.of("disableLogin",true),404);
            adminCall(other,"DELETE",manage,null,404);
            assertThat(mvc.perform(get("/portal/api/session").cookie(user.cookie())).andReturn().getResponse().getStatus()).isEqualTo(200);
            assertThat(json(adminCall(other,"GET",list,null,200)).size()).isZero();
            adminCall(other,"POST",path+"/"+memberId+"/rotate",null,404);
            var newDefault=json(adminCall(owner,"POST",path+"/"+memberId+"/rotate",null,200)).path("key").asString();
            assertThat(members.authenticate(newDefault).gatewayKeyId()).isEqualTo(memberId);
            assertThat(members.currentKey(memberId)).isEmpty();
            var created=json(adminCall(owner,"POST",path,Map.of("label","Laptop","profileId","admin"),201));
            String id=created.path("gatewayKey").path("id").asString(),keyPath=path+"/"+id;
            assertThat(created.path("gatewayKey").path("rpm").asInt()).isEqualTo(120);
            assertThat(created.path("gatewayKey").path("concurrency").asInt()).isEqualTo(10);
            assertThat(created.path("gatewayKey").path("profileId").asString()).isEqualTo("default");
            var yesterday=Instant.now().minusSeconds(86400);
            usage(memberId,null,yesterday,11,2);
            usage(memberId,memberId,yesterday,3,4);
            usage(memberId,memberId,yesterday.minusSeconds(8*86400),100,100);
            usage(memberId,id,yesterday,17,23);
            for(int i=0;i<3;i++) adminCall(owner,"POST",path,Map.of("label","Device "+i),201);
            adminCall(owner,"POST",path,Map.of("label","Overflow"),409);
            adminCall(owner,"PATCH",keyPath,Map.of("label","Travel"),204);
            var rotated=json(adminCall(owner,"POST",keyPath+"/rotate",null,200));
            assertThat(rotated.path("gatewayKey").path("profileName").asString()).isEqualTo("Default");
            assertThat(members.authenticate(rotated.path("key").asString()).gatewayKeyId()).isEqualTo(id);
            assertThatThrownBy(()->members.authenticate(created.path("key").asString())).hasMessageContaining("401");
            adminCall(owner,"DELETE",keyPath,null,204);
            assertThatThrownBy(()->members.authenticate(rotated.path("key").asString())).hasMessageContaining("401");
            var replacement=json(adminCall(owner,"POST",path,Map.of("label","Replacement"),201));
            usage(memberId,replacement.path("gatewayKey").path("id").asString(),yesterday.minusSeconds(9*86400),88,99);
            var listing=adminCall(owner,"GET",list,null,200);
            assertThat(listing.getResponse().getContentAsString()).doesNotContain(original.key(),created.path("key").asString(),rotated.path("key").asString());
            var report=json(listing).get(0);
            assertThat(report.path("accounts").get(0).path("username").asString()).isEqualTo(user.username());
            assertThat(report.path("keys").size()).isEqualTo(6);
            for(var key:report.path("keys")) {
                assertThat(key.path("createdAt").isString()).isTrue();
                String label=key.path("label").asString();
                assertThat(key.path("requests").asLong()).isEqualTo(switch(label) {case "Default" -> 2; case "Travel" -> 1; default -> 0;});
                assertThat(key.path("inputTokens").asLong()).isEqualTo(switch(label) {case "Default" -> 14; case "Travel" -> 17; default -> 0;});
                assertThat(key.path("outputTokens").asLong()).isEqualTo(switch(label) {case "Default" -> 6; case "Travel" -> 23; default -> 0;});
                assertThat(key.path("lastUsedAt").isNull()).isEqualTo(label.startsWith("Device"));
                assertThat(key.path("active").asBoolean()).isEqualTo(!label.equals("Travel"));
            }
            assertThat(jdbc.queryForList("SELECT action FROM admin_action_log WHERE actor_id=? AND target_id=?",String.class,owner.id(),memberId))
                    .contains("member.manage","member.key.create","member.key.update","member.key.rotate","member.key.revoke");
            adminCall(owner,"DELETE",manage,null,204);
            adminCall(owner,"DELETE",path+"/"+memberId,null,404);
            assertThat(json(adminCall(owner,"GET",list,null,200)).size()).isZero();
        } finally { jdbc.update("UPDATE portal_accounts SET role='member' WHERE id IN (?,?)",owner.id(),other.id()); }
    }
}
