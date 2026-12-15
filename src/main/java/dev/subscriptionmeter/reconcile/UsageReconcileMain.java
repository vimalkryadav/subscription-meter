package dev.subscriptionmeter.reconcile;

import dev.subscriptionmeter.domain.Usage;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Operator tool: rebuild usage for named interrupted requests from their captured responses.
 *
 * <pre>
 * UsageReconcileMain [--apply] (--ids-file PATH|- | --request-id ID)...
 * </pre>
 * Request ids are the UUIDs found anywhere in the ids files (log lines are fine) plus each --request-id. Rows are never
 * selected by state alone. Without --apply nothing is written. Runs like AuditWorkerMain: no web server, no gateway.
 */
public final class UsageReconcileMain {
    static final Pattern UUID = Pattern.compile("(?i)\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b");

    record Options(boolean apply, List<String> ids) {}

    public static void main(String[] args) {
        try {
            Options options = parse(args, System.in);
            var pool = new com.zaxxer.hikari.HikariConfig();
            pool.setJdbcUrl(env("SPRING_DATASOURCE_URL", "DATABASE_URL"));
            pool.setUsername(env("SPRING_DATASOURCE_USERNAME", "DATABASE_USER"));
            pool.setPassword(env("SPRING_DATASOURCE_PASSWORD", "DATABASE_PASSWORD"));
            pool.setMaximumPoolSize(1); pool.setPoolName("usage-reconcile");
            try (var ds = new com.zaxxer.hikari.HikariDataSource(pool)) {
                System.exit(run(options, ds, System.out));
            }
        } catch (IllegalArgumentException | IllegalStateException | IOException e) {
            System.err.println("Usage reconciliation stopped: " + e.getMessage());
            System.exit(2);
        }
    }

    static Options parse(String[] args, InputStream stdin) throws IOException {
        boolean apply = false;
        var ids = new LinkedHashSet<String>();
        for (int i = 0; i < args.length; i++) {
            switch (args[i]) {
                case "--apply" -> apply = true;
                case "--ids-file" -> {
                    if (++i == args.length) throw new IllegalArgumentException("--ids-file needs a path (or - for stdin)");
                    String text = args[i].equals("-") ? new String(stdin.readAllBytes(), StandardCharsets.UTF_8)
                            : Files.readString(Path.of(args[i]));
                    ids.addAll(extract(text));
                }
                case "--request-id" -> {
                    if (++i == args.length) throw new IllegalArgumentException("--request-id needs an id");
                    var found = extract(args[i]);
                    if (found.size() != 1 || !found.getFirst().equalsIgnoreCase(args[i].strip()))
                        throw new IllegalArgumentException("Not a request id: " + args[i]);
                    ids.addAll(found);
                }
                default -> throw new IllegalArgumentException("Unknown argument " + args[i]
                        + "; usage: [--apply] (--ids-file PATH|- | --request-id ID)...");
            }
        }
        if (ids.isEmpty()) throw new IllegalArgumentException("No request ids given; pass --ids-file or --request-id");
        return new Options(apply, List.copyOf(ids));
    }

    static List<String> extract(String text) {
        var out = new LinkedHashSet<String>();
        var matcher = UUID.matcher(text);
        while (matcher.find()) out.add(matcher.group().toLowerCase(Locale.ROOT));
        return List.copyOf(out);
    }

