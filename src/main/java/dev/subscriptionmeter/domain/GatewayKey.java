package dev.subscriptionmeter.domain;

public record GatewayKey(String id, String label, String keyPrefix, String preferredDeployment,
                         boolean active, boolean legacy) {}
