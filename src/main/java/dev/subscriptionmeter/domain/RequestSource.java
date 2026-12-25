package dev.subscriptionmeter.domain;

/** SQL predicates for requests, with the table alias supplied by the caller. */
public final class RequestSource {
    private RequestSource() {}
    public static final String DIRECT_PREFIX = "/api/v1/";
    public static final String DIRECT = "path LIKE '" + DIRECT_PREFIX + "%'";
    public static final String GATEWAY = "path NOT LIKE '" + DIRECT_PREFIX + "%'";
}
