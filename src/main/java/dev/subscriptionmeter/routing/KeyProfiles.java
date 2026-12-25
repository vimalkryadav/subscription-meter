package dev.subscriptionmeter.routing;

import java.math.BigDecimal;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

@Repository
public class KeyProfiles {
    private final JdbcTemplate jdbc;
    public KeyProfiles(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    /** {@code scriptAccount} answers calls that Claude refuses because they do not come from Claude Code; null leaves them refused. */
    public record Policy(String id, List<String> accounts, boolean rotate, boolean paid, BigDecimal budget, String scriptAccount) {
        public Policy(String id, List<String> accounts, boolean rotate, boolean paid, BigDecimal budget) {
            this(id, accounts, rotate, paid, budget, null);
        }
    }
    private static final Policy DENY = new Policy(null, List.of(), false, false, null);

    // Resolve the owner/key pair at both boundaries. A broker caller cannot select a pot by name.
    public static Policy resolve(JdbcTemplate jdbc, String member, String key) {
        if (member == null || key == null) return DENY;
        return jdbc.query("""
                SELECT p.id,p.account_mode,p.paid_fallback_enabled,p.paid_weekly_budget_usd,r.id,p.script_deployment_id
                FROM key_profiles p LEFT JOIN key_profile_deployments d ON d.profile_id=p.id AND d.position>=0
                LEFT JOIN routing_deployments r ON r.id=d.deployment_id AND r.enabled AND r.kind IN ('anthropic','codex')
                WHERE p.archived_at IS NULL AND p.id IN (
                  SELECT gateway_key_profile_id FROM members WHERE id=? AND id=? AND active AND gateway_key_active
                  UNION ALL
                  SELECT k.profile_id FROM member_gateway_keys k JOIN members m ON m.id=k.member_id
                    WHERE m.id=? AND k.id=? AND m.active AND k.revoked_at IS NULL
                ) ORDER BY d.position
                """, rs -> {
            if (!rs.next()) return DENY;
            var ids = new ArrayList<String>();
            var policy = new Policy(rs.getString(1), ids, "rotate".equals(rs.getString(2)), rs.getBoolean(3), rs.getBigDecimal(4), rs.getString(6));
            do {
                if (!policy.id().equals(rs.getString(1))) return DENY;
                if (rs.getString(5) != null) ids.add(rs.getString(5));
            } while (rs.next());
            return policy;
        }, member, key, member, key);
    }

    public Policy forKey(String member, String key) { return resolve(jdbc, member, key); }
}
