package dev.subscriptionmeter.domain;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/** Read-side request investigation, independent of capture delivery. */
public interface RequestQuery {
    record Filter(Instant from, Instant to, String memberId, String model, String requestId,
                  String upstreamRequestId, String state, Integer status, String captureState,
                  Long minDurationMs, Long maxDurationMs, Boolean usageSeen, String provider,
                  String upstreamAccount, String clientFamily, String keyPrefix, String category, String modelFamily, String source) {}
    record Position(Instant startedAt, String id) {}
    record Page(List<Map<String,Object>> items, String nextCursor, Instant asOf,
                Instant from, Instant to, Instant generatedAt) {}
    enum CaptureSection { INPUT, OUTPUT, HEADERS }
    record CaptureContent(Instant startedAt, CaptureSection section, String body,
                          String requestHeaders, String responseHeaders) {}
    /** Totals for one interval, outcome and model. {@code timed} counts the requests that have a duration. */
    record Cell(long bucket, String state, String model, long requests, long tokens, long durationMs, long timed) {}
    /** Counts every request the filter selects, except that its state and model are left to the caller. */
    List<Cell> activity(Filter filter, int stepSeconds);
    List<Map<String,Object>> search(Filter filter, Position before, int limit);
    Optional<Map<String,Object>> summary(String id);
    Optional<CaptureContent> content(String id, Instant startedAt, CaptureSection section);
    Optional<Map<String,Object>> detail(String id);
    List<Map<String,Object>> events(String id, Instant startedAt, int after, int through, int limit);
}
