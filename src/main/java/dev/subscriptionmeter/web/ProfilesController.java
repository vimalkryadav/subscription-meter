package dev.subscriptionmeter.web;

import dev.subscriptionmeter.administration.AdminActionAudit;
import dev.subscriptionmeter.broker.BrokerStore;
import dev.subscriptionmeter.persistence.JdbcMemberRepository;
import dev.subscriptionmeter.portal.PortalAuthFilter;
import com.fasterxml.jackson.annotation.JsonUnwrapped;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import java.math.BigDecimal;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.*;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/admin/api")
@Transactional
public class ProfilesController {
    private final JdbcTemplate jdbc;
    private final JdbcMemberRepository members;
    private final AdminActionAudit audit;

    public ProfilesController(JdbcTemplate jdbc, JdbcMemberRepository members, AdminActionAudit audit) {
        this.jdbc = jdbc;
        this.members = members;
        this.audit = audit;
    }

    public record Input(@NotBlank @Size(max=100) String name, String description,
                        @Positive Integer rpm, @Positive Integer concurrency,
                        @NotNull List<@NotBlank @Size(max=40) String> allowedDeployments,
                        @NotNull @Pattern(regexp="in_order|rotate") String accountMode,
                        @NotNull Boolean paidFallbackEnabled,
                        @PositiveOrZero @Digits(integer=12, fraction=6) BigDecimal paidWeeklyBudgetUsd,
                        /** Empty turns script calls off; absent keeps the current choice. */
                        @Size(max=40) String scriptDeployment) {}
    public record Key(@NotBlank String memberId, @NotBlank String keyId) {}
    public record Batch(@NotEmpty List<@NotNull @Valid Key> keys) {}
    public record Assignment(@NotBlank String profileId) {}
    public record Profile(String id, String name, String description, Integer rpm, Integer concurrency,
                          List<String> allowedDeployments, String accountMode, boolean paidFallbackEnabled,
                          BigDecimal paidWeeklyBudgetUsd, Instant archivedAt, String createdBy, Instant createdAt,
                          String updatedBy, Instant updatedAt, List<Key> keys, BigDecimal spentUsd, String scriptDeployment) {}

    private String actor(HttpServletRequest request) {
        if (request.getAttribute(PortalAuthFilter.ACCOUNT) instanceof String id) return id;
        throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
    }

    private List<Key> keys(String id) {
        return jdbc.query("""
                SELECT id,id FROM members WHERE gateway_key_profile_id=?
                UNION ALL SELECT member_id,id FROM member_gateway_keys WHERE profile_id=?
                """, (r,n) -> new Key(r.getString(1), r.getString(2)), id, id);
    }

    private List<String> accounts(String id) {
        return jdbc.queryForList("SELECT deployment_id FROM key_profile_deployments WHERE profile_id=? AND position>=0 ORDER BY position",
                String.class, id);
    }

