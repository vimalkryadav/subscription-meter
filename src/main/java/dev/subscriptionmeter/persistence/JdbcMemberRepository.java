package dev.subscriptionmeter.persistence;

import com.fasterxml.jackson.annotation.JsonUnwrapped;
import dev.subscriptionmeter.domain.*;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.*;
import java.util.function.Supplier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.support.TransactionTemplate;

@Repository
public class JdbcMemberRepository implements MemberRepository {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate tx;
    public JdbcMemberRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
        this.tx = new TransactionTemplate(new DataSourceTransactionManager(Objects.requireNonNull(jdbc.getDataSource())));
    }
    private static final String DEFAULT_KEY_MEMBER = """
            SELECT id,name,key_prefix,active,COALESCE(gateway_key_rpm,rpm) AS rpm,
                   COALESCE(gateway_key_concurrency,concurrency_limit) AS concurrency,id AS gateway_key_id,
                   gateway_key_preferred_deployment AS preferred_deployment,managed_by_account IS NOT NULL AS unlimited
              FROM members
            """;
    private Member map(ResultSet rs, int row) throws SQLException {
        return new Member(rs.getString("id"), rs.getString("name"), rs.getString("key_prefix"),
                rs.getBoolean("active"), rs.getInt("rpm"), rs.getInt("concurrency"),
                rs.getString("gateway_key_id"), rs.getString("preferred_deployment"), rs.getBoolean("unlimited"));
    }
    public void add(Member m, String hash, String sealed) {
        jdbc.update("INSERT INTO members(id,name,key_hash,key_sealed,key_prefix,active,rpm,concurrency_limit,gateway_key_rpm,gateway_key_concurrency) VALUES(?,?,?,?,?,?,?,?,?,?)",
                m.id(), m.name(), hash, sealed, m.keyPrefix(), m.active(), m.rpm(), m.concurrency(), m.rpm(), m.concurrency());
    }
    public Optional<Member> findActiveByKeyHash(String hash) {
        var matches = jdbc.query(DEFAULT_KEY_MEMBER + """
                WHERE key_hash=? AND active=TRUE AND gateway_key_active=TRUE
                UNION ALL
                SELECT m.id,m.name,k.key_prefix,m.active,COALESCE(k.rpm,m.rpm),COALESCE(k.concurrency,m.concurrency_limit),
                       k.id,k.preferred_deployment,m.managed_by_account IS NOT NULL
                  FROM member_gateway_keys k JOIN members m ON m.id=k.member_id
                  WHERE k.key_hash=? AND m.active=TRUE AND k.revoked_at IS NULL
                """, this::map, hash, hash);
        return matches.size()==1 ? Optional.of(matches.getFirst()) : Optional.empty();
    }
    public List<Member> list() { return jdbc.query(DEFAULT_KEY_MEMBER + "ORDER BY created_at", this::map); }
    public boolean revoke(String id) {
        return locked(id, false, () -> {
            jdbc.update("UPDATE members SET active=FALSE WHERE id=?", id);
            jdbc.update("UPDATE member_gateway_keys SET revoked_at=CURRENT_TIMESTAMP WHERE member_id=? AND revoked_at IS NULL", id);
            return true;
        });
    }
    public Optional<Member> findById(String id) {
        return jdbc.query(DEFAULT_KEY_MEMBER + "WHERE id=?", this::map, id).stream().findFirst();
    }
    public boolean replaceKey(String id, String hash, String sealed, String prefix, int rpm, int concurrency, boolean requireActive) {
        // Reapprovals must not resurrect extras. Legacy rotation of an active member must not
        // silently re-enable an individually revoked key (or refill a slot already in use).
        if (requireActive) return jdbc.update("""
                UPDATE members SET key_hash=?,key_sealed=?,key_prefix=? WHERE id=? AND active=TRUE AND gateway_key_active=TRUE
                """, hash,sealed,prefix,id)==1;
        return jdbc.update("""
                UPDATE members SET key_hash=?,key_sealed=?,key_prefix=?,rpm=?,concurrency_limit=?,
                       gateway_key_rpm=?,gateway_key_concurrency=?,active=TRUE,gateway_key_active=TRUE
                WHERE id=? AND (gateway_key_active=TRUE OR active=FALSE)
                """, hash,sealed,prefix,rpm,concurrency,rpm,concurrency,id)==1;
    }
    public Optional<String> sealedKey(String id) {
        return jdbc.query("SELECT key_sealed FROM members WHERE id=? AND active=TRUE AND gateway_key_active=TRUE", (rs, row) -> rs.getString(1), id)
                .stream().filter(Objects::nonNull).findFirst();
    }
    private static final String KEY_METADATA="""
            SELECT id,gateway_key_label AS label,key_prefix,gateway_key_preferred_deployment AS preferred_deployment,
                   active AND gateway_key_active AS active, TRUE AS legacy, created_at,
                   COALESCE(gateway_key_rpm,rpm) AS rpm, COALESCE(gateway_key_concurrency,concurrency_limit) AS concurrency,
                   managed_by_account IS NOT NULL AS unlimited
              FROM members WHERE id=?
            UNION ALL
            SELECT k.id,k.label,k.key_prefix,k.preferred_deployment,m.active AND k.revoked_at IS NULL,FALSE,k.created_at,
                   COALESCE(k.rpm,m.rpm),COALESCE(k.concurrency,m.concurrency_limit),m.managed_by_account IS NOT NULL
              FROM member_gateway_keys k JOIN members m ON m.id=k.member_id WHERE m.id=?
            """;
    private static final String KEY_ORDER=" ORDER BY active DESC, legacy DESC, created_at DESC, id";

    private GatewayKey key(ResultSet rs,int row) throws SQLException {
        return new GatewayKey(rs.getString("id"),rs.getString("label"),rs.getString("key_prefix"),
                rs.getString("preferred_deployment"),rs.getBoolean("active"),rs.getBoolean("legacy"),
                rs.getInt("rpm"),rs.getInt("concurrency"),rs.getBoolean("unlimited"));
    }
    public List<GatewayKey> gatewayKeys(String memberId) {
        return jdbc.query(KEY_METADATA+KEY_ORDER,this::key,memberId,memberId);
    }
    public record KeyReport(@JsonUnwrapped GatewayKey metadata, Instant createdAt,
                            Instant lastUsedAt,long requests,long inputTokens,long outputTokens) {}

    public List<KeyReport> keyReport(String memberId,Instant since) {
        // Keep the sums bounded to the reporting window. Last use also includes older traffic.
        return jdbc.query("SELECT k.*,u.requests,u.input_tokens,u.output_tokens," + """
                GREATEST((SELECT MAX(r.started_at) FROM requests r WHERE r.member_id=? AND r.gateway_key_id=k.id),
                         CASE WHEN k.legacy THEN (SELECT MAX(r.started_at) FROM requests r
                                                  WHERE r.member_id=? AND r.gateway_key_id IS NULL) END) AS last_used
                FROM (
                """+KEY_METADATA+"""
                ) k LEFT JOIN (
                    SELECT COALESCE(gateway_key_id,member_id) AS key_id,COUNT(*) AS requests,
                           SUM(input_tokens) AS input_tokens,SUM(output_tokens) AS output_tokens
                      FROM requests WHERE member_id=? AND started_at>=? GROUP BY COALESCE(gateway_key_id,member_id)
                ) u ON u.key_id=k.id
                """+KEY_ORDER,(rs,row)->{
                    Timestamp last=rs.getTimestamp("last_used");
                    return new KeyReport(key(rs,row),rs.getTimestamp("created_at").toInstant(),last==null?null:last.toInstant(),
                            rs.getLong("requests"),rs.getLong("input_tokens"),rs.getLong("output_tokens"));
                },memberId,memberId,memberId,memberId,memberId,Timestamp.from(since));
    }
    public List<GatewayKeyUsage> gatewayKeyUsage(String memberId, Instant since) {
        return jdbc.query("""
                SELECT gateway_key_id, COUNT(*), SUM(input_tokens), SUM(output_tokens)
                FROM requests WHERE member_id=? AND started_at>=? GROUP BY gateway_key_id
                """, (rs, row) -> new GatewayKeyUsage(rs.getString(1), rs.getLong(2), rs.getLong(3), rs.getLong(4)),
                memberId, Timestamp.from(since));
    }
    public Optional<GatewayKey> addGatewayKey(String memberId, String id, String label, String prefix, String deployment, String hash) {
        return tx.execute(status -> {
            var owner = jdbc.queryForList("""
                    SELECT gateway_key_active,rpm,concurrency_limit,managed_by_account FROM members
                    WHERE id=? AND active=TRUE FOR UPDATE
                    """, memberId);
            if (owner.isEmpty()) return Optional.empty();
            var member = owner.getFirst();
            int extras = jdbc.queryForObject("SELECT COUNT(*) FROM member_gateway_keys WHERE member_id=? AND revoked_at IS NULL", Integer.class, memberId);
            if (extras + (Boolean.TRUE.equals(member.get("gateway_key_active")) ? 1 : 0) >= 5) return Optional.empty();
            var key = new GatewayKey(id,label,prefix,deployment,true,false,(int)member.get("rpm"),
                    (int)member.get("concurrency_limit"),member.get("managed_by_account") != null);
            jdbc.update("""
                    INSERT INTO member_gateway_keys(id,member_id,label,key_hash,key_prefix,preferred_deployment,rpm,concurrency)
                    VALUES(?,?,?,?,?,?,?,?)
                    """, id,memberId,label,hash,prefix,deployment,key.rpm(),key.concurrency());
            return Optional.of(key);
        });
    }
    public boolean rotateGatewayKey(String memberId, String keyId, String hash, String prefix, String legacySealed) {
        return locked(memberId, true, () -> memberId.equals(keyId)
                ? jdbc.update("UPDATE members SET key_hash=?,key_prefix=?,key_sealed=? WHERE id=? AND gateway_key_active=TRUE",
                    hash, prefix, legacySealed, memberId) == 1
                : jdbc.update("UPDATE member_gateway_keys SET key_hash=?,key_prefix=? WHERE member_id=? AND id=? AND revoked_at IS NULL",
                    hash, prefix, memberId, keyId) == 1);
    }
    public boolean revokeGatewayKey(String memberId, String keyId, String legacyRetiredHash) {
        return locked(memberId, true, () -> memberId.equals(keyId)
                ? jdbc.update("UPDATE members SET gateway_key_active=FALSE,key_hash=?,key_sealed=NULL WHERE id=? AND gateway_key_active=TRUE",
                    legacyRetiredHash, memberId) == 1
                : jdbc.update("UPDATE member_gateway_keys SET revoked_at=CURRENT_TIMESTAMP WHERE member_id=? AND id=? AND revoked_at IS NULL",
                    memberId, keyId) == 1);
    }
    public boolean updateGatewayKey(String memberId, String keyId, String label, String preferredDeployment) {
        return locked(memberId, true, () -> memberId.equals(keyId)
                ? jdbc.update("UPDATE members SET gateway_key_label=?,gateway_key_preferred_deployment=? WHERE id=? AND gateway_key_active=TRUE",
                    label, preferredDeployment, memberId) == 1
                : jdbc.update("UPDATE member_gateway_keys SET label=?,preferred_deployment=? WHERE member_id=? AND id=? AND revoked_at IS NULL",
                    label, preferredDeployment, memberId, keyId) == 1);
    }
    public boolean updateGatewayKeyLimits(String memberId, String keyId, int rpm, int concurrency) {
        return locked(memberId, true, () -> memberId.equals(keyId)
                ? jdbc.update("UPDATE members SET gateway_key_rpm=?,gateway_key_concurrency=? WHERE id=? AND gateway_key_active=TRUE",
                    rpm, concurrency, memberId) == 1
                : jdbc.update("UPDATE member_gateway_keys SET rpm=?,concurrency=? WHERE member_id=? AND id=? AND revoked_at IS NULL",
                    rpm, concurrency, memberId, keyId) == 1);
    }
    public boolean validPreferredDeployment(String memberId, String deployment) {
        return jdbc.queryForObject("""
                SELECT COUNT(*) FROM routing_deployments WHERE id=? AND enabled=TRUE AND kind IN ('anthropic','codex')
                  AND (reserved_for IS NULL OR reserved_for=?)
                """, Integer.class, deployment, memberId) == 1;
    }
    private boolean locked(String id, boolean requireActive, Supplier<Boolean> action) {
        // Lock the owner before reading its key count or changing a key. This serializes
        // create/revoke across all gateway instances, including legacy/member revocation.
        return Boolean.TRUE.equals(tx.execute(status -> jdbc.query("SELECT active FROM members WHERE id=? FOR UPDATE",
                (rs, row) -> rs.getBoolean(1), id).stream().findFirst().filter(active -> !requireActive || active)
                .map(active -> action.get()).orElse(false)));
    }
}
