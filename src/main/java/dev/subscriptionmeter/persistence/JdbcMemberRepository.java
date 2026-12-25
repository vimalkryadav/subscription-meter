package dev.subscriptionmeter.persistence;

import static dev.subscriptionmeter.domain.RequestSource.GATEWAY;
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
            SELECT m.id,m.name,m.key_prefix,m.active,p.rpm,p.concurrency,m.id AS gateway_key_id
              FROM members m JOIN key_profiles p ON p.id=m.gateway_key_profile_id
            """;
    private Member map(ResultSet rs, int row) throws SQLException {
        return new Member(rs.getString("id"), rs.getString("name"), rs.getString("key_prefix"),
                rs.getBoolean("active"), rs.getObject("rpm",Integer.class), rs.getObject("concurrency",Integer.class),
                rs.getString("gateway_key_id"));
    }
    public void add(Member m, String hash, String sealed) {
        jdbc.update("INSERT INTO members(id,name,key_hash,key_sealed,key_prefix,active,rpm,concurrency_limit,gateway_key_rpm,gateway_key_concurrency) VALUES(?,?,?,?,?,?,?,?,?,?)",
                m.id(), m.name(), hash, sealed, m.keyPrefix(), m.active(), m.rpm(), m.concurrency(), m.rpm(), m.concurrency());
    }
    public Optional<Member> findActiveByKeyHash(String hash) {
        var matches = jdbc.query(DEFAULT_KEY_MEMBER + """
                WHERE key_hash=? AND active=TRUE AND gateway_key_active=TRUE
                UNION ALL
                SELECT m.id,m.name,k.key_prefix,m.active,p.rpm,p.concurrency,
                       k.id
                  FROM member_gateway_keys k JOIN members m ON m.id=k.member_id JOIN key_profiles p ON p.id=k.profile_id
                 WHERE k.key_hash=? AND m.active=TRUE AND k.revoked_at IS NULL
                """, this::map, hash, hash);
        return matches.size()==1 ? Optional.of(matches.getFirst()) : Optional.empty();
    }
    public List<Member> list() { return jdbc.query(DEFAULT_KEY_MEMBER + "ORDER BY m.created_at", this::map); }
    public boolean revoke(String id) {
        return locked(id, false, () -> {
            jdbc.update("UPDATE members SET active=FALSE WHERE id=?", id);
            jdbc.update("UPDATE member_gateway_keys SET revoked_at=CURRENT_TIMESTAMP WHERE member_id=? AND revoked_at IS NULL", id);
            return true;
        });
    }
    public boolean restore(String id) {
        return locked(id, false, () -> {
            // Only the original key returns. Additional keys stay revoked; each may have been revoked for its own reason.
            if (jdbc.update("UPDATE members SET active=TRUE WHERE id=? AND active=FALSE AND gateway_key_active=TRUE", id) != 1) return false;
            jdbc.update("UPDATE portal_key_requests SET state='active' WHERE member_id=? AND state='revoked'", id);
            return true;
        });
    }
    public Optional<Member> findById(String id) {
        return jdbc.query(DEFAULT_KEY_MEMBER + "WHERE m.id=?", this::map, id).stream().findFirst();
    }
    public boolean replaceKey(String id, String hash, String sealed, String prefix, int rpm, int concurrency, boolean requireActive) {
        // Reapprovals must not resurrect extras. Legacy rotation of an active member must not
        // silently re-enable an individually revoked key (or refill a slot already in use).
        if (requireActive) return jdbc.update("""
                UPDATE members SET key_hash=?,key_sealed=?,key_prefix=? WHERE id=? AND active=TRUE AND gateway_key_active=TRUE
                """, hash,sealed,prefix,id)==1;
        return jdbc.update("""
                UPDATE members SET key_hash=?,key_sealed=?,key_prefix=?,rpm=?,concurrency_limit=?,
                       gateway_key_rpm=?,gateway_key_concurrency=?,gateway_key_profile_id='default',active=TRUE,gateway_key_active=TRUE
                WHERE id=? AND (gateway_key_active=TRUE OR active=FALSE)
                """, hash,sealed,prefix,rpm,concurrency,rpm,concurrency,id)==1;
    }
    public Optional<String> sealedKey(String id) {
        return jdbc.query("SELECT key_sealed FROM members WHERE id=? AND active=TRUE AND gateway_key_active=TRUE", (rs, row) -> rs.getString(1), id)
                .stream().filter(Objects::nonNull).findFirst();
    }
    private static final String KEY_METADATA="""
            SELECT m.id,m.gateway_key_label AS label,m.key_prefix,
                   m.active AND m.gateway_key_active AS active,TRUE AS legacy,m.created_at,p.rpm,p.concurrency,
                   p.id AS profile_id,p.name AS profile_name
              FROM members m JOIN key_profiles p ON p.id=m.gateway_key_profile_id WHERE m.id=?
            UNION ALL
            SELECT k.id,k.label,k.key_prefix,m.active AND k.revoked_at IS NULL,FALSE,k.created_at,
                   p.rpm,p.concurrency,p.id,p.name
              FROM member_gateway_keys k JOIN members m ON m.id=k.member_id JOIN key_profiles p ON p.id=k.profile_id WHERE m.id=?
            """;
    private static final String KEY_ORDER=" ORDER BY active DESC, legacy DESC, created_at DESC, id";

    private GatewayKey key(ResultSet rs,int row) throws SQLException {
        return new GatewayKey(rs.getString("id"),rs.getString("label"),rs.getString("key_prefix"),
                rs.getBoolean("active"),rs.getBoolean("legacy"),
                rs.getObject("rpm",Integer.class),rs.getObject("concurrency",Integer.class),
                rs.getString("profile_id"),rs.getString("profile_name"));
    }
    public List<GatewayKey> gatewayKeys(String memberId) {
        return jdbc.query(KEY_METADATA+KEY_ORDER,this::key,memberId,memberId);
    }
    public record KeyReport(@JsonUnwrapped GatewayKey metadata, Instant createdAt,
                            Instant lastUsedAt,long requests,long inputTokens,long outputTokens) {}

    public List<KeyReport> keyReport(String memberId,Instant since) {
        // Keep the sums bounded to the reporting window. Last use also includes older traffic.
        return jdbc.query("SELECT k.*,u.requests,u.input_tokens,u.output_tokens," + """
                GREATEST((SELECT MAX(r.started_at) FROM requests r WHERE r.%s AND r.member_id=? AND r.gateway_key_id=k.id),
                         CASE WHEN k.legacy THEN (SELECT MAX(r.started_at) FROM requests r
                                                  WHERE r.%s AND r.member_id=? AND r.gateway_key_id IS NULL) END) AS last_used
                FROM (
                """.formatted(GATEWAY, GATEWAY)+KEY_METADATA+"""
                ) k LEFT JOIN (
                    SELECT COALESCE(gateway_key_id,member_id) AS key_id,COUNT(*) AS requests,
                           SUM(input_tokens) AS input_tokens,SUM(output_tokens) AS output_tokens
                      FROM requests WHERE %s AND member_id=? AND started_at>=? GROUP BY COALESCE(gateway_key_id,member_id)
                ) u ON u.key_id=k.id
                """.formatted(GATEWAY)+KEY_ORDER,(rs,row)->{
                    Timestamp last=rs.getTimestamp("last_used");
                    return new KeyReport(key(rs,row),rs.getTimestamp("created_at").toInstant(),last==null?null:last.toInstant(),
                            rs.getLong("requests"),rs.getLong("input_tokens"),rs.getLong("output_tokens"));
                },memberId,memberId,memberId,memberId,memberId,Timestamp.from(since));
    }
    /** {@code lastUsedAt} is null when the key was not used in the reporting window. */
    public record KeyActivity(@JsonUnwrapped GatewayKey metadata, Instant lastUsedAt, long requests, long tokens) {}
    /** Keys and recent use of every member. The ledger is read once, not once per member. */
    public Map<String,List<KeyActivity>> keyActivity(Instant since) {
        record Use(Instant last,long requests,long tokens) {}
        var used=new HashMap<String,Use>();
        jdbc.query("""
                SELECT COALESCE(gateway_key_id,member_id) AS key_id,MAX(started_at) AS last_used,COUNT(*) AS requests,
                       SUM(input_tokens+output_tokens+cache_creation_input_tokens+cache_read_input_tokens) AS tokens
                  FROM requests WHERE %s AND started_at>=? GROUP BY COALESCE(gateway_key_id,member_id)
                """.formatted(GATEWAY),rs->{ used.put(rs.getString("key_id"),new Use(rs.getTimestamp("last_used").toInstant(),rs.getLong("requests"),rs.getLong("tokens"))); },Timestamp.from(since));
        var result=new LinkedHashMap<String,List<KeyActivity>>();
        for(String member:jdbc.queryForList("SELECT id FROM members ORDER BY name,id",String.class))
            result.put(member,gatewayKeys(member).stream().map(key->{
                var use=used.getOrDefault(key.id(),new Use(null,0,0));
                return new KeyActivity(key,use.last(),use.requests(),use.tokens());
            }).toList());
        return result;
    }
    public List<GatewayKeyUsage> gatewayKeyUsage(String memberId, Instant since) {
        return jdbc.query("""
                SELECT gateway_key_id, COUNT(*), SUM(input_tokens), SUM(output_tokens)
                FROM requests WHERE %s AND member_id=? AND started_at>=? GROUP BY gateway_key_id
                """.formatted(GATEWAY), (rs, row) -> new GatewayKeyUsage(rs.getString(1), rs.getLong(2), rs.getLong(3), rs.getLong(4)),
                memberId, Timestamp.from(since));
    }
    public Optional<GatewayKey> addGatewayKey(String memberId, String id, String label, String prefix, String hash) {
        return tx.execute(status -> {
            var owner = jdbc.queryForList("""
                    SELECT gateway_key_active FROM members
                    WHERE id=? AND active=TRUE FOR UPDATE
                    """, memberId);
            if (owner.isEmpty()) return Optional.empty();
            var member = owner.getFirst();
            int extras = jdbc.queryForObject("SELECT COUNT(*) FROM member_gateway_keys WHERE member_id=? AND revoked_at IS NULL", Integer.class, memberId);
            if (extras + (Boolean.TRUE.equals(member.get("gateway_key_active")) ? 1 : 0) >= 5) return Optional.empty();
            jdbc.update("INSERT INTO member_gateway_keys(id,member_id,label,key_hash,key_prefix) VALUES(?,?,?,?,?)",
                    id,memberId,label,hash,prefix);
            return gatewayKeys(memberId).stream().filter(k -> k.id().equals(id)).findFirst();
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
    public boolean updateGatewayKey(String memberId, String keyId, String label) {
        return locked(memberId, true, () -> memberId.equals(keyId)
                ? jdbc.update("UPDATE members SET gateway_key_label=? WHERE id=? AND gateway_key_active=TRUE",
                    label, memberId) == 1
                : jdbc.update("UPDATE member_gateway_keys SET label=? WHERE member_id=? AND id=? AND revoked_at IS NULL",
                    label, memberId, keyId) == 1);
    }
    private boolean locked(String id, boolean requireActive, Supplier<Boolean> action) {
        // Lock the owner before reading its key count or changing a key. This serializes
        // create/revoke across all gateway instances, including legacy/member revocation.
        return Boolean.TRUE.equals(tx.execute(status -> jdbc.query("SELECT active FROM members WHERE id=? FOR UPDATE",
                (rs, row) -> rs.getBoolean(1), id).stream().findFirst().filter(active -> !requireActive || active)
                .map(active -> action.get()).orElse(false)));
    }
}
