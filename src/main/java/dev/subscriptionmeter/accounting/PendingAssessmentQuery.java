package dev.subscriptionmeter.accounting;

import static dev.subscriptionmeter.domain.RequestSource.GATEWAY;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.util.*;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;

/**
 * Finds requests whose assessment is missing or out of date, in work proportional to recent traffic rather than to
 * all history. Each call checks two bounded sets of requests:
 * <ul>
 * <li>every request started within the recent window, so new and just-finished requests are assessed on the next run;</li>
 * <li>the next slice of a sweep that walks all history in (started_at, id) order and wraps around, so an old request
 *     whose usage or capture changes later (or a classifier version change) is still re-assessed within one sweep.</li>
 * </ul>
 * Whether a request needs work is decided by comparing its current columns with the assessment's recorded sources, the
 * same test as before; nothing is marked, so a concurrent write can never be lost: it is seen by the window or by the
 * next pass of the sweep. Keep database-specific latest-row lookup separate from accounting/classification rules.
 */
public final class PendingAssessmentQuery {
    /** Requests started this recently are checked on every run. */
    public static final Duration RECENT=Duration.ofMinutes(10);
    /** Requests of history checked per run by the sweep. */
    public static final int SWEEP_SPAN=2000;
    static final int LIMIT=25;

    private final JdbcTemplate jdbc;
    private final String latest;
    private final Clock clock;
    private final Duration recent;
    private final int span;
    /** Last (started_at, id) the sweep has covered; null means start from the oldest request. */
    private Timestamp cursorTime;
    private String cursorId;

    public PendingAssessmentQuery(JdbcTemplate jdbc) { this(jdbc,Clock.systemUTC(),RECENT,SWEEP_SPAN); }

    public PendingAssessmentQuery(JdbcTemplate jdbc,Clock clock,Duration recent,int span) {
        if(span<1||recent.isNegative())throw new IllegalArgumentException("Invalid accounting sweep bounds");
        this.jdbc=jdbc;this.clock=clock;this.recent=recent;this.span=span;
        String database=jdbc.execute((ConnectionCallback<String>) c->c.getMetaData().getDatabaseProductName());
        latest=switch(database){
            case "PostgreSQL" -> """
                LEFT JOIN LATERAL (SELECT request_id,started_at,capture_state,event_count
                    FROM request_details latest WHERE latest.request_id=r.id
                    ORDER BY started_at DESC LIMIT 1) d ON TRUE
                """;
            // H2 is the in-memory test/development backend and has no lateral join support.
            case "H2" -> """
                LEFT JOIN request_details d ON d.request_id=r.id AND d.started_at=(
                    SELECT MAX(latest.started_at) FROM request_details latest WHERE latest.request_id=r.id)
                """;
            default -> throw new IllegalArgumentException("Unsupported accounting database");
        };
    }

    private record Candidate(String id,Timestamp startedAt) {}

    /** Requests within the given bounds that need (re)assessment, oldest first. */
    private List<Candidate> pending(String bounds,List<Object> args) {
        String sql="SELECT r.id,r.started_at FROM requests r LEFT JOIN request_assessments a ON a.request_id=r.id\n"+latest+"""
            WHERE r.%s AND r.state<>'pending' AND %s AND (a.request_id IS NULL OR a.source_usage IS DISTINCT FROM r.usage_components
                OR a.source_complete IS DISTINCT FROM r.usage_complete OR (d.request_id IS NOT NULL AND (a.classifier_version IS DISTINCT FROM ? OR a.source_capture_state IS DISTINCT FROM d.capture_state
                OR a.source_event_count IS DISTINCT FROM d.event_count OR a.source_detail_started_at IS DISTINCT FROM d.started_at)))
            ORDER BY r.started_at,r.id LIMIT %d
            """.formatted(GATEWAY,bounds,LIMIT);
        var all=new ArrayList<>(args);all.add(WorkClassifier.VERSION);
        return jdbc.query(sql,(rs,n)->new Candidate(rs.getString(1),rs.getTimestamp(2)),all.toArray());
    }

    public synchronized List<String> nextIds() {
        var ids=new LinkedHashSet<String>();
        for(var c:pending("r.started_at>=?",List.of(Timestamp.from(clock.instant().minus(recent)))))ids.add(c.id());
        for(var c:sweep())ids.add(c.id());
        return List.copyOf(ids);
    }

    /** One slice of the history sweep: at most `span` requests after the cursor. */
    private List<Candidate> sweep() {
        String after="TRUE";var afterArgs=new ArrayList<Object>();
        if(cursorTime!=null){after="r.started_at>=? AND (r.started_at>? OR r.id>?)";afterArgs.addAll(List.of(cursorTime,cursorTime,cursorId));}
        // The last request of this slice, or none when fewer than `span` remain before the end of history.
        var ends=jdbc.query("SELECT r.started_at,r.id FROM requests r WHERE r."+GATEWAY+" AND "+after+" ORDER BY r.started_at,r.id LIMIT 1 OFFSET "+(span-1),
                (rs,n)->new Candidate(rs.getString(2),rs.getTimestamp(1)),afterArgs.toArray());
        String bounds=after;var args=new ArrayList<>(afterArgs);
        Candidate end=ends.isEmpty()?null:ends.getFirst();
        if(end!=null){bounds+=" AND r.started_at<=? AND (r.started_at<? OR r.id<=?)";args.addAll(List.of(end.startedAt(),end.startedAt(),end.id()));}
        var found=pending(bounds,args);
        if(found.size()==LIMIT){var last=found.getLast();cursorTime=last.startedAt();cursorId=last.id();}  // more may remain in this slice
        else if(end!=null){cursorTime=end.startedAt();cursorId=end.id();}                                // slice done: move on
        else{cursorTime=null;cursorId=null;}                                                              // history done: wrap around
        return found;
    }
}
