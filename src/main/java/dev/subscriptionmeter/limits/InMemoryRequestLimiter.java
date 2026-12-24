package dev.subscriptionmeter.limits;

import dev.subscriptionmeter.domain.Member;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

/** Single-instance prototype. Replace this adapter with a distributed limiter before scaling replicas. */
public class InMemoryRequestLimiter implements RequestLimiter {
    private record Key(String memberId, String gatewayKeyId) {}
    private final Map<Key, Deque<Long>> windows = new HashMap<>();
    private final Map<Key, Integer> active = new HashMap<>();
    public synchronized Permit acquire(Member m) {
        var key = new Key(m.id(), m.gatewayKeyId());
        long now = System.nanoTime();
        Deque<Long> window = windows.computeIfAbsent(key, ignored -> new ArrayDeque<>());
        while (!window.isEmpty() && window.peekFirst() < now - 60_000_000_000L) window.removeFirst();
        if ((m.rpm()!=null && window.size() >= m.rpm()) || (m.concurrency()!=null && active.getOrDefault(key, 0) >= m.concurrency()))
            throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS, "Key request limit reached");
        window.addLast(now); active.merge(key, 1, Integer::sum);
        AtomicBoolean closed = new AtomicBoolean();
        return () -> { if (closed.compareAndSet(false, true)) release(key); };
    }
    private synchronized void release(Key id) { active.computeIfPresent(id, (k, n) -> n - 1); }
}
