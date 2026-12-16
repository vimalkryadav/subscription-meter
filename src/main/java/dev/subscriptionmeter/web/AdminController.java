package dev.subscriptionmeter.web;

import dev.subscriptionmeter.domain.*;
import dev.subscriptionmeter.security.MemberService;
import dev.subscriptionmeter.administration.AdminActionAudit;
import dev.subscriptionmeter.administration.ManagedMembers;
import dev.subscriptionmeter.portal.PortalAuthFilter;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.transaction.annotation.Transactional;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import java.math.BigDecimal;
import java.nio.file.*;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/admin")
public class AdminController {
    private final MemberService members;
    private final ManagedMembers managed;
    private final AnalyticsReader analytics;
    private final String mode, tokenFile;
    private final org.springframework.jdbc.core.JdbcTemplate jdbc;
    private final dev.subscriptionmeter.audit.AuditStore audit;
    private final AdminActionAudit actionAudit;
    @Value("${meter.audit.retention-days:0}") private int retentionDays;
    @Value("${meter.audit.timescale-enabled:false}") private boolean timescale;
    public AdminController(MemberService members, AnalyticsReader analytics, @Value("${meter.mode}") String mode,
            @Value("${meter.upstream-token-file}") String tokenFile,org.springframework.jdbc.core.JdbcTemplate jdbc,
            dev.subscriptionmeter.audit.AuditStore audit, AdminActionAudit actionAudit, ManagedMembers managed) {
        this.managed=managed;
        this.members = members; this.analytics = analytics; this.mode = mode; this.tokenFile = tokenFile;this.jdbc=jdbc;this.audit=audit;this.actionAudit=actionAudit;
    }
    public record NewMember(@NotBlank @Size(max=100) String name, @Min(1) @Max(600) int rpm,
                            @Min(1) @Max(20) int concurrency) {}
    @PostMapping("/members") @ResponseStatus(HttpStatus.CREATED)
    @Transactional
    public MemberService.IssuedKey create(@Valid @RequestBody NewMember body,HttpServletRequest request) {
        var issued=members.create(body.name().strip(), body.rpm(), body.concurrency());
        actionAudit.record(request,"member.create",issued.member().id(),Map.of("rpm",body.rpm(),"concurrency",body.concurrency()));
        return issued;
    }
    @GetMapping("/members") public List<ManagedMembers.DirectoryEntry> list(HttpServletRequest request) {
        return managed.directory((String)request.getAttribute(PortalAuthFilter.ACCOUNT));
    }
    @GetMapping("/api/members/{memberId}/keys")
    public List<GatewayKey> keys(@PathVariable String memberId) {
        var keys = members.gatewayKeys(memberId);
        if (keys.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        return keys;
    }
    public record KeyLimits(@NotNull @Min(1) @Max(10000) @Digits(integer=5, fraction=0) BigDecimal rpm,
                            @NotNull @Min(1) @Max(1000) @Digits(integer=4, fraction=0) BigDecimal concurrency) {}
    @Transactional
    @PatchMapping("/api/members/{memberId}/keys/{keyId}/limits") @ResponseStatus(HttpStatus.NO_CONTENT)
    public void updateKeyLimits(@PathVariable String memberId, @PathVariable String keyId,
                                @Valid @RequestBody KeyLimits limits, HttpServletRequest request) {
        members.updateGatewayKeyLimits(memberId, keyId, limits.rpm().intValueExact(), limits.concurrency().intValueExact());
        actionAudit.record(request,"member.key.limits.update",memberId,
                Map.of("gatewayKeyId",keyId,"rpm",limits.rpm(),"concurrency",limits.concurrency()));
    }
    /** Shows an active member's current key again. Every reveal is recorded in the admin action log. */
    @GetMapping("/members/{id}/key") public Map<String, String> key(@PathVariable String id,HttpServletRequest request) {
        members.find(id);
        String key=members.currentKey(id).orElseThrow(()->new ResponseStatusException(HttpStatus.CONFLICT,
                "No viewable key: it predates viewable keys or access is revoked. Replace the key to get one."));
        actionAudit.record(request,"member.key.reveal",id,Map.of());
        return Map.of("key",key);
    }
    @Transactional
    @DeleteMapping("/members/{id}") public Map<String, String> revoke(@PathVariable String id,HttpServletRequest request) {
        members.find(id);members.revoke(id);actionAudit.record(request,"member.revoke",id,Map.of());
        return Map.of("revoked", id, "note", "New requests blocked; in-flight requests may finish.");
    }
    @GetMapping("/analytics") public Map<String, Object> analytics(@RequestParam(defaultValue="7") int days) {
        if (days < 1 || days > 90) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        return Map.of("mode", mode, "rows", analytics.summarize(Instant.now().minus(days, ChronoUnit.DAYS)),
                "note", "Observed tokens; not subscription allowance or a bill. Partial usage may be incomplete.");
    }
    @GetMapping("/status") public Map<String, Object> status() {
        boolean configured = false;
        try { configured = Files.isRegularFile(Path.of(tokenFile)) && Files.size(Path.of(tokenFile))>0; }
        catch (java.io.IOException ignored) { }
        var successful=jdbc.queryForList("SELECT started_at,model FROM requests WHERE provider='anthropic' AND path='/v1/messages' AND state='complete' AND status_code=200 ORDER BY started_at DESC LIMIT 1");
        var latest=jdbc.queryForList("SELECT started_at,state,status_code FROM requests WHERE provider='anthropic' AND path='/v1/messages' ORDER BY started_at DESC LIMIT 1");
        var status=new LinkedHashMap<String,Object>();
        status.put("mode",mode);status.put("credentialConfigured",configured);
        status.put("subscriptionCompatibility",successful.isEmpty()?"unverified":"generation observed");
        status.put("lastSuccessfulGeneration",successful.isEmpty()?null:successful.getFirst());
        status.put("latestGeneration",latest.isEmpty()?null:latest.getFirst());
        status.put("runtime",Runtime.version().toString());status.put("limits","shared PostgreSQL admission");
        status.put("thread",Thread.currentThread().isVirtual()?"virtual":"platform");
        status.put("fullCapture",false);status.put("capturePolicy",audit.requiresAcknowledgedForwarding()?"bounded redacted capture; broker acknowledgement before forwarding":"bounded redacted capture; best effort after admission");
        status.put("auditReady",audit.ready());status.put("detailRetentionDays",retentionDays);status.put("timescaleEnabled",timescale);
        return status;
    }
}
