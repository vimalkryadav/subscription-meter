package dev.subscriptionmeter.domain;

import com.fasterxml.jackson.annotation.JsonIgnore;

public record Member(String id, String name, String keyPrefix, boolean active, int rpm, int concurrency,
                     @JsonIgnore String gatewayKeyId, @JsonIgnore String preferredDeployment) {
    public Member(String id, String name, String keyPrefix, boolean active, int rpm, int concurrency) {
        this(id, name, keyPrefix, active, rpm, concurrency, id, null);
    }
}
