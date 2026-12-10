package dev.subscriptionmeter.routing;

/**
 * One routable upstream: a Claude subscription ("anthropic"), a Codex login ("codex"), or the OpenAI
 * API key behind the broker ("broker"). Lower priority numbers are always preferred; within a priority
 * the routing strategy scores deployments. {@code credentialFile} is null for the primary credentials.
 * {@code reservedFor} is a member id: that member is routed to it first. When {@code reservedExclusive},
 * nobody else is ever routed to it; otherwise other members may use it as spare capacity, after the shared
 * subscriptions of the same priority and only while its tightest quota window is below {@code spareBelowPercent}.
 */
public record Deployment(String id, String name, String kind, String account, int priority, int weight, boolean enabled,
                         Integer maxConcurrency, Integer contextWindowTokens, String credentialFile, String reservedFor,
                         boolean reservedExclusive, int spareBelowPercent) {
    public static final int DEFAULT_SPARE_BELOW_PERCENT = 80;

    public Deployment(String id, String name, String kind, String account, int priority, int weight, boolean enabled,
                      Integer maxConcurrency, Integer contextWindowTokens, String credentialFile, String reservedFor) {
        this(id, name, kind, account, priority, weight, enabled, maxConcurrency, contextWindowTokens, credentialFile, reservedFor,
                true, DEFAULT_SPARE_BELOW_PERCENT);
    }
    public Deployment(String id, String name, String kind, String account, int priority, int weight, boolean enabled,
                      Integer maxConcurrency, Integer contextWindowTokens, String credentialFile) {
        this(id, name, kind, account, priority, weight, enabled, maxConcurrency, contextWindowTokens, credentialFile, null);
    }
    public boolean reserved() { return reservedFor != null; }
    /** Reserved for this member, who therefore gets it first. */
    public boolean isReservedFor(String member) { return reservedFor != null && reservedFor.equals(member); }
    /** Reserved for someone else but lent to this member as spare capacity. */
    public boolean spareFor(String member) { return reserved() && !reservedExclusive && !isReservedFor(member); }
    public boolean anthropic() { return kind.equals("anthropic"); }
    public boolean codex() { return kind.equals("codex"); }
    public boolean broker() { return kind.equals("broker"); }
    /** Provider label recorded in the request ledger. */
    public String provider() { return anthropic() ? "anthropic" : "openai"; }
}