    /** Returns the process exit code: 0 when every request was handled as reported. */
    static int run(Options options, DataSource ds, PrintStream out) {
        var jdbc = new JdbcTemplate(ds);
        var reconciler = new UsageReconciler(jdbc, new TransactionTemplate(new DataSourceTransactionManager(ds)));
        if (options.apply()) reconciler.requireReconciliationTable();
        out.println((options.apply() ? "APPLY" : "DRY RUN (nothing is changed; add --apply to write)") + ": "
                + options.ids().size() + " request id(s), " + UsageReconciler.VERSION);
        var counts = new EnumMap<UsageReconciler.Action, Integer>(UsageReconciler.Action.class);
        var outcomes = new TreeMap<String, Integer>();
        var unrecoverable = new ArrayList<String>();
        var missing = new ArrayList<String>();
        long input = 0, output = 0, cacheWrite = 0, cacheRead = 0;
        int failures = 0;
        for (String id : options.ids()) {
            UsageReconciler.Report report;
            try { report = options.apply() ? reconciler.apply(id) : reconciler.inspect(id); }
            catch (RuntimeException e) {
                failures++;
                out.println(id + "  ERROR " + e.getClass().getSimpleName() + ": " + e.getMessage() + " (rolled back; nothing changed)");
                continue;
            }
            var d = report.derivation();
            counts.merge(report.action(), 1, Integer::sum);
            if (d.found()) outcomes.merge(d.outcome().label(), 1, Integer::sum);
            if (report.action() == UsageReconciler.Action.UNRECOVERABLE) unrecoverable.add(id);
            if (report.action() == UsageReconciler.Action.NOT_FOUND) missing.add(id);
            out.println(line(report));
            if (d.result() != null && (report.action() == UsageReconciler.Action.APPLIED || report.action() == UsageReconciler.Action.WOULD_APPLY)) {
                Usage u = d.result().usage();
                input += u.input(); output += u.output(); cacheWrite += u.cacheCreation(); cacheRead += u.cacheRead();
            }
        }
        out.println("Totals: " + outcomes.entrySet().stream().map(e -> e.getKey() + "=" + e.getValue()).toList()
                + " actions=" + counts.entrySet().stream().map(e -> e.getKey().name().toLowerCase(Locale.ROOT) + "=" + e.getValue()).toList()
                + " errors=" + failures);
        out.println("Tokens " + (options.apply() ? "written" : "that would be written") + ": input=" + input + " output=" + output
                + " cache_write=" + cacheWrite + " cache_read=" + cacheRead);
        if (!unrecoverable.isEmpty()) out.println("Unrecoverable (left untouched): " + String.join(" ", unrecoverable));
        if (!missing.isEmpty()) out.println("Not found (ids that are not requests, ignored): " + String.join(" ", missing));
        if (options.apply() && counts.getOrDefault(UsageReconciler.Action.APPLIED, 0) > 0)
            out.println("Accounting re-assesses changed requests on its own: recent ones within seconds, older ones when the "
                    + "history sweep reaches them (up to one full sweep).");
        return failures == 0 ? 0 : 1;
    }

    static String line(UsageReconciler.Report report) {
        var d = report.derivation();
        String action = report.action().name().toLowerCase(Locale.ROOT);
        if (!d.found()) return d.id() + "  " + action + "  " + d.reason();
        var text = new StringBuilder(d.id()).append("  ").append(d.provider()).append('/').append(d.account())
                .append("  state=").append(d.currentState()).append(d.currentUsageSeen() ? " usage_seen" : "");
        if (d.result() != null) {
            Usage u = d.result().usage();
            text.append(" -> ").append(d.result().state()).append("  [").append(d.outcome().label()).append("]")
                    .append("  input=").append(u.input()).append(" output=").append(u.output())
                    .append(" cache_write=").append(u.cacheCreation()).append(" cache_read=").append(u.cacheRead())
                    .append(" status=").append(d.result().status());
        } else text.append("  [").append(d.outcome().label()).append("]");
        text.append("  ").append(action).append("  ").append(d.reason());
        if (report.action() == UsageReconciler.Action.NOT_INTERRUPTED) text.append("; not interrupted-without-usage, left unchanged");
        return text.toString();
    }

    private static String env(String primary, String fallback) {
        String value = System.getenv(primary);
        if (value == null || value.isBlank()) value = System.getenv(fallback);
        if (value == null || value.isBlank()) throw new IllegalArgumentException("Missing " + primary + " (or " + fallback + ")");
        return value;
    }
}
