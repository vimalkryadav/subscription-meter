package dev.subscriptionmeter.domain;

import com.fasterxml.jackson.annotation.JsonIgnore;

public record Member(String id, String name, String keyPrefix, boolean active, int rpm, int concurrency,
                     @JsonIgnore String gatewayKeyId, @JsonIgnore String preferredDeployment, @JsonIgnore boolean unlimited) {
    public Member(String id, String name, String keyPrefix, boolean active, int rpm, int concurrency,
                  String gatewayKeyId, String preferredDeployment) {
        this(id, name, keyPrefix, active, rpm, concurrency, gatewayKeyId, preferredDeployment, false);
    }
    public Member(String id, String name, String keyPrefix, boolean active, int rpm, int concurrency) {
        this(id, name, keyPrefix, active, rpm, concurrency, id, null);
    }
}
