# Operational checks and database backups

The admin **Operations** page reads a sanitized report produced every minute on
Coder. The report is unavailable if the collector stops updating; old success is
never presented as current health. Checks cover gateway and audit readiness,
projection lag, recent upstream authentication failures, disk headroom, and backup
and restore age. Sustained failures and recoveries are written to the system
journal. No email, Slack, or other external notification destination is configured.
This monitor runs on the same workspace: a total workspace outage requires an
external observer to detect it.

## Browser streaming test

Use **Test browser streaming** to check event delivery through your current public
URL without making a model request. This complements local health checks and
reports incremental, batched or buffered delivery. See [streaming diagnostics](streaming-diagnostics.md)
for the measured protocol comparison and its limits.

## After a workspace stop

A stop wipes the system disk: packages, services, timers and `/usr/local/bin`. `/home/coder`, which holds
Docker's data, every login and all backups, survives. One command puts the rest back and can be repeated safely:

```bash
bash /home/coder/control-usage-deploy/deploy/recover_workspace.sh
```

It prints the public address. A quick tunnel gets a new one after a stop, so members must update theirs.

## Continuous backup

`control-usage-wal-receive.service` streams every database change to `/home/coder/control-usage-wal` as it
happens. `control-usage-wal-ship.timer` copies finished files to `archive:db-wal/` every two minutes, reads
each one back and compares it. PostgreSQL closes a file at least every two minutes while there is activity, so
losing the whole disk costs about five minutes of data. `control-usage-wal-base.timer` stores a full
physical copy in `archive:db-base/` every week, and `control-usage-wal-verify.timer` then restores
from the off-site copies alone, in a container without a network, and compares row counts with the live database.
Off-site copies are never deleted. `control-usage-wal-clean.timer` removes local files over three days old each
day, but only after their off-site copies are read back and compared again; the newest base copy always stays. If the receiver is down, PostgreSQL holds up to 20 GB
of changes for it; past that, take a new base copy (`continuous_backup.py base`).

## Alerts

The monitor posts a message when a check has failed three times in a row, and again when it recovers. Put a
Slack, Google Chat or Discord incoming-webhook address in `/home/coder/recovery/alert-webhook` (mode 600); without that file
alerts appear only in Operations and the journal. Messages contain fixed wording, never captured data. A stopped
workspace cannot send alerts about itself.

## Backups

`control-usage-backup.timer` runs daily at 01:15 UTC, with up to five minutes of
jitter. `control-usage-restore-check.timer` verifies the newest completed archive
on Sundays at 02:15 UTC. Both timers catch up after downtime and serialize through
a private file lock. The restore drill is limited to 1 GiB RAM and one CPU. The dump may run for
up to 60 minutes and the drill's restore for up to 90 minutes.

