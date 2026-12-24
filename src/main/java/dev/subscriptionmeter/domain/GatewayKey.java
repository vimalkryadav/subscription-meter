package dev.subscriptionmeter.domain;

public record GatewayKey(String id, String label, String keyPrefix,
                         boolean active, boolean legacy, Integer rpm, Integer concurrency, String profileId, String profileName) {}
