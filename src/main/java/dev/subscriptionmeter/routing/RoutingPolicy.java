package dev.subscriptionmeter.routing;

import java.time.Instant;
import java.util.*;
import java.util.function.Function;

/**
 * Profiled requests are restricted to the key's subscriptions and optional broker.
 * The legacy order function applies only when there is no profile resolver.
 */
public final class RoutingPolicy {
    public static final Set<String> STRATEGIES = Set.of("balanced", "claude_first", "latency", "least_busy");

    /** What the policy needs to know about one deployment right now. */
    public record Signals(DeploymentHealth.View health, Double usedPercent, boolean servesModel) {}

    /** What the policy needs to know about the request. */
    public record Request(boolean explicitOpenAI, long estimatedTokens, String assignedDeployment, String member, String preferredDeployment) {
        public Request(boolean explicitOpenAI, long estimatedTokens, String assignedDeployment) { this(explicitOpenAI, estimatedTokens, assignedDeployment, null); }
        public Request(boolean explicitOpenAI, long estimatedTokens, String assignedDeployment, String member) {
            this(explicitOpenAI, estimatedTokens, assignedDeployment, member, null);
        }
    }

    private RoutingPolicy() {}

    /** Higher is better. Every factor is in (0, 1]; weight scales the result. */
    static double score(Deployment d, Signals s, String strategy) {
        double headroom = Math.max(0.01, 1 - (s.usedPercent() == null ? 0 : s.usedPercent()) / 100.0);
        double errors = 1 - Math.min(0.9, s.health().errorRate());
        int inFlight = s.health().inFlight();
        double load = d.maxConcurrency() != null ? Math.max(0.01, 1 - (double) inFlight / d.maxConcurrency()) : 1 / (1 + 0.05 * inFlight);
        double latency = s.health().ttfbMs() == null ? 1 : 1 / (1 + s.health().ttfbMs() / 30_000.0);
        double base = d.weight() / 100.0 * errors;
        return switch (strategy) {
            case "latency" -> base * (s.health().ttfbMs() == null ? 0.5 : 1 / (1 + s.health().ttfbMs() / 2_000.0)) * Math.sqrt(headroom);
            case "least_busy" -> base * (1.0 / (1 + inFlight)) * Math.sqrt(headroom);
            default -> base * headroom * load * latency; // balanced (also the tiebreak for claude_first)
        };
    }

    public static List<Deployment> profileOrder(List<Deployment> deployments, Request request, KeyProfiles.Policy policy,
                                                Function<Deployment, Signals> signals, Instant now) {
        var scores = new HashMap<String, Double>();
        var candidates = new ArrayList<Deployment>();
        for (var d : deployments) {
            if (!d.enabled() || (request.explicitOpenAI() && !d.codex())) continue;
            if (d.broker()) {
                if (!policy.paid() || !"openai-api-key".equals(d.id())) continue;
            } else if (!(d.anthropic() || d.codex()) || !policy.accounts().contains(d.id())) continue;
            var s = signals.apply(d);
            if (!s.health().usable(now) || !s.servesModel() || (s.usedPercent()!=null && s.usedPercent()>=100)
                    || (d.contextWindowTokens()!=null && request.estimatedTokens()>d.contextWindowTokens())
                    || (d.maxConcurrency()!=null && s.health().inFlight()>=d.maxConcurrency())) continue;
            candidates.add(d);
            scores.put(d.id(), score(d, s, "balanced"));
        }
        // A stable sort preserves this shuffle only for equal balanced scores.
        if (policy.rotate()) Collections.shuffle(candidates);
        candidates.sort(Comparator.comparing(Deployment::broker)
                .thenComparing(d -> !d.id().equals(request.assignedDeployment()))
                .thenComparingDouble(d -> policy.rotate() ? -scores.get(d.id()) : policy.accounts().indexOf(d.id())));
        return candidates;
    }

