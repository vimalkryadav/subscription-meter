package dev.subscriptionmeter.domain;

import com.fasterxml.jackson.annotation.JsonIgnore;

public record Member(String id, String name, String keyPrefix, boolean active, Integer rpm, Integer concurrency,
                     @JsonIgnore String gatewayKeyId) {
    public Member(String id, String name, String keyPrefix, boolean active, int rpm, int concurrency) {
        this(id, name, keyPrefix, active, rpm, concurrency, id);
    }
}