    private Profile read(String id) {
        return jdbc.query("SELECT * FROM key_profiles WHERE id=?", (r,n) -> new Profile(id, r.getString("name"),
                r.getString("description"), r.getObject("rpm", Integer.class), r.getObject("concurrency", Integer.class),
                accounts(id), r.getString("account_mode"), r.getBoolean("paid_fallback_enabled"), r.getBigDecimal("paid_weekly_budget_usd"),
                r.getTimestamp("archived_at")==null ? null : r.getTimestamp("archived_at").toInstant(),
                r.getString("created_by"), r.getTimestamp("created_at").toInstant(), r.getString("updated_by"),
                r.getTimestamp("updated_at").toInstant(), keys(id), BrokerStore.profileSpent(jdbc, Instant.now(), id), r.getString("script_deployment_id")), id)
                .stream().findFirst().orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    // Assignment and archive lock the same destination row, including across gateway instances.
    private void lock(String id) {
        if (jdbc.queryForList("SELECT id FROM key_profiles WHERE id=? AND archived_at IS NULL FOR UPDATE", id).isEmpty())
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
    }

    @GetMapping("/profiles")
    public List<Profile> list(HttpServletRequest request) {
        actor(request);
        return jdbc.queryForList("SELECT id FROM key_profiles ORDER BY name", String.class).stream().map(this::read).toList();
    }

    @GetMapping("/profiles/{id}")
    public Profile get(@PathVariable String id, HttpServletRequest request) {
        actor(request);
        return read(id);
    }

    public record KeyUse(String memberId, String memberName, @JsonUnwrapped JdbcMemberRepository.KeyReport key) {}

    /** Every member's keys with seven-day use, in one call. Never returns key material. */
    @GetMapping("/member-keys")
    public Map<String,List<JdbcMemberRepository.KeyActivity>> memberKeys(HttpServletRequest request) {
        actor(request);
        return members.keyActivity(Instant.now().minus(7, ChronoUnit.DAYS));
    }

    /** Every working key on the profile, across all members, with seven-day usage. Never returns key material. */
    @GetMapping("/profiles/{id}/keys")
    public List<KeyUse> keyUse(@PathVariable String id, HttpServletRequest request) {
        actor(request);
        read(id);
        var since = Instant.now().minus(7, ChronoUnit.DAYS);
        var used = new ArrayList<KeyUse>();
        jdbc.query("""
                SELECT m.id,m.name FROM members m WHERE m.active AND (m.gateway_key_profile_id=? OR EXISTS
                  (SELECT 1 FROM member_gateway_keys k WHERE k.member_id=m.id AND k.profile_id=? AND k.revoked_at IS NULL))
                ORDER BY m.name,m.id
                """, (r,n) -> new String[]{r.getString(1), r.getString(2)}, id, id)
            .forEach(m -> members.keyReport(m[0], since).stream()
                .filter(k -> k.metadata().active() && id.equals(k.metadata().profileId()))
                .forEach(k -> used.add(new KeyUse(m[0], m[1], k))));
        return used;
    }

    @PostMapping("/profiles") @ResponseStatus(HttpStatus.CREATED)
    public Profile create(@Valid @RequestBody Input input, HttpServletRequest request) {
        return save(null, input, null, request);
    }

    @PutMapping("/profiles/{id}")
    public Profile update(@PathVariable String id, @Valid @RequestBody Input input, HttpServletRequest request) {
        return save(id, input, null, request);
    }

    @PostMapping("/profiles/{id}/duplicate") @ResponseStatus(HttpStatus.CREATED)
    public Profile duplicate(@PathVariable String id, HttpServletRequest request) {
        actor(request);
        lock(id);
        var p = read(id);
        String base = p.name().substring(0, Math.min(84, p.name().length())) + " copy";
        String name = base;
        for (int i=2; !jdbc.queryForList("SELECT id FROM key_profiles WHERE name=?", name).isEmpty(); i++)
            name = base + " " + i;
        return save(null, new Input(name, p.description(), p.rpm(), p.concurrency(), p.allowedDeployments(),
                p.accountMode(), p.paidFallbackEnabled(), p.paidWeeklyBudgetUsd(), Objects.requireNonNullElse(p.scriptDeployment(), "")), id, request);
    }

    private Profile save(String id, Input input, String source, HttpServletRequest request) {
        String by = actor(request);
        boolean creating = id == null;
        if (creating) id = UUID.randomUUID().toString();
        else lock(id);
        var allowed = input.allowedDeployments();
        var previous = accounts(source == null ? id : source);
        if (new HashSet<>(allowed).size()!=allowed.size()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        for (String deployment : allowed) {
            var kinds = jdbc.queryForList("SELECT kind FROM routing_deployments WHERE id=?", String.class, deployment);
            if (kinds.isEmpty() ? !previous.contains(deployment) : !Set.of("anthropic","codex").contains(kinds.getFirst()))
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Choose a subscription deployment");
        }
        String description = Objects.requireNonNullElse(input.description(), "");
        String currentScript = creating ? null : read(id).scriptDeployment();
        String script = input.scriptDeployment() == null ? currentScript : input.scriptDeployment().isBlank() ? null : input.scriptDeployment();
        if (script != null && !script.equals(currentScript) && !List.of("codex").equals(
                jdbc.queryForList("SELECT kind FROM routing_deployments WHERE id=?", String.class, script)))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Choose a Codex account for script calls");
        try {
            if (creating) jdbc.update("""
                    INSERT INTO key_profiles(id,name,description,rpm,concurrency,account_mode,paid_fallback_enabled,
                      paid_weekly_budget_usd,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?)
                    """, id, input.name().strip(), description, input.rpm(), input.concurrency(), input.accountMode(),
                    input.paidFallbackEnabled(), input.paidWeeklyBudgetUsd(), by, by);
            else jdbc.update("""
                    UPDATE key_profiles SET name=?,description=?,rpm=?,concurrency=?,account_mode=?,paid_fallback_enabled=?,
                      paid_weekly_budget_usd=?,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=?
                    """, input.name().strip(), description, input.rpm(), input.concurrency(), input.accountMode(),
                    input.paidFallbackEnabled(), input.paidWeeklyBudgetUsd(), by, id);
            jdbc.update("UPDATE key_profiles SET script_deployment_id=? WHERE id=?", script, id);
        } catch (DuplicateKeyException e) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Profile name already exists");
        }
        // Retain removed references with a negative position. Re-adding restores the same row.
        jdbc.update("UPDATE key_profile_deployments SET position=-1 WHERE profile_id=?", id);
        for (int i=0; i<allowed.size(); i++) {
            if (jdbc.update("UPDATE key_profile_deployments SET position=? WHERE profile_id=? AND deployment_id=?", i,id,allowed.get(i))==0)
                jdbc.update("INSERT INTO key_profile_deployments(profile_id,deployment_id,position) VALUES(?,?,?)", id,allowed.get(i),i);
        }
        var details = new LinkedHashMap<String,Object>();
        details.put("name", input.name().strip());
        details.put("rpm", input.rpm());
        details.put("concurrency", input.concurrency());
        details.put("accountMode", input.accountMode());
        details.put("allowedDeployments", allowed);
        details.put("paidFallbackEnabled", input.paidFallbackEnabled());
        details.put("paidWeeklyBudgetUsd", input.paidWeeklyBudgetUsd());
        details.put("scriptDeployment", script);
        if (source != null) details.put("source", source);
        audit.record(request, source!=null ? "profile.duplicate" : creating ? "profile.create" : "profile.update", id, details);
        return read(id);
    }

    @PostMapping("/profiles/{id}/archive") @ResponseStatus(HttpStatus.NO_CONTENT)
    public void archive(@PathVariable String id, HttpServletRequest request) {
        String by = actor(request);
        lock(id);
        if ("default".equals(id) || !keys(id).isEmpty())
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Default and assigned profiles cannot be archived");
        jdbc.update("UPDATE key_profiles SET archived_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP,updated_by=? WHERE id=?", by,id);
        audit.record(request,"profile.archive",id,Map.of());
    }

    @PutMapping("/keys/{memberId}/{keyId}/profile") @ResponseStatus(HttpStatus.NO_CONTENT)
    public void assignOne(@PathVariable String memberId, @PathVariable String keyId,
                          @Valid @RequestBody Assignment body, HttpServletRequest request) {
        assign(body.profileId(), new Batch(List.of(new Key(memberId,keyId))), request);
    }

    @PostMapping("/profiles/{id}/assign") @ResponseStatus(HttpStatus.NO_CONTENT)
    public void assign(@PathVariable String id, @Valid @RequestBody Batch batch, HttpServletRequest request) {
        actor(request);
        lock(id);
        for (var key : batch.keys().stream().distinct().sorted(Comparator.comparing(Key::memberId).thenComparing(Key::keyId)).toList()) {
            int changed = key.memberId().equals(key.keyId())
                    ? jdbc.update("UPDATE members SET gateway_key_profile_id=? WHERE id=?", id,key.memberId())
                    : jdbc.update("UPDATE member_gateway_keys SET profile_id=? WHERE member_id=? AND id=?", id,key.memberId(),key.keyId());
            if (changed!=1) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
            audit.record(request,"member.key.profile.assign",key.memberId(),Map.of("gatewayKeyId",key.keyId(),"profileId",id));
        }
    }
}