    public static List<Deployment> order(List<Deployment> deployments, Request request, String strategy,
                                         Function<Deployment, Signals> signals, Instant now) {
        var candidates = new ArrayList<Deployment>();
        var saturated = new HashSet<String>();
        var known = new HashMap<String, Signals>();
        for (var d : deployments) {
            if (!d.enabled()) continue;
            // An exclusive reserved account is invisible to everyone but its member.
            if (d.reserved() && d.reservedExclusive() && !d.isReservedFor(request.member())) continue;
            // Explicit model selection is subscription-only; it must not bypass the paid-fallback gate.
            if (request.explicitOpenAI() && !d.codex()) continue;
            var s = signals.apply(d);
            known.put(d.id(), s);
            // A spare account is lent out only while its member keeps headroom.
            if (d.spareFor(request.member()) && !lendable(d, s)) continue;
            if (!s.health().usable(now) || !s.servesModel() || (!d.broker() && s.usedPercent() != null && s.usedPercent() >= 100)) continue;
            if (d.contextWindowTokens() != null && request.estimatedTokens() > d.contextWindowTokens()) continue;
            if (d.maxConcurrency() != null && s.health().inFlight() >= d.maxConcurrency()) saturated.add(d.id());
            candidates.add(d);
        }
        Comparator<Deployment> byPriority = Comparator.comparing(Deployment::broker).thenComparingInt(Deployment::priority);
        // Someone else's spare account: after every shared subscription of its priority (busy ones included), before the API key.
        Comparator<Deployment> spareLast = Comparator.comparing(d -> d.spareFor(request.member()));
        // At its concurrency cap a deployment is busy, not unavailable: last within its priority, never behind a lower priority.
        Comparator<Deployment> notSaturated = Comparator.comparing(d -> saturated.contains(d.id()));
        Comparator<Deployment> assignedFirst = Comparator.comparing(d -> !d.id().equals(request.assignedDeployment()));
        Comparator<Deployment> claudeFirst = Comparator.comparing(d -> !(strategy.equals("claude_first") && d.anthropic()));
        Comparator<Deployment> byScore = Comparator.comparingDouble(d -> -score(d, known.get(d.id()), strategy));
        Comparator<Deployment> tiebreak = Comparator.comparing((Deployment d) -> !d.anthropic()).thenComparing(Deployment::id);
        var comparator = byPriority.thenComparing(spareLast).thenComparing(notSaturated).thenComparing(assignedFirst)
                .thenComparing(claudeFirst).thenComparing(byScore).thenComparing(tiebreak);
        candidates.sort(comparator);
        var order = reservedFirst(candidates, saturated, request.member());
        if (request.preferredDeployment() == null) return order;
        var preferred = order.stream().filter(d -> !d.broker() && !saturated.contains(d.id())
                && d.id().equals(request.preferredDeployment())).findFirst().orElse(null);
        if (preferred == null) return order;
        // Move only within an existing tier. Only Balanced allows a hint to cross a provider boundary.
        boolean balanced = strategy.equals("balanced");
        int from = order.indexOf(preferred), to = from;
        while (to > 0) {
            var preceding = order.get(to - 1);
            if (byPriority.compare(preceding, preferred) != 0 || spareLast.compare(preceding, preferred) != 0
                    || notSaturated.compare(preceding, preferred) != 0
                    || (!balanced && !preceding.kind().equals(preferred.kind()))
                    || preceding.isReservedFor(request.member()) != preferred.isReservedFor(request.member())) break;
            to--;
        }
        if (from != to) order.add(to, order.remove(from));
        return order;
    }

    /**
     * Whether other members may use a spare account right now: only while its tightest quota window is below
     * the account's threshold (unknown usage counts as spare), so the member it is reserved for keeps the rest.
     */
    static boolean lendable(Deployment d, Signals s) {
        return s.usedPercent() == null || s.usedPercent() < d.spareBelowPercent();
    }

    /**
     * A member's reserved accounts are theirs first: they lead their order whenever they can serve (several of
     * them in the order above, so new sessions spread by score and a session stays on its account), and the
     * shared accounts are tried only once they are out of quota, cooling down or busy.
     */
    private static List<Deployment> reservedFirst(List<Deployment> sorted, Set<String> saturated, String member) {
        var first = sorted.stream().filter(d -> d.isReservedFor(member) && !saturated.contains(d.id())).toList();
        var result = new ArrayList<>(first);
        sorted.stream().filter(d -> !first.contains(d)).forEach(result::add);
        return result;
    }
}