Archives stay in `/home/coder/control-usage-backups`, outside the repository and
public assets. The directory is mode 0700 and archives/manifests are mode 0600.
Backups contain sensitive captured content, account password hashes and session
hashes. They must never be committed, served, or attached to an issue. They are
local, unencrypted copies protected by filesystem permissions; on their own they
do not protect against disk loss, workspace loss, or an operator with host access.
Each completed backup is also copied off the server, encrypted, to the owner's
Google Drive; see [Off-site copies](#off-site-copies).

The backup and its row-count inventory share one exported, read-only PostgreSQL
snapshot. A completed custom-format archive receives a SHA-256 checksum and the
exact database image ID. Source tables, credentials, admin roles and active
requests are not changed. The latest four completed archives, the latest
successfully restore-tested archive, and the first completed archive of every
calendar month are retained; monthly archives are never pruned. This can retain captured data
beyond its active-database retention period; do not treat database chunk deletion
as deletion from backups. A failed restore preserves the previous verified copy.

Storage limits fail closed and are validated together in `deploy/backup-budget.json`: 16 GiB per archive, 100 GiB total archive-directory
budget, source database at most 32 GiB, and at least 16 GiB free filesystem space
with additional room based on database size. Crossing a limit produces an alert;
it does not delete unverified or unrelated operator files to make room. The store must fit four retained archives, an older protected verified copy, and a pending archive plus metadata overhead. Review these coupled limits before sustained volume outgrows them. The restore drill remains limited to 1 GiB and one CPU; a larger bound does not prove every possible archive at that bound has been rehearsed.

The archive ceiling was increased after a real dump exceeded 2 GiB, and again in November 2026 when the database passed 20 GiB (archives are about 0.6× the database size). The store budget grows with it: four retained archives, one protected verified archive, and one pending archive require up to 96 GiB plus manifest overhead. These are ceilings, not preallocated space. Each run still checks current free space on both filesystems before dumping or restoring.

The restore drill writes its isolated database to `restore-scratch/` inside the backup directory, on the backup filesystem, so it needs about twice the source database size free there. Docker's filesystem only needs 2 GiB for the drill container. The scratch directory is emptied before and after each drill by a network-less container of the same image, because its files belong to the container's postgres user.

The `growth_runway` check keeps up to a week of hourly samples of the database size and Docker filesystem free space (`deploy/operations/runway-history.json`) and alerts when either the backup database budget or a 10 GiB root-disk floor is projected to be reached within 14 days.

A separate `control-usage-backup-capacity.timer` collects size-only database, archive, store and restore-filesystem observations every minute. It does not dump, restore or prune. Operations shows fixed ceilings, next-archive reservation, source timestamps and remaining space; the monitor warns at 80% usage or insufficient reserve. Archive size is the last completed archive, not a prediction. Reports older than three minutes are unknown. The health monitor itself retains its restricted permissions.

New backups use inventory version 3, covering audit operations/parts, pricing, administrator actions, schema fingerprint, coordination and authentication tables, including persistent login families and access/refresh tokens, in the same snapshot. Version 2 remains available for snapshots taken before the persistent-login migration. Restore selects the inventory version recorded in the manifest; older archives without a version still use the original inventory. A matching snapshot includes incomplete operations as they existed, without claiming unprojected Kafka records are in the dump.

A restore drill validates the checksum, starts the recorded local image with no
network, no published ports and no live volumes, uses Timescale's pre/post-restore
functions, and compares all recorded row counts, sole-admin count, hypertable
count and extension version. It removes only its own temporary container and
anonymous data volume. Raw database stderr is suppressed because it may contain
captured content; operational status contains only fixed fields and timestamps.

```sh
cd /home/coder/control-usage-deploy
CONTROL_USAGE_DOCKER_SUDO=1 python3 scripts/backup_database.py --verify
CONTROL_USAGE_DOCKER_SUDO=1 python3 scripts/backup_database.py --verify-latest
systemctl list-timers 'control-usage-*'
journalctl -u control-usage-backup.service -u control-usage-restore-check.service
```

`--verify` creates a backup then tests it. `--verify-latest` tests the newest
completed backup without changing the source. There is deliberately no command
that restores over production. Disaster recovery requires a reviewed target,
current application/event compatibility, and explicit cutover planning. Database
backups do not include provider credentials, Docker images, the Coder automation
credential, or accepted Kafka records not yet projected to PostgreSQL. Preserve
the broker volume and replay backlog when recovering an audit-consistent state.

Timescale backup procedure: [logical backup and restore](https://github.com/timescale/Tiger-Data-Docs/blob/main/src/content/docs/deploy/self-hosted/backup-and-restore/logical-backup.mdx).

## Off-site copies

`control-usage-offsite-backup.timer` runs `scripts/offsite_backup.py` at 03:15 and
15:15 UTC (up to five minutes of jitter, catching up after downtime). The 03:15 run
picks up the backup that started at 01:15; the 15:15 run retries anything that
failed overnight and otherwise does nothing. It is a separate unit, not a step of
`control-usage-backup.service`, so a slow or failed upload never counts against
the dump's time limit or marks the backup itself as failed.

**What is copied.** Every completed backup in the backup directory (the same
`backup-*.dump` + `backup-*.json` pairs that `backup_database.py` lists as complete)
whose dump still matches the SHA-256 in its manifest, the check a restore drill
makes before it starts. A dump that no longer matches is skipped and reported in
the journal, never copied. Newest backups are sent first.

**Large dumps** are stored as 256 MB pieces named `<backup name>.dump.part000`, `.part001` and so on. Join them
with `cat <backup name>.dump.part* > <backup name>.dump`, then check the result against `sha256` in the manifest.

**Where.** `archive:db-backups/<backup name>/` holds three files:
`<backup name>.dump`, its original `<backup name>.json` manifest (needed by the
restore procedure), and `offsite-manifest.json` (size, sha256, created_at,
source path, and the time of a passed restore drill, if any). The job writes
nothing else and never touches `archive:days/`.

**Encryption.** `archive:` is an rclone crypt remote over
`gdrive:control-usage-archive` (Drive `drive.file` scope). Files are encrypted on
the server before upload (names too, with rclone's default crypt settings); Google
only stores ciphertext. The crypt password and salt are in the `coder` user's rclone
config (`sudo -u coder rclone config file` prints its path) and in the owner's
password manager. Without
them the off-site copies cannot be read, so a lost server is recoverable only with
the password-manager copy.

**Verification and state.** After uploading, the job downloads each file back
through `archive:` (`rclone hashsum sha256 --download`) and compares it with the
local SHA-256. A mismatch or transfer error marks that copy failed, the run exits
non-zero, and the next run sends it again (`--ignore-times`, so a corrupt copy of
the same size is replaced). Progress is kept in the private
`/home/coder/control-usage-backups/offsite-state.json`, so reruns skip copies that
are already verified and an interrupted upload is only re-checked, not resent.
When a later restore drill passes, the two small manifests are refreshed off-site;
the dump is not sent again. Local backups are only read: the job never deletes,
moves or rewrites them. Local retention (above) is unchanged.

**Monitoring.** The sanitized `deploy/operations/offsite-backup.json` report has
timestamps and counts only. The `offsite_backup` check in Operations fails when
the newest verified off-site copy was created more than 36 hours ago, or when the
latest run failed an upload or verification. Before the first run it is unknown.
While it is not healthy, hourly recovery reports `needs_attention` and does not run
its automatic committed-history cleanup, as for the other backup checks.

**Retention.** The off-site job keeps every copy. It never deletes backups from
Drive or changes local retention.

**Restoring from an off-site copy.** On the server (or a replacement with the same
rclone config restored from the password manager), download one backup into an
empty, private directory, then use the existing isolated restore drill on it:

```sh
rclone lsf --dirs-only archive:db-backups/            # pick a backup name
mkdir -m 0700 /home/coder/offsite-restore
rclone copy archive:db-backups/<backup name>/ /home/coder/offsite-restore/ \
  --include '<backup name>.dump' --include '<backup name>.json'
rclone hashsum sha256 /home/coder/offsite-restore/    # compare with offsite-manifest.json
cd /home/coder/control-usage-deploy
CONTROL_USAGE_DOCKER_SUDO=1 CONTROL_USAGE_BACKUP_DIR=/home/coder/offsite-restore \
  python3 scripts/backup_database.py --verify-latest
```

`--verify-latest` checks the checksum and restores the downloaded archive into a
network-less throwaway database and compares the recorded row counts, exactly as
the weekly drill does. Recovering production from that archive then follows the
reviewed disaster-recovery process described above (there is deliberately no
command that restores over production). Do not download into the live backup
directory: the archive would join local retention.

Check a run by hand with:

```sh
cd /home/coder/control-usage-deploy
CONTROL_USAGE_BACKUP_DIR=/home/coder/control-usage-backups python3 scripts/offsite_backup.py
journalctl -u control-usage-offsite-backup.service
cat deploy/operations/offsite-backup.json
```

## Installing on the dedicated workspace

Create `deploy/operations` in the deployment checkout with mode0755 before the
first application release that mounts it. Only sanitized JSON reports belong
there; archives live in their private directory. After the reviewed code is on
main and the release checkout has updated:

```sh
cd /home/coder/control-usage-deploy
mkdir -p deploy/operations
chmod 0755 deploy/operations
sudo install -m 0644 deploy/control-usage-backup.service deploy/control-usage-backup.timer deploy/control-usage-restore-check.service deploy/control-usage-restore-check.timer deploy/control-usage-monitor.service deploy/control-usage-monitor.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now control-usage-backup.timer control-usage-restore-check.timer control-usage-monitor.timer
```

Off-site copies need the `archive:` rclone remote configured for the `coder` user
(check with `sudo -u coder rclone listremotes`). Install and start them, then run
once now so the `offsite_backup` check turns healthy without waiting for 03:15:

```sh
cd /home/coder/control-usage-deploy
sudo install -m 0644 deploy/control-usage-offsite-backup.service deploy/control-usage-offsite-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now control-usage-offsite-backup.timer
sudo systemctl start control-usage-offsite-backup.service   # first run uploads every retained backup
systemctl status control-usage-offsite-backup.service
```

The first reviewed backup plus isolated restore was exercised on Coder twice,
including Docker-filesystem capacity checks and the in-container dump timeout.
Both passed with matching snapshot inventories. Rehearsal containers were removed.
This verifies recovery into an isolated database, not a destructive production
restore or a whole-workspace disaster recovery exercise.

## Hourly bounded recovery

`control-usage-recovery.timer` runs `scripts/hourly_recovery.py` hourly. It collects fresh checks and writes a sanitized `deploy/operations/recovery.json` report, visible in Operations. It can invoke committed-history pressure cleanup once only when the audit guard reports LOG_BUDGET, the worker is healthy with zero lag, and other checks are healthy (gateway readiness may also fail). The maintenance helper rechecks under the deployment lock. It then rechecks health up to six times, five seconds apart.

Unknown data, auth failures, disk pressure, backup failures, unresolved audit writes and unfinished deployments are reported as `needs_attention`. There are no automatic code edits, arbitrary commands, credential changes, database restores or restart loops. Code changes continue through CI and blue/green release verification. Logs go to the system journal and the dashboard; no external notification channel is configured. This same-workspace scheduler cannot detect total workspace loss from outside.

Install `deploy/control-usage-recovery.service` and `.timer` into `/etc/systemd/system/`, reload systemd, then enable the timer. Gateway capacity maintenance runs independently every five seconds; the hourly job is an additional review. The separate committed-history cleanup (`control-usage-audit-maintenance.timer`) runs every 15 minutes and keeps 3 hours of Kafka history; see [audit pipeline](audit-pipeline.md#scheduled-committed-history-maintenance).

Install `deploy/control-usage-backup-capacity.service` and `.timer` alongside the backup units, reload systemd, and enable the capacity timer. Its only public output is the sanitized `deploy/operations/backup-capacity.json` report.

## Off-site archive of old days

The nightly job **copies** captured request details, stream events and referenced body pieces for old UTC days. It never removes or clears any captured data. `requests`, accounting, dashboards and session summaries are unchanged. This is a supplemental capture archive, not a complete database backup or a way to reclaim disk space.

Exports use the encrypted rclone remote `archive:` only, under `archive:days/YYYY/MM/YYYY-MM-DD/<export-id>/`. The server account keeps its crypt configuration in `~/.config/rclone/rclone.conf`; the owner keeps a recovery copy of the keys in their password manager. Losing both makes the archives unreadable. Each immutable export contains gzip-compressed PostgreSQL COPY files and a manifest with counts, SHA-256 checksums and schema/exporter versions. The job downloads the files again, verifies them and compares the source rows before marking the export verified. Already verified days are skipped; this is not a continuous mirror of late corrections. Events are grouped by request start day; events outside the bounded observation window (one day before through two days after) are not copied and remain in PostgreSQL.

Install after migration V023 is deployed. Run as the deployment account with access to the crypt remote:

```sh
cd /home/coder/control-usage-deploy
CONTROL_USAGE_DOCKER_SUDO=1 python3 scripts/archive_old_days.py
sudo install -m 0644 deploy/control-usage-archive.service deploy/control-usage-archive.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now control-usage-archive.timer
sudo systemctl start control-usage-archive.service
journalctl -u control-usage-archive.service
```

The first command is read-only and shows candidate days and estimated sizes. The service runs `--export` at 02:30 UTC with up to 15 minutes of jitter. It handles up to three unverified days per run and skips if deployment holds the lock. The **Off-site archive of old days** Operations check uses `deploy/operations/archive-status.json` and warns if successful runs stop for 48 hours or any uploaded day remains unverified. This check is separate from full database backup verification; it uses a different status file and remote prefix.

To rehearse recovery of a verified day, then optionally insert missing rows into a reviewed compatible target:

```sh
CONTROL_USAGE_DOCKER_SUDO=1 python3 scripts/restore_archived_day.py YYYY-MM-DD
CONTROL_USAGE_DOCKER_SUDO=1 python3 scripts/restore_archived_day.py YYYY-MM-DD --apply
```

The default rolls back; `--apply` is **restore only**. It inserts missing rows and never overwrites existing rows. If the bookkeeping was lost, list exports with `rclone lsf archive:days/YYYY/MM/YYYY-MM-DD/` and select `--export-id`; the manifest can then be checked only for internal consistency, so confirm the chosen export independently before applying. This does not restore request summaries or other database tables.

## Accounting reconciliation query

PostgreSQL now selects at most one latest detail row per request with a lateral ordered lookup. The five-second reconciliation interval, 25-item ordering/limit, late-capture refresh rules, manual categories and historical prices remain unchanged. The in-memory H2 development/test backend retains its compatible correlated lookup behind `PendingAssessmentQuery`; PostgreSQL behavior is exercised by the full accounting suite against an isolated database in CI and release checks.

A bounded production read-only comparison in one repeatable-read snapshot returned identical candidate sets (zero differences): the original lookup took 155.083ms and 100,413 shared-buffer hits; the lateral lookup took 23.630ms and 18,246 hits. This is one query sample, not an API p95 or guaranteed speedup. Tests also compare nonempty candidate sets in a single snapshot and cover late details, multiple versions, expiry, changed usage/event counts, pending exclusion and the 25-item limit. No indexes, retention, backfill or live-data migration are needed to roll this query forward or back.

## Reconciling interrupted requests

When the audit guard refuses records (BACKLOG_LIMIT or LOG_BUDGET), a request can be delivered to the member while its
final writes fail. The gateway log then says `Final audit write failed for request <id>; reconciliation required` or
`Usage write failed for request <id>; pending record needs reconciliation`. The instance lease later marks the row
`state='interrupted'` with `usage_seen=false`, so its tokens are missing from usage and accounting.

`scripts/reconcile_usage.py` rebuilds that usage from the response data captured while the request streamed. It runs
`UsageReconcileMain` from the serving release's image in a one-off container (compose service `usage-reconcile`):

- It reads only the request ids you name: every UUID in `--ids-file` (whole log lines are fine), plus each
  `--request-id`. It never selects rows by state. UUIDs that are not requests are listed as "not found" and ignored.
- For each request it reads the captured response (`request_events`, or the non-streaming `response_body`). It reads
  the request body too, which is reassembled from `capture_blobs` when it was compacted. It then feeds the response to
  the gateway's own usage observer (`AnthropicUsageObserver` / `OpenAIUsageObserver`). Codex-served requests were
  captured after the Responses-to-Anthropic translation, so they are read exactly as the member received them.
- Each request is classified as **complete** (terminal usage event such as `message_stop`, `response.completed`, or a
  full non-streaming body with usage), **partial** (usage seen but the stream never finished), or **unrecoverable**
  (no captured response, or no usage in it). Unrecoverable requests are listed and left untouched.
- The default is a dry run that changes nothing. It prints one line per request (id, provider/account, current
  state, derived state, input/output/cache tokens, reason) and then totals.
- `--apply` uses one transaction per request. Under a row lock it re-checks that the row is still `interrupted` with
  `usage_seen=false`, then writes the same columns as the gateway's normal finish (`JdbcRequestLedger`). Each change is
  recorded in `request_reconciliations`, with the previous column values, the derived usage, and the tool version.
  Rerunning is safe: rows already reconciled, or finished some other way, are reported as `not_interrupted` and left
  unchanged.

Steps (on Coder, from the checkout, after a release that contains the tool is serving):

```sh
# 1. Once: add the request_reconciliations table (migration V022). Review the SQL, then apply.
python3 scripts/migrate.py | less
python3 scripts/migrate.py --apply
# 2. Dry run: nothing is written.
python3 scripts/reconcile_usage.py --ids-file /path/to/gateway-errors.log
# 3. Apply the same ids.
python3 scripts/reconcile_usage.py --ids-file /path/to/gateway-errors.log --apply
```

When more failures appear later, run the same steps with a log file that holds the new ids. Old ids may stay in the
file: requests already reconciled are reported as `not_interrupted` and left unchanged. To use several log files,
concatenate them first (`cat a.log b.log > ids.log`).

`--apply` refuses to start until migration V022 is in place. Accounting picks up reconciled requests without any
further step, because their `usage_components`/`usage_complete` no longer match the recorded assessment. Requests
from the last 10 minutes are re-assessed on the next run. Older ones are re-assessed when the history sweep reaches
them (2,000 requests per five-second run), so allow up to one full sweep of history.

To review: `SELECT * FROM request_reconciliations ORDER BY reconciled_at;`. To reverse one request, write the columns
in its `previous_values` JSON back to `requests`. Accounting re-assesses the request on its own after that.

## Gateway key profiles

V028 assigns existing managed members’ keys to Admin and all other keys to Default. New keys always start on Default. Check the ordered subscription lists in **Profiles** after migration and whenever accounts change. Seeding runs once. Disabled and missing accounts are skipped. Per-key rolling admissions remain shared across instances, including for profiles with unlimited RPM or concurrency.

Coordinate the gateway and separate broker release. Apply V028 first and keep the paid deployment disabled during mixed-version operation. The updated gateway passes the authenticated gateway key ID to the broker. The broker verifies ownership and reserves spend in `broker_calls.profile_id` under the global budget lock. Check **Profiles** for Monday-to-Monday UTC spend including unknown reservations. Existing calls without a profile still count toward the global cap. Summary and direct virtual key budgets are independent of profiles. The optional SIWC plan endpoint has no subscription deployment ID and refuses profiled keys.

## Admin-managed members

In **Settings → Members & keys**, select **Manage under Admin** for each member whose gateway keys you own. The checked login option disables every linked member portal account and expires its sessions. Ownership changes leave key profiles and limits unchanged. Admissions and usage are still recorded. The admin account always retains login access.

Open **My keys** to create, edit, rotate, or revoke keys. Copy a new or rotated key before dismissing it. Each member can have five active keys including the Default key. The table shows seven days of request and token counts, plus the most recent use across all retained requests. Legacy requests with no key ID count toward the Default key.

**Stop managing** removes the member from **My keys**. To restore portal access, use **Accounts & sessions → Enable login**. The member must sign in again. Ownership, login changes, and key mutations are recorded in the admin action log.
