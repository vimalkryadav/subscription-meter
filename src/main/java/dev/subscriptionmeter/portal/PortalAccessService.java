package dev.subscriptionmeter.portal;

import dev.subscriptionmeter.routing.Deployment;
import dev.subscriptionmeter.routing.DeploymentRegistry;
import dev.subscriptionmeter.security.MemberService;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.*;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
public class PortalAccessService {
    private final AccountRepository accounts;
    private final KeyRequestRepository requests;
    private final MemberService members;
    private final DeploymentRegistry deployments;
    public PortalAccessService(AccountRepository accounts,KeyRequestRepository requests,MemberService members,
                               DeploymentRegistry deployments) {
        this.accounts=accounts; this.requests=requests; this.members=members; this.deployments=deployments;
    }
    private ResponseStatusException conflict() { return new ResponseStatusException(HttpStatus.CONFLICT,"Access state changed. Refresh and try again."); }
    private KeyRequest required(String accountId) { return requests.byAccount(accountId).orElseThrow(this::conflict); }
    public String state(KeyRequest r) {
        return r.state().equals("active") && !members.find(r.memberId()).active()?"revoked":r.state();
    }
    public Map<String,Object> status(String accountId) {
        Map<String,Object> result=new LinkedHashMap<>();
        var request=requests.byAccount(accountId);
        result.put("state",request.map(this::state).orElse("none"));
        request.ifPresent(r->{
            result.put("request",r);
            if(r.memberId()!=null) result.put("member",members.find(r.memberId()));
            if(r.memberId()!=null && "active".equals(state(r))) members.currentKey(r.memberId()).ifPresent(key->result.put("token",key));
        });
        result.put("usage",requests.usage(accountId));
        return result;
    }
    @Transactional
    public void request(String accountId,String reason) {
        accounts.lock(accountId);
        requests.byAccount(accountId).ifPresent(r->{
            if(!Set.of("rejected","revoked").contains(state(r))) throw conflict();
        });
        requests.submit(accountId,reason.strip());
    }
    @Transactional
    public void decide(String id,boolean approve,int rpm,int concurrency) {
        var initial=requests.byRequestId(id).orElseThrow(()->new ResponseStatusException(HttpStatus.NOT_FOUND));
        accounts.lock(initial.accountId());
        var current=required(initial.accountId());
        if(!current.state().equals("pending")) throw conflict();
        requests.decide(id,approve?"approved":"rejected",rpm,concurrency);
    }
    @Transactional
    public MemberService.IssuedKey issue(String accountId,boolean rotation) {
        var account=accounts.lock(accountId);
        var request=required(accountId);
        if(!state(request).equals(rotation?"active":"approved")) throw conflict();
        var key=request.memberId()==null?members.create(account.displayName()+" (@"+account.username()+")",request.rpm(),request.concurrency()):
                members.rotate(request.memberId(),request.rpm(),request.concurrency(),rotation);
        requests.issued(request.id(),key.member().id());
        return key;
    }
    public record DeploymentChoice(String id, String name) {}

    private String activeMember(String accountId) {
        var request=requests.byAccount(accountId).orElseThrow(()->new ResponseStatusException(HttpStatus.FORBIDDEN));
        if(!"active".equals(request.state()) || request.memberId()==null || !members.find(request.memberId()).active())
            throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return request.memberId();
    }
    private boolean canPrefer(Deployment deployment,String memberId) {
        return deployment.enabled() && !deployment.broker() && (!deployment.reserved() || deployment.isReservedFor(memberId));
    }
    private String preferredDeployment(String preference,String memberId) {
        if(preference==null || preference.isBlank()) return null;
        String id=preference.strip();
        if(deployments.find(id).filter(d->canPrefer(d,memberId)).isEmpty())
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Choose an available deployment or use default routing.");
        return id;
    }
    public List<DeploymentChoice> deploymentChoices(String memberId) {
        return deployments.all().stream().filter(d->canPrefer(d,memberId))
                .map(d->new DeploymentChoice(d.id(),d.name())).toList();
    }
    public Map<String,Object> gatewayKeys(String accountId) {
        String memberId=activeMember(accountId);
        return Map.of("keys",members.gatewayKeys(memberId),"deployments",deploymentChoices(memberId),
                "usage",members.gatewayKeyUsage(memberId,Instant.now().minus(30,ChronoUnit.DAYS)));
    }
    public MemberService.IssuedGatewayKey createGatewayKey(String accountId,String label,String preference) {
        String memberId=activeMember(accountId);
        return members.createGatewayKey(memberId,label,preferredDeployment(preference,memberId));
    }
    public void updateGatewayKey(String accountId,String keyId,String label,String preference) {
        String memberId=activeMember(accountId);
        members.updateGatewayKey(memberId,keyId,label,preferredDeployment(preference,memberId));
    }
    public MemberService.IssuedGatewayKey rotateGatewayKey(String accountId,String keyId) {
        return members.rotateGatewayKey(activeMember(accountId),keyId);
    }
    public void revokeGatewayKey(String accountId,String keyId) {
        members.revokeGatewayKey(activeMember(accountId),keyId);
    }

    @Transactional
    public void revoke(String id) {
        var initial=requests.byRequestId(id).orElseThrow(()->new ResponseStatusException(HttpStatus.NOT_FOUND));
        accounts.lock(initial.accountId());
        var current=required(initial.accountId());
        if(current.memberId()!=null) members.revoke(current.memberId());
        requests.revoke(id);
    }
    public List<Map<String,Object>> list() {
        return requests.list().stream().map(r->Map.<String,Object>of("request",r,"state",state(r))).toList();
    }
}
