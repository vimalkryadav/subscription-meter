package dev.subscriptionmeter.domain;

import java.time.Instant;
import java.util.List;
import java.util.Optional;

public interface MemberRepository {
    void add(Member member, String keyHash, String keySealed);
    Optional<Member> findActiveByKeyHash(String keyHash);
    List<Member> list();
    boolean revoke(String id);
    Optional<Member> findById(String id);
    boolean replaceKey(String id, String keyHash, String keySealed, String keyPrefix, int rpm, int concurrency, boolean requireActive);
    Optional<String> sealedKey(String id);

    List<GatewayKey> gatewayKeys(String memberId);
    List<GatewayKeyUsage> gatewayKeyUsage(String memberId, Instant since);
    Optional<GatewayKey> addGatewayKey(String memberId, String id, String label, String prefix, String deployment, String hash);
    boolean rotateGatewayKey(String memberId, String keyId, String hash, String prefix, String legacySealed);
    boolean revokeGatewayKey(String memberId, String keyId, String legacyRetiredHash);
    boolean updateGatewayKey(String memberId, String keyId, String label, String preferredDeployment);
    boolean updateGatewayKeyLimits(String memberId, String keyId, int rpm, int concurrency);
    boolean validPreferredDeployment(String memberId, String deployment);
}
