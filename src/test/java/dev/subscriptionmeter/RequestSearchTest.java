package dev.subscriptionmeter;

import dev.subscriptionmeter.persistence.JdbcRequestQuery;
import dev.subscriptionmeter.web.RequestSearchController;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.*;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.mock.web.MockHttpServletResponse;
import tools.jackson.databind.json.JsonMapper;
import static org.assertj.core.api.Assertions.*;

class RequestSearchTest {
    JdbcTemplate jdbc; RequestSearchController controller;
    final Instant time=Instant.now().minusSeconds(3600);
    @BeforeEach void setup(){
        var ds=dataSource();
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql"),new ClassPathResource("accounting-schema.sql")).execute(ds);jdbc=new JdbcTemplate(ds);
        jdbc.update("INSERT INTO members(id,name,key_hash,key_prefix,rpm,concurrency_limit) VALUES('member','Example','hash','prefix',60,4)");
        controller=new RequestSearchController(new JdbcRequestQuery(jdbc,30));
    }
    DriverManagerDataSource dataSource(){
        return new DriverManagerDataSource("jdbc:h2:mem:search-"+UUID.randomUUID()+";MODE=PostgreSQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE","sa","");
    }
    void request(String id,Instant started,String model){jdbc.update("INSERT INTO requests(id,member_id,started_at,path,model,state,status_code,duration_ms,upstream_request_id,usage_seen) VALUES(?,'member',?,'/v1/messages',?,'complete',200,120,'provider-id',TRUE)",id,Timestamp.from(started),model);}
    dev.subscriptionmeter.domain.RequestQuery.Page page(String cursor,int limit,String model){return page(cursor,limit,model,"");}
    dev.subscriptionmeter.domain.RequestQuery.Page page(String cursor,int limit,String model,String family){return controller.search(time.minusSeconds(1),time.plusSeconds(60),"",model,"","","",null,"",null,null,null,"","","","","",family,"gateway",limit,cursor,new MockHttpServletResponse());}
    @Test void directRequestsAreOptInAndNeverGatewayActivity() {
        request("direct",time,"paid");
        jdbc.update("UPDATE requests SET path='/api/v1/responses',input_tokens=9999 WHERE id='direct'");
        jdbc.update("INSERT INTO broker_calls(id,created_at,member_id,state,cost_usd) VALUES('provider-id',CURRENT_TIMESTAMP,'member','settled',0.000123)");
        assertThat(page("",25,"").items()).isEmpty();
        assertThat(activity("","","","").requests()).isZero();
        var since=time.minusSeconds(1);
        assertThat(new dev.subscriptionmeter.persistence.JdbcAnalyticsReader(jdbc).summarize(since)).isEmpty();
        assertThat(new dev.subscriptionmeter.persistence.JdbcMetricsReader(jdbc).read(since,time.plusSeconds(60),60,"all").traffic()).isEmpty();
        assertThat(new dev.subscriptionmeter.audit.JdbcAuditStore(jdbc).list(since,"",25,0)).isEmpty();
        var members=new dev.subscriptionmeter.persistence.JdbcMemberRepository(jdbc);
        assertThat(members.keyReport("member",since).getFirst().lastUsedAt()).isNull();
        assertThat(members.keyActivity(since).get("member").getFirst().requests()).isZero();
        assertThat(members.gatewayKeyUsage("member",since)).isEmpty();
        var row=controller.summary("direct",new MockHttpServletResponse());
        assertThat((java.math.BigDecimal) row.get("actual_cost_usd")).isEqualByComparingTo("0.000123");
        request("gateway",time,"other");
        assertThat(source("direct").items()).extracting(r->r.get("id")).containsExactly("direct");
        assertThat(source("all").items()).hasSize(2);
        assertThatThrownBy(()->source("typo")).hasMessageContaining("400");
        var totals=controller.activity(since,time.plusSeconds(60),"","","","", "",null,"",null,null,null,"","","","","","","direct",new MockHttpServletResponse());
        assertThat(totals.tokens()).isEqualTo(9999);
        assertThat(totals.models()).extracting("value").containsExactly("paid");
        jdbc.update("UPDATE requests SET state='interrupted',usage_seen=FALSE WHERE id='direct'");
        var tx=new org.springframework.transaction.support.TransactionTemplate(new org.springframework.jdbc.datasource.DataSourceTransactionManager(jdbc.getDataSource()));
        var reconcile=new dev.subscriptionmeter.reconcile.UsageReconciler(jdbc,tx);
        assertThat(reconcile.inspect("direct").derivation().found()).isFalse();
        assertThat(reconcile.apply("direct").derivation().found()).isFalse();
    }
    dev.subscriptionmeter.domain.RequestQuery.Page source(String source) {
        return controller.search(time.minusSeconds(1),time.plusSeconds(60),"","","","","",null,"",null,null,null,"","","","","","",source,25,"",new MockHttpServletResponse());
    }
    @Test void cursorOrderRemainsStableAndRejectsDifferentFilters(){
        request("a",time,"model");request("b",time,"model");request("c",time,"model");
        var first=page("",2,"");assertThat(first.items()).extracting(r->r.get("id")).containsExactly("c","b");assertThat(first.nextCursor()).isNotNull();
        request("new",time.plusSeconds(10),"model");
        var second=page(first.nextCursor(),2,"");assertThat(second.items()).extracting(r->r.get("id")).containsExactly("a");assertThat(second.nextCursor()).isNull();
        assertThatThrownBy(()->page(first.nextCursor(),2,"changed")).hasMessageContaining("400");
        assertThatThrownBy(()->page("invalid",2,"")).hasMessageContaining("400");
    }
    @Test void exactFiltersAreParameterizedAndListsExcludePayloads(){
        request("a",time,"model");request("b",time,"other");
        assertThat(page("",25,"model").items()).extracting(r->r.get("id")).containsExactly("a");
        assertThat(page("",25,"' OR 1=1 --").items()).isEmpty();
        assertThat(page("",25,"").items().getFirst()).doesNotContainKeys("request_body","response_body","request_headers");
        assertThatThrownBy(()->page("",101,"")).hasMessageContaining("400");
    }
    @Test void fableFamilyFilterKeepsOtherModelsAndProvidersOutAndBindsCursor(){
        request("fable-one",time,"claude-fable-5-1");request("fable-two",time,"FABLE");
        request("opus",time,"claude-opus-5-5");request("foreign",time,"claude-fable-5-1");
        jdbc.update("UPDATE requests SET provider='openai' WHERE id='foreign'");
        assertThat(page("",25,"","fable").items()).extracting(r->r.get("id")).containsExactly("fable-two","fable-one");
        var first=page("",1,"","fable");
        assertThatThrownBy(()->page(first.nextCursor(),1,"","")).hasMessageContaining("400");
        assertThatThrownBy(()->page("",25,"","unknown")).hasMessageContaining("400");
    }
    @Test void activityCountsWhatTheListShowsAndKeepsOtherChoicesOpen(){
        request("a",time,"model");request("b",time,"model");request("c",time.plusSeconds(20),"other");request("d",time,"model");
        jdbc.update("UPDATE requests SET state='upstream_error',status_code=429,duration_ms=NULL WHERE id='b'");
        jdbc.update("UPDATE requests SET input_tokens=7,output_tokens=3 WHERE id='a'");jdbc.update("UPDATE requests SET state='pending' WHERE id='d'");
        var all=activity("","","","");
        assertThat(all).extracting("requests","failed","pending","tokens","averageDurationMs","stepSeconds").containsExactly(4L,1L,1L,10L,120L,60);
        assertThat(all.points().stream().mapToLong(p->p.completed()+p.failed()+p.pending()).sum()).isEqualTo(4);
        var failed=activity("model","upstream_error","","");
        assertThat(failed).extracting("requests","failed","averageDurationMs").containsExactly(1L,1L,null);
        assertThat(failed.states()).extracting("value").containsExactly("complete","pending","upstream_error");
        assertThat(activity("model","complete","","").models()).extracting("value").containsExactly("model","other");
        assertThat(activity("","","unavailable","unknown").requests()).isEqualTo(4);
        assertThat(activity("","","available","").requests()).isZero();
        assertThatThrownBy(()->activity("","","nonsense","")).hasMessageContaining("400");
    }
    private RequestSearchController.Activity activity(String model,String state,String capture,String category){
        return controller.activity(time.minusSeconds(1),time.plusSeconds(60),"",model,"","",state,null,capture,null,null,null,"","","","",category,"","gateway",new MockHttpServletResponse());
    }
    @Test void legacyTimestampMismatchAndBoundedEventExportRemainReadable() throws Exception {
        request("a",time,"model");Instant captureTime=time.minusMillis(3);
        jdbc.update("INSERT INTO request_details(request_id,started_at,member_id,upstream_mode,method,path,request_body,capture_state,event_count,truncated) VALUES('a',?,'member','subscription','POST','/v1/messages','<script>untrusted</script>','complete',2,TRUE)",Timestamp.from(captureTime));
        for(int sequence=1;sequence<=3;sequence++)jdbc.update("INSERT INTO request_events(request_id,request_started_at,observed_at,sequence,elapsed_ms,event_type,event_data) VALUES('a',?,?,?,1,'delta','redacted content')",Timestamp.from(captureTime),Timestamp.from(time),sequence);
        assertThat(page("",25,"").items().getFirst().get("capture_status")).isEqualTo("truncated");
        var response=new MockHttpServletResponse();controller.export("a",response);
        var json=JsonMapper.builder().build().readTree(response.getContentAsString());
        assertThat(json.path("request").path("request_body").asString()).isEqualTo("<script>untrusted</script>");
        assertThat(json.path("events").size()).isEqualTo(2);assertThat(json.path("exportedThroughSequence").asInt()).isEqualTo(2);
        assertThat(response.getHeader("Content-Disposition")).isEqualTo("attachment; filename=\"request-a.json\"");
        assertThat(response.getHeader("Cache-Control")).isEqualTo("no-store");
    }
    @Test void absentCaptureHasHonestUnavailableOrExpiredState(){
        request("new",time,"model");assertThat(page("",25,"").items().getFirst().get("capture_status")).isEqualTo("unavailable");
        Instant old=time.minusSeconds(40L*86400);request("old",old,"model");
        var result=controller.search(old.minusSeconds(1),old.plusSeconds(1),"","","","","",null,"expired",null,null,null,"","","","","","","gateway",25,"",new MockHttpServletResponse());
        assertThat(result.items()).hasSize(1);assertThat(result.items().getFirst().get("capture_status")).isEqualTo("expired");
    }
    @Test void keepForeverOnlyMarksRowsFromBeforeTheDeletionCutoffAsExpired(){
        var forever=new RequestSearchController(new JdbcRequestQuery(jdbc,0,"2026-11-19T00:00:00Z"));
        Instant deleted=Instant.parse("2026-11-18T12:00:00Z"), kept=Instant.parse("2026-11-20T12:00:00Z");
        request("deleted",deleted,"model");request("kept",kept,"model");
        var before=forever.search(deleted.minusSeconds(1),deleted.plusSeconds(1),"","","","","",null,"",null,null,null,"","","","","","","gateway",25,"",new MockHttpServletResponse());
        assertThat(before.items().getFirst().get("capture_status")).isEqualTo("expired");
        var after=forever.search(kept.minusSeconds(1),kept.plusSeconds(1),"","","","","",null,"",null,null,null,"","","","","","","gateway",25,"",new MockHttpServletResponse());
        assertThat(after.items().getFirst().get("capture_status")).isEqualTo("unavailable");
    }
    @Test void incompleteResponsesNeverLookLikeCompleteCapturesAndFilterMatchesDetails(){
        var query=new JdbcRequestQuery(jdbc,30);
        for(String state:List.of("partial","disconnected","interrupted","stream_error","gateway_error")){
            request(state,time,"model");
            jdbc.update("INSERT INTO request_details(request_id,started_at,member_id,upstream_mode,method,path,capture_state) VALUES(?,?,'member','subscription','POST','/v1/messages',?)",state,Timestamp.from(time),state);
            assertThat(query.detail(state).orElseThrow().get("capture_status")).as(state).isEqualTo("incomplete");
        }
        var page=controller.search(time.minusSeconds(1),time.plusSeconds(1),"","","","","",null,"incomplete",null,null,null,"","","","","","","gateway",25,"",new MockHttpServletResponse());
        assertThat(page.items()).hasSize(5).allSatisfy(row->assertThat(row.get("capture_status")).isEqualTo("incomplete"));
        request("provider-error",time,"model");
        jdbc.update("INSERT INTO request_details(request_id,started_at,member_id,upstream_mode,method,path,capture_state,upstream_headers_ms,error_type) VALUES('provider-error',?,'member','subscription','POST','/v1/messages','upstream_error',1,'')",Timestamp.from(time));
        assertThat(query.detail("provider-error").orElseThrow().get("capture_status")).isEqualTo("available");
        jdbc.update("UPDATE request_details SET upstream_headers_ms=NULL,error_type='IOException' WHERE request_id='provider-error'");
        assertThat(query.detail("provider-error").orElseThrow().get("capture_status")).isEqualTo("incomplete");
        jdbc.update("UPDATE request_details SET truncated=TRUE WHERE request_id='provider-error'");
        assertThat(query.detail("provider-error").orElseThrow().get("capture_status")).isEqualTo("truncated");
        jdbc.update("UPDATE request_details SET truncated=FALSE,capture_state='pending' WHERE request_id='provider-error'");
        assertThat(query.detail("provider-error").orElseThrow().get("capture_status")).isEqualTo("pending");
    }

