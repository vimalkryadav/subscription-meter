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
        String rotated=json(write(user,"/token/rotate",Map.of())).path("key").asString();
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
        var created=write(user,"/gateway-keys",Map.of("label","Laptop","preferredDeployment","claude-primary"));
        assertThat(created.getResponse().getStatus()).isEqualTo(201);
        assertThat(created.getResponse().getHeader("Cache-Control")).isEqualTo("no-store");
        var response=json(created);
        String secret=response.path("key").asString(), keyId=response.path("gatewayKey").path("id").asString();
        String keyPath=path+"/"+keyId;
        assertThat(secret).isNotBlank();
        assertThat(members.authenticate(secret).id()).isEqualTo(originalId);
        assertThat(response.path("gatewayKey").path("preferredDeployment").asString()).isEqualTo("claude-primary");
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
        assertThat(rotated.path("gatewayKey").path("preferredDeployment").isNull()).isTrue();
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
            assertThat(page.getContentAsString()).contains("id=\"root\"","control-usage","/assets/react/");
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
}
