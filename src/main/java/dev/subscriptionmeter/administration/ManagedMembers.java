package dev.subscriptionmeter.administration;

import dev.subscriptionmeter.persistence.JdbcMemberRepository;
import dev.subscriptionmeter.portal.PortalAccessService;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Repository
public class ManagedMembers {
    private final JdbcTemplate jdbc;
    private final JdbcMemberRepository members;
    private final PortalAccessService portal;
    public ManagedMembers(JdbcTemplate jdbc,JdbcMemberRepository members,PortalAccessService portal) {
        this.jdbc=jdbc; this.members=members; this.portal=portal;
    }

    public record DirectoryEntry(String id,String name,String keyPrefix,boolean active,int rpm,int concurrency,
                                 boolean managed,boolean managedByMe,boolean loginDisabled) {}
    public List<DirectoryEntry> directory(String actor) {
        return jdbc.query("""
                SELECT m.id,m.name,m.key_prefix,m.active,m.rpm,m.concurrency_limit,m.managed_by_account,
                       EXISTS (SELECT 1 FROM portal_key_requests k JOIN portal_accounts a ON a.id=k.account_id
                                WHERE k.member_id=m.id AND a.disabled_at IS NOT NULL) AS login_disabled
                  FROM members m ORDER BY m.created_at
                """,(r,n)->new DirectoryEntry(r.getString("id"),r.getString("name"),r.getString("key_prefix"),
                r.getBoolean("active"),r.getInt("rpm"),r.getInt("concurrency_limit"),r.getString("managed_by_account")!=null,
                actor!=null && actor.equals(r.getString("managed_by_account")),r.getBoolean("login_disabled")));
    }
    public void claim(String id,String actor) {
        if(jdbc.update("""
                UPDATE members SET managed_by_account=? WHERE id=? AND (managed_by_account IS NULL OR managed_by_account=?)
                """,actor,id,actor)!=1) throw missing();
    }
    public void release(String id,String actor) {
        if(jdbc.update("UPDATE members SET managed_by_account=NULL WHERE id=? AND managed_by_account=?",id,actor)!=1) throw missing();
    }
    public void lockOwned(String id,String actor) {
        if(jdbc.queryForList("SELECT id FROM members WHERE id=? AND managed_by_account=? FOR UPDATE",String.class,id,actor).isEmpty())
            throw missing();
    }
    private ResponseStatusException missing() { return new ResponseStatusException(HttpStatus.NOT_FOUND); }

    public record LinkedAccount(String id,String username,boolean disabled,boolean admin) {}
    public List<LinkedAccount> accounts(String id) {
        return jdbc.query("""
                SELECT a.id,a.username,a.disabled_at,a.role FROM portal_key_requests k JOIN portal_accounts a ON a.id=k.account_id
                 WHERE k.member_id=? ORDER BY a.id
                """,(r,n)->new LinkedAccount(r.getString("id"),r.getString("username"),r.getTimestamp("disabled_at")!=null,
                "admin".equals(r.getString("role"))),id);
    }
    public void setLoginDisabled(String accountId,boolean disabled) {
        var role=jdbc.queryForList("SELECT role FROM portal_accounts WHERE id=? FOR UPDATE",String.class,accountId)
                .stream().findFirst().orElseThrow(this::missing);
        if(disabled && "admin".equals(role)) throw new ResponseStatusException(HttpStatus.CONFLICT,"Admin login is required");
        if(disabled) {
            jdbc.update("UPDATE portal_accounts SET disabled_at=COALESCE(disabled_at,CURRENT_TIMESTAMP) WHERE id=?",accountId);
            // All refresh and access tokens inherit their session anchor's expiry, including after re-enable.
            jdbc.update("UPDATE portal_sessions SET expires_at=CURRENT_TIMESTAMP WHERE account_id=? AND expires_at>CURRENT_TIMESTAMP",accountId);
        } else {
            jdbc.update("UPDATE portal_accounts SET disabled_at=NULL WHERE id=?",accountId);
        }
    }

    private record MemberRow(String id,String name,boolean active) {}
    public record Report(String id,String name,boolean active,List<LinkedAccount> accounts,List<JdbcMemberRepository.KeyReport> keys,
                         List<PortalAccessService.DeploymentChoice> deployments) {}
    @Transactional(readOnly=true,isolation=Isolation.REPEATABLE_READ)
    public List<Report> report(String actor) {
        var since=Instant.now().minus(7,ChronoUnit.DAYS);
        var owned=jdbc.query("SELECT id,name,active FROM members WHERE managed_by_account=? ORDER BY name,id",
                (r,n)->new MemberRow(r.getString(1),r.getString(2),r.getBoolean(3)),actor);
        return owned.stream().map(m->new Report(m.id(),m.name(),m.active(),accounts(m.id()),members.keyReport(m.id(),since),
                portal.deploymentChoices(m.id()))).toList();
    }
}
