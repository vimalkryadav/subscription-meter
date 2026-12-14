package dev.subscriptionmeter.audit;

import java.time.Instant;
import java.util.List;
import java.util.Map;

public record AuditContext(String id, Instant startedAt, String method, String path, String query,
                           Map<String, List<String>> headers, String peerAddress, String protocol, String gatewayKeyId) {
    public AuditContext(String id, Instant startedAt, String method, String path, String query,
                        Map<String, List<String>> headers, String peerAddress, String protocol) {
        this(id, startedAt, method, path, query, headers, peerAddress, protocol, null);
    }

    public AuditContext withGatewayKey(String keyId) {
        return new AuditContext(id, startedAt, method, path, query, headers, peerAddress, protocol, keyId);
    }
}
