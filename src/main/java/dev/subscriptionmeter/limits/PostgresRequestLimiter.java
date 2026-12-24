package dev.subscriptionmeter.limits;

import dev.subscriptionmeter.domain.Member;
import dev.subscriptionmeter.deployment.InstanceLease;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

/** Small-population serialized admission: limits remain exact across blue and green. */
@Component
public class PostgresRequestLimiter implements RequestLimiter {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate tx;
    private final InstanceLease owner;
    private final long lifetime;
    public PostgresRequestLimiter(JdbcTemplate jdbc,PlatformTransactionManager manager,InstanceLease owner,
                                  @Value("${meter.timeout-seconds:300}") int timeout) {
        this.jdbc=new JdbcTemplate(java.util.Objects.requireNonNull(jdbc.getDataSource())); this.jdbc.setQueryTimeout(3);
        tx=new TransactionTemplate(manager); tx.setTimeout(3); this.owner=owner; lifetime=(timeout+60L)*1000;
    }
    public Permit acquire(Member member) {
        owner.requireHealthy();
        String id=UUID.randomUUID().toString();
        tx.executeWithoutResult(status -> {
            jdbc.queryForObject("SELECT name FROM coordination_locks WHERE name='admission' FOR UPDATE",String.class);
            long now=owner.databaseNow();
            Long until=jdbc.queryForObject("SELECT lease_until FROM gateway_instances WHERE id=?",Long.class,owner.id());
            if(until==null || until<=now) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,"Instance lease unavailable");
            jdbc.update("DELETE FROM gateway_admissions WHERE admitted_at<? AND (closed=TRUE OR owner_instance IN (SELECT id FROM gateway_instances WHERE lease_until<?))",now-60000,now);
            if (member.rpm()!=null || member.concurrency()!=null) {
                int rpm=jdbc.queryForObject("""
                        SELECT COUNT(*) FROM gateway_admissions WHERE member_id=? AND gateway_key_id=? AND admitted_at>?
                        """,Integer.class,member.id(),member.gatewayKeyId(),now-60000);
                // A live request holds its permit until close or fencing, even past expires_at.
                int active=jdbc.queryForObject("""
                        SELECT COUNT(*) FROM gateway_admissions a JOIN gateway_instances i ON a.owner_instance=i.id
                        WHERE a.member_id=? AND a.gateway_key_id=? AND a.closed=FALSE AND i.lease_until>?
                        """,Integer.class,member.id(),member.gatewayKeyId(),now);
                if((member.rpm()!=null && rpm>=member.rpm()) || (member.concurrency()!=null && active>=member.concurrency()))
                    throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS,"Key request limit reached");
            }
            jdbc.update("INSERT INTO gateway_admissions(id,member_id,gateway_key_id,owner_instance,admitted_at,expires_at) VALUES(?,?,?,?,?,?)",
                    id,member.id(),member.gatewayKeyId(),owner.id(),now,now+lifetime);
        });
        AtomicBoolean closed=new AtomicBoolean();
        return () -> { if(closed.compareAndSet(false,true)) jdbc.update("UPDATE gateway_admissions SET closed=TRUE WHERE id=? AND owner_instance=?",id,owner.id()); };
    }
}
