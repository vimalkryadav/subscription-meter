package dev.subscriptionmeter.routing;

import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class RoutingPolicyTest {
    static final Instant NOW = Instant.parse("2026-11-25T12:00:00Z");
    static final DeploymentHealth.View IDLE = new DeploymentHealth.View(0, null, 0, Instant.EPOCH, Instant.EPOCH, null);

    static Deployment dep(String id, String kind, int priority, int weight) {
        return new Deployment(id, id, kind, id, priority, weight, true, null, null, null);
    }

    static List<String> ids(List<Deployment> list) { return list.stream().map(Deployment::id).toList(); }

    @Test void priorityAlwaysWinsAndDisabledOrBlockedAreDropped() {
        var deployments = List.of(dep("key", "broker", 1, 1000), dep("claude", "anthropic", 9, 100), dep("codex", "codex", 1, 100),
                new Deployment("off", "off", "codex", "off", 1, 100, false, null, null, null));
        var blocked = new DeploymentHealth.View(0, null, 0, Instant.EPOCH, NOW.plusSeconds(60), "quota");
        var order = RoutingPolicy.order(deployments, new RoutingPolicy.Request(false, 10, null), "balanced",
                d -> new RoutingPolicy.Signals(d.id().equals("codex") ? blocked : IDLE, null, true), NOW);
        assertThat(ids(order)).containsExactly("claude", "key");
    }

    @Test void strategiesOrderWithinAPriority() {
        var claude = dep("claude", "anthropic", 1, 100); var codex = dep("codex", "codex", 1, 100);
        var fastCodex = new DeploymentHealth.View(0, 800.0, 0, Instant.EPOCH, Instant.EPOCH, null);
        var slowClaude = new DeploymentHealth.View(4, 9_000.0, 0, Instant.EPOCH, Instant.EPOCH, null);
        java.util.function.Function<Deployment, RoutingPolicy.Signals> signals =
                d -> new RoutingPolicy.Signals(d == claude ? slowClaude : fastCodex, d == claude ? 20.0 : 30.0, true);
        var request = new RoutingPolicy.Request(false, 10, null);
        assertThat(ids(RoutingPolicy.order(List.of(claude, codex), request, "claude_first", signals, NOW))).containsExactly("claude", "codex");
        assertThat(ids(RoutingPolicy.order(List.of(claude, codex), request, "latency", signals, NOW))).containsExactly("codex", "claude");
        assertThat(ids(RoutingPolicy.order(List.of(claude, codex), request, "least_busy", signals, NOW))).containsExactly("codex", "claude");
        // The session's current deployment beats any score.
        assertThat(ids(RoutingPolicy.order(List.of(claude, codex), new RoutingPolicy.Request(false, 10, "claude"), "latency", signals, NOW)))
                .containsExactly("claude", "codex");
    }

    @Test void weightsErrorsAndExplicitModelsAreRespected() {
        var heavy = dep("heavy", "codex", 1, 300); var light = dep("light", "codex", 1, 100); var claude = dep("claude", "anthropic", 1, 100);
        var flaky = new DeploymentHealth.View(0, null, 0.8, Instant.EPOCH, Instant.EPOCH, "HTTP 503");
        var order = RoutingPolicy.order(List.of(light, heavy, claude), new RoutingPolicy.Request(true, 10, null), "balanced",
                d -> new RoutingPolicy.Signals(IDLE, null, true), NOW);
        assertThat(ids(order)).containsExactly("heavy", "light"); // an explicit OpenAI model never goes to Claude
        var withErrors = RoutingPolicy.order(List.of(light, heavy), new RoutingPolicy.Request(true, 10, null), "balanced",
                d -> new RoutingPolicy.Signals(d == heavy ? flaky : IDLE, null, true), NOW);
        assertThat(ids(withErrors)).containsExactly("light", "heavy");
    }

    @Test void contextWindowAndModelSupportFilter() {
        var small = new Deployment("small", "small", "codex", "small", 1, 100, true, null, 1000, null);
        var big = dep("big", "codex", 1, 100);
        var order = RoutingPolicy.order(List.of(small, big), new RoutingPolicy.Request(true, 5000, null), "balanced",
                d -> new RoutingPolicy.Signals(IDLE, null, true), NOW);
        assertThat(ids(order)).containsExactly("big");
        var none = RoutingPolicy.order(List.of(small, big), new RoutingPolicy.Request(true, 10, null), "balanced",
                d -> new RoutingPolicy.Signals(IDLE, null, false), NOW);
        assertThat(none).isEmpty();
    }

    static Deployment reserved(String id, String member) { return new Deployment(id, id, "anthropic", id, 1, 100, true, null, null, "/run/control-usage-extra/" + id, member); }

    @Test void aReservedAccountIsNeverOfferedToAnyoneElse() {
        var shared = dep("claude", "anthropic", 1, 100); var mine = reserved("mine", "m1"); var key = dep("key", "broker", 2, 100);
        var blocked = new DeploymentHealth.View(0, null, 0, Instant.EPOCH, NOW.plusSeconds(600), "quota");
        java.util.function.Function<Deployment, RoutingPolicy.Signals> claudeOut = d -> new RoutingPolicy.Signals(d == shared ? blocked : IDLE, null, true);
        assertThat(ids(RoutingPolicy.order(List.of(shared, mine, key), new RoutingPolicy.Request(false, 10, null, "m2"), "balanced", claudeOut, NOW))).containsExactly("key");
        assertThat(ids(RoutingPolicy.order(List.of(shared, mine, key), new RoutingPolicy.Request(false, 10, null, null), "balanced", claudeOut, NOW))).containsExactly("key");
        assertThat(ids(RoutingPolicy.order(List.of(shared, mine, key), new RoutingPolicy.Request(false, 10, "mine", "m2"), "balanced", claudeOut, NOW))).containsExactly("key");
    }

    @Test void itsMemberUsesItFirstAndTheSharedAccountsOnlyWhenItCannotServe() {
        var shared = dep("claude", "anthropic", 1, 100); var codex = dep("codex", "codex", 1, 100); var mine = reserved("mine", "m1");
        var key = dep("key", "broker", 2, 100);
        var request = new RoutingPolicy.Request(false, 10, null, "m1");
        // Even when it is busier than the shared accounts, the reserved account comes first.
        java.util.function.Function<Deployment, RoutingPolicy.Signals> mostlyUsed = d -> new RoutingPolicy.Signals(IDLE, d == mine ? 90.0 : 5.0, true);
        assertThat(ids(RoutingPolicy.order(List.of(shared, codex, mine, key), request, "balanced", mostlyUsed, NOW))).containsExactly("mine", "claude", "codex", "key");
        // A session already on a shared account still goes back to the reserved one.
        assertThat(ids(RoutingPolicy.order(List.of(shared, codex, mine), new RoutingPolicy.Request(false, 10, "claude", "m1"), "balanced", mostlyUsed, NOW)))
                .first().isEqualTo("mine");
        // Out of quota: the shared accounts take over, then the API key.
        java.util.function.Function<Deployment, RoutingPolicy.Signals> exhausted = d -> new RoutingPolicy.Signals(IDLE, d == mine ? 100.0 : 5.0, true);
        assertThat(ids(RoutingPolicy.order(List.of(shared, codex, mine, key), request, "balanced", exhausted, NOW))).containsExactly("claude", "codex", "key");
        // At its concurrency cap it waits behind the shared accounts instead of blocking.
        var capped = new Deployment("mine", "mine", "anthropic", "mine", 1, 100, true, 1, null, "/run/control-usage-extra/mine", "m1");
        var busy = new DeploymentHealth.View(1, null, 0, Instant.EPOCH, Instant.EPOCH, null);
        assertThat(ids(RoutingPolicy.order(List.of(shared, capped), request, "balanced", d -> new RoutingPolicy.Signals(d == capped ? busy : IDLE, 0.0, true), NOW)))
                .containsExactly("claude", "mine");
    }

    static Deployment spare(String id, String member, int belowPercent) {
        return new Deployment(id, id, "anthropic", id, 1, 100, true, null, null, "/run/control-usage-extra/" + id, member, false, belowPercent);
    }

    @Test void othersUseASpareAccountAfterTheSharedSubscriptionsAndBeforeTheKey() {
        var shared = dep("claude", "anthropic", 1, 100); var codex = dep("codex", "codex", 1, 100); var lent = spare("lent", "m1", 80);
        var key = dep("key", "broker", 2, 100); var later = dep("later", "anthropic", 3, 100);
        // Even idle and with the best score, it comes after every shared subscription of its priority, but before a lower priority and the key.
        java.util.function.Function<Deployment, RoutingPolicy.Signals> lentIsBest = d -> new RoutingPolicy.Signals(IDLE, d == lent ? 0.0 : 60.0, true);
        var all = List.of(shared, codex, lent, key, later);
        assertThat(ids(RoutingPolicy.order(all, new RoutingPolicy.Request(false, 10, null, "m2"), "balanced", lentIsBest, NOW)))
                .containsExactly("claude", "codex", "lent", "later", "key");
        // Keys without a member are treated like any other member.
        assertThat(ids(RoutingPolicy.order(all, new RoutingPolicy.Request(false, 10, null, null), "balanced", lentIsBest, NOW)))
                .containsExactly("claude", "codex", "lent", "later", "key");
        // A session another member already has on it still prefers the shared accounts.
        assertThat(ids(RoutingPolicy.order(all, new RoutingPolicy.Request(false, 10, "lent", "m2"), "balanced", lentIsBest, NOW)))
                .containsExactly("claude", "codex", "lent", "later", "key");
        // When the shared subscriptions are out, others are served by it instead of the paid key.
        var blocked = new DeploymentHealth.View(0, null, 0, Instant.EPOCH, NOW.plusSeconds(600), "quota");
        assertThat(ids(RoutingPolicy.order(List.of(shared, codex, lent, key), new RoutingPolicy.Request(false, 10, null, "m2"), "balanced",
                d -> new RoutingPolicy.Signals(d == shared || d == codex ? blocked : IDLE, 10.0, true), NOW))).containsExactly("lent", "key");
        // A shared account at its concurrency cap is tried (and deferred) before the spare one.
        var capped = new Deployment("claude", "claude", "anthropic", "claude", 1, 100, true, 1, null, null);
        var busy = new DeploymentHealth.View(1, null, 0, Instant.EPOCH, Instant.EPOCH, null);
        assertThat(ids(RoutingPolicy.order(List.of(capped, lent, key), new RoutingPolicy.Request(false, 10, null, "m2"), "balanced",
                d -> new RoutingPolicy.Signals(d == capped ? busy : IDLE, 10.0, true), NOW))).containsExactly("claude", "lent", "key");
        // Its own member still gets it first, exactly as an exclusive reservation.
        assertThat(ids(RoutingPolicy.order(List.of(shared, codex, lent, key), new RoutingPolicy.Request(false, 10, null, "m1"), "balanced",
                d -> new RoutingPolicy.Signals(IDLE, d == lent ? 90.0 : 5.0, true), NOW))).containsExactly("lent", "claude", "codex", "key");
    }

    @Test void othersStopUsingASpareAccountWhenItsQuotaRunsLow() {
        var shared = dep("claude", "anthropic", 1, 100); var lent = spare("lent", "m1", 80); var key = dep("key", "broker", 2, 100);
        var others = new RoutingPolicy.Request(false, 10, null, "m2"); var owner = new RoutingPolicy.Request(false, 10, null, "m1");
        java.util.function.Function<Double, java.util.function.Function<Deployment, RoutingPolicy.Signals>> lentAt =
                used -> d -> new RoutingPolicy.Signals(IDLE, d == lent ? used : Double.valueOf(5.0), true);
        assertThat(ids(RoutingPolicy.order(List.of(shared, lent, key), others, "balanced", lentAt.apply(79.9), NOW))).containsExactly("claude", "lent", "key");
        assertThat(ids(RoutingPolicy.order(List.of(shared, lent, key), others, "balanced", lentAt.apply(80.0), NOW))).containsExactly("claude", "key");
        // Unknown usage (no observation yet) counts as spare.
        assertThat(ids(RoutingPolicy.order(List.of(shared, lent, key), others, "balanced", lentAt.apply(null), NOW))).containsExactly("claude", "lent", "key");
        // The member it is reserved for keeps the headroom above the threshold.
        assertThat(ids(RoutingPolicy.order(List.of(shared, lent, key), owner, "balanced", lentAt.apply(95.0), NOW))).containsExactly("lent", "claude", "key");
        // The threshold is per account.
        var stingy = spare("stingy", "m1", 50);
        assertThat(ids(RoutingPolicy.order(List.of(shared, stingy, key), others, "balanced",
                d -> new RoutingPolicy.Signals(IDLE, d == stingy ? 50.0 : 5.0, true), NOW))).containsExactly("claude", "key");
        assertThat(RoutingPolicy.lendable(stingy, new RoutingPolicy.Signals(IDLE, 49.0, true))).isTrue();
        // An exclusive reservation is never lent, whatever its usage.
        var exclusive = reserved("mine", "m1");
        assertThat(ids(RoutingPolicy.order(List.of(shared, exclusive, key), others, "balanced", d -> new RoutingPolicy.Signals(IDLE, 0.0, true), NOW)))
                .containsExactly("claude", "key");
    }

    @Test void anotherMembersSpareAccountNeverJumpsAheadOfTheirOwnReservation() {
        var shared = dep("claude", "anthropic", 1, 100); var lent = spare("lent", "m1", 80); var theirs = reserved("theirs", "m2");
        var order = RoutingPolicy.order(List.of(shared, lent, theirs), new RoutingPolicy.Request(false, 10, null, "m2"), "balanced",
                d -> new RoutingPolicy.Signals(IDLE, d == lent ? 0.0 : 50.0, true), NOW);
        assertThat(ids(order)).containsExactly("theirs", "claude", "lent");
    }

    @Test void preferenceOnlyPromotesAnEligibleSubscriptionWithinItsTier() {
        var claude = dep("claude", "anthropic", 1, 100);
        var codex = dep("codex", "codex", 1, 100);
        var late = dep("late", "codex", 2, 100);
        var paid = dep("paid", "broker", 0, 100);
        var exhausted = dep("exhausted", "codex", 1, 100);
        var exclusive = reserved("exclusive", "other");
        var candidates = List.of(claude, codex, late, paid, exhausted, exclusive);
        var request = new RoutingPolicy.Request(false, 10, "claude", "m1", "codex");
        java.util.function.Function<Deployment, RoutingPolicy.Signals> signals =
                d -> new RoutingPolicy.Signals(IDLE, d == exhausted ? 100.0 : 30.0, true);
        assertThat(ids(RoutingPolicy.order(candidates, request, "balanced", signals, NOW)))
                .containsExactly("codex", "claude", "late", "paid");
        for (String strategy : RoutingPolicy.STRATEGIES) {
            if (!strategy.equals("balanced")) {
                assertThat(ids(RoutingPolicy.order(candidates, request, strategy, signals, NOW)))
                        .as("preference must not cross providers in %s", strategy)
                        .containsExactly("claude", "codex", "late", "paid");
            }
        }
        assertThat(ids(RoutingPolicy.order(candidates, new RoutingPolicy.Request(false, 10, null, "m1"),
                "claude_first", signals, NOW))).containsExactly("claude", "codex", "late", "paid");
        for (String forbidden : List.of("late", "paid", "exhausted", "exclusive", "missing")) {
            var hint = new RoutingPolicy.Request(false, 10, "claude", "m1", forbidden);
            assertThat(ids(RoutingPolicy.order(candidates, hint, "balanced", signals, NOW)))
                    .containsExactly("claude", "codex", "late", "paid");
        }
        var explicit = new RoutingPolicy.Request(true, 10, null, "m1", "paid");
        assertThat(ids(RoutingPolicy.order(candidates, explicit, "balanced", signals, NOW)))
                .containsExactly("codex", "late");
    }

    @Test void preferenceRespectsOwnedAndLoanedReservationBoundaries() {
        var shared = dep("shared", "anthropic", 1, 100);
        var theirs = reserved("theirs", "m1");
        var lent = spare("lent", "m2", 80);
        var candidates = List.of(shared, theirs, lent);
        for (String preference : List.of("shared", "lent")) {
            var request = new RoutingPolicy.Request(false, 10, null, "m1", preference);
            assertThat(ids(RoutingPolicy.order(candidates, request, "balanced",
                    d -> new RoutingPolicy.Signals(IDLE, 0.0, true), NOW)))
                    .containsExactly("theirs", "shared", "lent");
        }
        var request = new RoutingPolicy.Request(false, 10, null, "outsider", "lent");
        assertThat(ids(RoutingPolicy.order(candidates, request, "balanced",
                d -> new RoutingPolicy.Signals(IDLE, d == lent ? 80.0 : 0.0, true), NOW)))
                .containsExactly("shared");
    }

    @Test void severalReservedAccountsSpreadNewSessionsByScoreAndKeepSessionsWhereTheyAre() {
        var shared = dep("claude", "anthropic", 1, 100); var a = reserved("res-a", "m1"); var b = spare("res-b", "m1", 80);
        var all = List.of(shared, a, b);
        var fresh = new RoutingPolicy.Request(false, 10, null, "m1");
        // New sessions go to whichever reserved account has more quota left; both get sessions as usage shifts.
        java.util.function.Function<Deployment, RoutingPolicy.Signals> aBusier = d -> new RoutingPolicy.Signals(IDLE, d == a ? 60.0 : d == b ? 20.0 : 0.0, true);
        java.util.function.Function<Deployment, RoutingPolicy.Signals> bBusier = d -> new RoutingPolicy.Signals(IDLE, d == a ? 30.0 : d == b ? 70.0 : 0.0, true);
        assertThat(ids(RoutingPolicy.order(all, fresh, "balanced", aBusier, NOW))).containsExactly("res-b", "res-a", "claude");
        assertThat(ids(RoutingPolicy.order(all, fresh, "balanced", bBusier, NOW))).containsExactly("res-a", "res-b", "claude");
        // Load and latency count too.
        var loaded = new DeploymentHealth.View(6, 12_000.0, 0, Instant.EPOCH, Instant.EPOCH, null);
        assertThat(ids(RoutingPolicy.order(all, fresh, "balanced", d -> new RoutingPolicy.Signals(d == b ? loaded : IDLE, 10.0, true), NOW)))
                .containsExactly("res-a", "res-b", "claude");
        // A session stays on its reserved account even when the other one now scores better.
        assertThat(ids(RoutingPolicy.order(all, new RoutingPolicy.Request(false, 10, "res-a", "m1"), "balanced", aBusier, NOW)).getFirst()).isEqualTo("res-a");
        assertThat(ids(RoutingPolicy.order(all, new RoutingPolicy.Request(false, 10, "res-b", "m1"), "balanced", bBusier, NOW)).getFirst()).isEqualTo("res-b");
        // ...and moves only when its account cannot serve.
        java.util.function.Function<Deployment, RoutingPolicy.Signals> aExhausted = d -> new RoutingPolicy.Signals(IDLE, d == a ? 100.0 : 50.0, true);
        assertThat(ids(RoutingPolicy.order(all, new RoutingPolicy.Request(false, 10, "res-a", "m1"), "balanced", aExhausted, NOW))).containsExactly("res-b", "claude");
    }
}
