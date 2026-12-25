package dev.subscriptionmeter.persistence;

import java.time.ZoneOffset;

public final class ChartBucket {
    private ChartBucket() {}

    /** Start in epoch seconds. Only daily intervals follow India midnight. */
    public static String startSql(int stepSeconds) {
        int offset = stepSeconds == 86400 ? ZoneOffset.ofHoursMinutes(5, 30).getTotalSeconds() : 0;
        return "CAST(FLOOR((EXTRACT(EPOCH FROM r.started_at) + " + offset + ") / " + stepSeconds
                + ") AS BIGINT) * " + stepSeconds + " - " + offset;
    }
}
