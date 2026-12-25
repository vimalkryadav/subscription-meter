package dev.subscriptionmeter.security;

import dev.subscriptionmeter.domain.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.time.Instant;
import java.util.*;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
public class MemberService {
    private final MemberRepository members;
    private final MemberKeyVault vault;
    private final SecureRandom random = new SecureRandom();
    public MemberService(MemberRepository members, MemberKeyVault vault) { this.members = members; this.vault = vault; }
    public record IssuedKey(Member member, String key) {
        @Override public String toString() { return "IssuedKey[member=" + member.id() + "]"; }
    }
    public record IssuedGatewayKey(GatewayKey gatewayKey, String key) {
        @Override public String toString() { return "IssuedGatewayKey[id=" + gatewayKey.id() + "]"; }
    }
    public IssuedKey create(String name, int rpm, int concurrency) {
        String key = newKey();
        Member m = new Member(UUID.randomUUID().toString(), name, prefix(key), true, rpm, concurrency);
        members.add(m, hash(key), vault.seal(m.id(), key));
        return new IssuedKey(authenticate(key), key);
    }
    public Member authenticate(String key) {
        if (key == null || key.isBlank()) throw invalidKey();
        return members.findActiveByKeyHash(hash(key)).orElseThrow(this::invalidKey);
    }
    private ResponseStatusException invalidKey() {
        return new ResponseStatusException(HttpStatus.UNAUTHORIZED, "Invalid or revoked member key");
    }
    public List<Member> list() { return members.list(); }
    public Member find(String id) {
        return members.findById(id).orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }
    public IssuedKey rotate(String id, int rpm, int concurrency, boolean requireActive) {
        find(id);
        String key = newKey();
        if (!members.replaceKey(id, hash(key), vault.seal(id, key), prefix(key), rpm, concurrency, requireActive))
            throw new ResponseStatusException(HttpStatus.CONFLICT, "Access was revoked");
        return new IssuedKey(authenticate(key), key);
    }
    /** Only the original setup token remains viewable. Additional keys are digest-only. */
    public Optional<String> currentKey(String id) {
        return members.sealedKey(id).flatMap(sealed -> vault.open(id, sealed));
    }
    public void revoke(String id) {
        if (!members.revoke(id)) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
    }
    public void restore(String id) {
        find(id);
        if (!members.restore(id)) throw new ResponseStatusException(HttpStatus.CONFLICT,
                "This member is already active, or the original key was removed and cannot be restored.");
    }
    public List<GatewayKey> gatewayKeys(String memberId) { return members.gatewayKeys(memberId); }
    public List<GatewayKeyUsage> gatewayKeyUsage(String memberId, Instant since) { return members.gatewayKeyUsage(memberId, since); }
    public IssuedGatewayKey createGatewayKey(String memberId, String label, String preferredDeployment) {
        String key = newKey();
        rejectPreference(preferredDeployment);
        var metadata = members.addGatewayKey(memberId, UUID.randomUUID().toString(), label(label), prefix(key), hash(key)).orElseThrow(() -> new ResponseStatusException(
                        HttpStatus.CONFLICT, "At most five active gateway keys are allowed, and member access must be active"));
        return new IssuedGatewayKey(metadata, key);
    }
    public IssuedGatewayKey rotateGatewayKey(String memberId, String keyId) {
        return rotateGatewayKey(memberId,keyId,true);
    }
    public IssuedGatewayKey rotateGatewayKey(String memberId, String keyId, boolean retainSetupToken) {
        var current = gatewayKeys(memberId).stream().filter(k -> k.id().equals(keyId) && k.active()).findFirst()
                .orElseThrow(this::missingGatewayKey);
        String key = newKey();
        if (!members.rotateGatewayKey(memberId, keyId, hash(key), prefix(key), current.legacy() && retainSetupToken ? vault.seal(memberId, key) : null))
            throw missingGatewayKey();
        return new IssuedGatewayKey(new GatewayKey(keyId, current.label(), prefix(key), true, current.legacy(),
                current.rpm(), current.concurrency(), current.profileId(), current.profileName()), key);
    }
    public void revokeGatewayKey(String memberId, String keyId) {
        if (!members.revokeGatewayKey(memberId, keyId, memberId.equals(keyId) ? hash(newKey()) : null)) throw missingGatewayKey();
    }
    public void updateGatewayKey(String memberId, String keyId, String label, String preferredDeployment) {
        rejectPreference(preferredDeployment);
        if (!members.updateGatewayKey(memberId, keyId, label(label))) throw missingGatewayKey();
    }
    private ResponseStatusException missingGatewayKey() {
        return new ResponseStatusException(HttpStatus.NOT_FOUND, "Active gateway key not found");
    }
    private String label(String label) {
        String value = label == null ? "" : label.strip();
        if (value.isEmpty() || value.length() > 100 || value.codePoints().anyMatch(Character::isISOControl))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Gateway key label must contain 1–100 printable characters");
        return value;
    }
    private void rejectPreference(String preferred) {
        if (preferred != null && !preferred.isBlank())
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Routing is managed by profiles");
    }
    private String newKey() {
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        return "sm_" + Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }
    private static String prefix(String key) { return key.substring(0, 10); }
    private static String hash(String value) {
        try { return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8))); }
        catch (NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
    }
}
