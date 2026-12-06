package dev.subscriptionmeter.routing;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.time.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class DeploymentHealthTest {
    static final Instant NOW = Instant.parse("2026-11-25T12:00:00Z");

    /** A clock the test can move. */
    static final class MovableClock extends Clock {
        Instant now = NOW;
        public ZoneId getZone() { return ZoneOffset.UTC; }
        public Clock withZone(ZoneId zone) { return this; }
        public Instant instant() { return now; }
    }

    @Test void failuresWithinAMinuteStartACooldownAndSuccessResetsTheCount() throws Exception {
        var registry = new SimpleMeterRegistry();
        var health = new DeploymentHealth(registry, new MovableClock());
        assertThat(health.transientFailure("d", "HTTP 503", 3, 60, NOW)).isFalse();
        health.success("d", 900);
        assertThat(health.transientFailure("d", "HTTP 503", 3, 60, NOW)).isFalse();
        assertThat(health.transientFailure("d", "HTTP 503", 3, 60, NOW.plusSeconds(1))).isFalse();
        // A failure older than a minute no longer counts towards the cooldown.
        assertThat(health.transientFailure("d", "HTTP 503", 3, 60, NOW.plusSeconds(90))).isFalse();
        assertThat(health.transientFailure("d", "HTTP 503", 3, 60, NOW.plusSeconds(91))).isFalse();
        assertThat(health.transientFailure("d", "HTTP 503", 3, 60, NOW.plusSeconds(92))).isTrue();
        var view = health.view("d");
        assertThat(view.usable(NOW.plusSeconds(100))).isFalse();
        assertThat(view.usable(NOW.plusSeconds(153))).isTrue();
        assertThat(view.lastError()).isEqualTo("HTTP 503");
        assertThat(view.errorRate()).isGreaterThan(0.3);
        assertThat(registry.get("meter.routing.attempts").tag("deployment", "d").tag("outcome", "cooldown").counter().count()).isEqualTo(1);
    }

    @Test void tracksInFlightLatencyAndQuotaBlocks() throws Exception {
        var health = new DeploymentHealth(new SimpleMeterRegistry(), new MovableClock());
        var a = health.acquire("d"); var b = health.acquire("d");
        assertThat(health.view("d").inFlight()).isEqualTo(2);
        a.close(); a.close(); // closing twice releases once
        assertThat(health.view("d").inFlight()).isEqualTo(1);
        b.close();
        health.success("d", 1000); health.success("d", 2000);
        assertThat(health.view("d").ttfbMs()).isEqualTo(1200.0);
        health.quotaExhausted("d", NOW.plusSeconds(3600), "quota: seven_day");
        assertThat(health.view("d").usable(NOW)).isFalse();
        assertThat(health.view("d").usable(NOW.plusSeconds(3601))).isTrue();
    }

    @Test void latencyAndErrorsAreForgottenAfterAQuietPeriod() {
        var clock = new MovableClock();
        var health = new DeploymentHealth(new SimpleMeterRegistry(), clock);
        health.success("d", 27_000);
        health.transientFailure("d", "HTTP 529", 3, 60, clock.now);
        assertThat(health.view("d").ttfbMs()).isEqualTo(27_000.0);
        assertThat(health.view("d").errorRate()).isGreaterThan(0);

        clock.now = NOW.plus(DeploymentHealth.STALE).minusSeconds(1);
        assertThat(health.view("d").ttfbMs()).isEqualTo(27_000.0);

        // Nothing measured for longer than STALE: scored as unknown, not as slow.
        clock.now = NOW.plus(DeploymentHealth.STALE).plusSeconds(1);
        assertThat(health.view("d").ttfbMs()).isNull();
        assertThat(health.view("d").errorRate()).isZero();
        assertThat(health.view("d").lastError()).isEqualTo("HTTP 529");

        // The next result starts a fresh average instead of blending with the old figure.
        health.success("d", 2_000);
        assertThat(health.view("d").ttfbMs()).isEqualTo(2_000.0);
    }

    @Test void aStarvedDeploymentWinsTrafficBackOnceItsFiguresExpire() {
        var clock = new MovableClock();
        var health = new DeploymentHealth(new SimpleMeterRegistry(), clock);
        health.success("claude", 27_000);
        health.success("codex", 1_200);
        var claude = new Deployment("claude", "Claude", "anthropic", "primary", 1, 100, true, null, null, null);
        var codex = new Deployment("codex", "Codex", "codex", "codex", 1, 100, true, null, null, null);
        java.util.function.Function<Deployment, RoutingPolicy.Signals> signals = d ->
                new RoutingPolicy.Signals(health.view(d.id()), d == claude ? 0.0 : 19.0, true);
        var request = new RoutingPolicy.Request(false, 1000, null);
        assertThat(RoutingPolicy.order(java.util.List.of(claude, codex), request, "balanced", signals, clock.now).getFirst()).isEqualTo(codex);

        // Codex keeps serving (fresh figures); Claude gets nothing for an hour.
        clock.now = NOW.plus(Duration.ofHours(1));
        health.success("codex", 1_200);
        assertThat(RoutingPolicy.order(java.util.List.of(claude, codex), request, "balanced", signals, clock.now).getFirst()).isEqualTo(claude);
    }
}
