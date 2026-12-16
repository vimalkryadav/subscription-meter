package dev.subscriptionmeter.web;

import dev.subscriptionmeter.administration.AdminActionAudit;
import dev.subscriptionmeter.administration.ManagedMembers;
import dev.subscriptionmeter.portal.PortalAuthFilter;
import dev.subscriptionmeter.portal.PortalController.GatewayKeyInput;
import dev.subscriptionmeter.security.MemberService;
import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/admin/api")
public class ManagedKeysController {
    private final ManagedMembers managed;
    private final MemberService members;
    private final AdminActionAudit audit;
    public ManagedKeysController(ManagedMembers managed,MemberService members,AdminActionAudit audit) {
        this.managed=managed; this.members=members; this.audit=audit;
    }
    // Only a portal admin session has an actor. Bootstrap credentials cannot take ownership.
    private String actor(HttpServletRequest request) {
        if(request.getAttribute(PortalAuthFilter.ACCOUNT) instanceof String id) return id;
        throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
    }
    public record Manage(boolean disableLogin) {}
    @PostMapping("/managed-members/{memberId}") @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void manage(@PathVariable String memberId,@RequestBody(required=false) Manage body,HttpServletRequest request) {
        String owner=actor(request);
        boolean disable=body!=null && body.disableLogin();
        // Take account locks before the member lock, as portal key issuance does.
        if(disable) for(var account:managed.accounts(memberId)) {
            if(!account.admin()) changeLogin(account.id(),true,request);
        }
        managed.claim(memberId,owner);
        audit.record(request,"member.manage",memberId,Map.of("disableLogin",disable));
    }
    @DeleteMapping("/managed-members/{memberId}") @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void release(@PathVariable String memberId,HttpServletRequest request) {
        managed.release(memberId,actor(request));
        audit.record(request,"member.unmanage",memberId,Map.of());
    }
    @PostMapping("/portal-accounts/{accountId}/disable") @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void disable(@PathVariable String accountId,HttpServletRequest request) {
        actor(request);
        changeLogin(accountId,true,request);
    }
    @PostMapping("/portal-accounts/{accountId}/enable") @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void enable(@PathVariable String accountId,HttpServletRequest request) {
        actor(request);
        changeLogin(accountId,false,request);
    }
    private void changeLogin(String id,boolean disable,HttpServletRequest request) {
        managed.setLoginDisabled(id,disable);
        audit.record(request,disable?"portal.login.disable":"portal.login.enable",id,Map.of());
    }

    @GetMapping("/managed-keys")
    public List<ManagedMembers.Report> keys(HttpServletRequest request) {
        return managed.report(actor(request));
    }
    @PostMapping("/managed-keys/{memberId}") @ResponseStatus(HttpStatus.CREATED)
    @Transactional
    public MemberService.IssuedGatewayKey create(@PathVariable String memberId,@RequestBody GatewayKeyInput body,HttpServletRequest request) {
        managed.lockOwned(memberId,actor(request));
        var issued=members.createGatewayKey(memberId,body.label(),body.preferredDeployment());
        recordKey(request,"create",memberId,issued.gatewayKey().id());
        return issued;
    }
    @PatchMapping("/managed-keys/{memberId}/{keyId}") @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void update(@PathVariable String memberId,@PathVariable String keyId,@RequestBody Map<String,String> changes,HttpServletRequest request) {
        managed.lockOwned(memberId,actor(request));
        var key=members.gatewayKeys(memberId).stream().filter(k->k.id().equals(keyId) && k.active()).findFirst()
                .orElseThrow(()->new ResponseStatusException(HttpStatus.NOT_FOUND));
        members.updateGatewayKey(memberId,keyId,changes.getOrDefault("label",key.label()),
                changes.getOrDefault("preferredDeployment",key.preferredDeployment()));
        recordKey(request,"update",memberId,keyId);
    }
    @PostMapping("/managed-keys/{memberId}/{keyId}/rotate")
    @Transactional
    public MemberService.IssuedGatewayKey rotate(@PathVariable String memberId,@PathVariable String keyId,HttpServletRequest request) {
        managed.lockOwned(memberId,actor(request));
        var issued=members.rotateGatewayKey(memberId,keyId,false);
        recordKey(request,"rotate",memberId,keyId);
        return issued;
    }
    @DeleteMapping("/managed-keys/{memberId}/{keyId}") @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void revoke(@PathVariable String memberId,@PathVariable String keyId,HttpServletRequest request) {
        managed.lockOwned(memberId,actor(request));
        members.revokeGatewayKey(memberId,keyId);
        recordKey(request,"revoke",memberId,keyId);
    }
    private void recordKey(HttpServletRequest request,String action,String memberId,String keyId) {
        audit.record(request,"member.key."+action,memberId,Map.of("gatewayKeyId",keyId));
    }
}
