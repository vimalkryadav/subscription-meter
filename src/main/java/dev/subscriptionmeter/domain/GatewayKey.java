package dev.subscriptionmeter.domain;

public record GatewayKey(String id, String label, String keyPrefix, String preferredDeployment,
                         boolean active, boolean legacy, int rpm, int concurrency, boolean unlimited) {}
