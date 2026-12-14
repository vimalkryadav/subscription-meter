package dev.subscriptionmeter.domain;

public record GatewayKeyUsage(String gatewayKeyId, long requests, long inputTokens, long outputTokens) {}