    @Test void summaryOmitsPayloadAndLazySectionsPinAnExactCaptureVersion() {
        request("lazy",time.minusSeconds(60L*86400),"model");
        Instant first=Instant.parse("2026-11-01T00:00:00.123456Z"),second=first.plusSeconds(1);
        for(Instant capture:List.of(first,second))
            jdbc.update("INSERT INTO request_details(request_id,started_at,member_id,upstream_mode,method,path,request_body,response_body,request_headers,response_headers,capture_state) VALUES('lazy',?,'member','subscription','POST','/v1/messages',?,?,?,?,'complete')",
                    Timestamp.from(capture),capture.equals(first)?"earlier input":"latest input","output","request headers","response headers");
        var response=new MockHttpServletResponse();
        var summary=controller.summary("lazy",response);
        assertThat(summary).doesNotContainKeys("request_body","response_body","request_headers","response_headers");
        assertThat(summary.get("capture_version")).isEqualTo(second.toString());
        assertThat(summary.get("capture_status")).isEqualTo("available");
        assertThat(response.getHeader("Cache-Control")).isEqualTo("no-store");
        var input=controller.content("lazy",first,"input",new MockHttpServletResponse());
        assertThat(input.body()).isEqualTo("earlier input");
        assertThat(input.requestHeaders()).isNull();assertThat(input.responseHeaders()).isNull();
        assertThat(controller.content("lazy",second,"output",new MockHttpServletResponse()).body()).isEqualTo("output");
        var headers=controller.content("lazy",second,"headers",new MockHttpServletResponse());
        assertThat(headers.body()).isNull();assertThat(headers.requestHeaders()).isEqualTo("request headers");
        assertThat(headers.responseHeaders()).isEqualTo("response headers");
        assertThatThrownBy(()->controller.content("lazy",first,"request_body FROM members",new MockHttpServletResponse())).hasMessageContaining("400");
        // Retention between summary and tab selection must not silently switch captures.
        jdbc.update("DELETE FROM request_details WHERE request_id='lazy' AND started_at=?",Timestamp.from(first));
        assertThatThrownBy(()->controller.content("lazy",first,"input",new MockHttpServletResponse())).hasMessageContaining("404");
        assertThat(controller.content("lazy",second,"input",new MockHttpServletResponse()).body()).isEqualTo("latest input");
    }
    @Test void summaryQueryNeverSelectsBodyOrHeaderColumns() {
        var spy=org.mockito.Mockito.spy(jdbc);
        new JdbcRequestQuery(spy,30).summary("absent");
        var sql=org.mockito.ArgumentCaptor.forClass(String.class);
        org.mockito.Mockito.verify(spy).queryForList(sql.capture(),org.mockito.ArgumentMatchers.any(Timestamp.class),org.mockito.ArgumentMatchers.eq("absent"));
        assertThat(sql.getValue()).doesNotContain("request_body","response_body","request_headers","response_headers");
    }
}
