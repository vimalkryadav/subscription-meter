#!/usr/bin/env python3
"""Copy old UTC days to the encrypted archive and verify them. Dry run by default."""
import argparse
import datetime as dt
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import select
import shutil
import subprocess
import sys
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
import backup_database as db  # noqa: E402  (shared docker/sudo helpers)
from offsite_backup import RCLONE_PACING_FLAGS  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
STATE = ROOT / 'deploy/state'
STATUS = Path(os.environ.get('CONTROL_USAGE_ARCHIVE_STATUS', str(ROOT / 'deploy/operations/archive-status.json')))
WORK = Path(os.environ.get('CONTROL_USAGE_ARCHIVE_WORK', '/home/coder/control-usage-archive-work'))
# Always the crypt remote; never the plain gdrive: remote underneath it.
REMOTE = 'archive:days'
EXPORTER = 'archive_old_days/1'
FORMAT = 'control-usage-day-archive/1'
PAYLOAD_COLUMNS = ('request_headers', 'request_body', 'response_headers', 'response_body', 'body_manifest')
TABLES = ('request_details', 'request_events', 'capture_blobs')
EXIT_SKIPPED = 3
MIN_AGE_DAYS = 14
COPY_SECONDS = 3600
RCLONE_SECONDS = 3600
SPARE_BYTES = 1024**3
IDENTIFIER = re.compile(r'[a-z_][a-z0-9_]*')
EXPORT_ID = re.compile(r'\d{8}T\d{6}Z-[0-9a-f]{8}')
SHA = re.compile(r'[0-9a-f]{64}')
SESSION = ("SET TimeZone='UTC'; SET DateStyle='ISO, MDY'; SET IntervalStyle='postgres'; SET extra_float_digits=1; "
           "SET lock_timeout='10s'; SET statement_timeout='60min';\n")


class VerificationFailed(Exception):
    """The off-site copy or the database no longer matches the export; nothing is removed."""


def now():
    return dt.datetime.now(dt.timezone.utc)


# ---------------------------------------------------------------- database access (psql in the timescaledb container)

def safe_error(stderr):
    """Only this program's own fixed RAISE messages are shown; other database errors may quote captured data."""
    found = re.findall(r'ERROR:\s+(archive: [A-Za-z0-9 _:,.=()-]{1,200})', stderr or '')
    return found[0] if found else 'database command failed'


class Database:
    def __init__(self, container):
        self.container = container

    def command(self):
        return db.docker_command(['exec', '-i', self.container, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1',
                                  '-U', 'meter', '-d', 'meter'])

    def run(self, sql, timeout=COPY_SECONDS):
        result = subprocess.run(self.command(), input=SESSION + sql, text=True, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=timeout)
        if result.returncode != 0:
            raise RuntimeError(safe_error(result.stderr))
        return result.stdout

    def rows(self, sql, timeout=COPY_SECONDS):
        return [line.split('|') for line in self.run(sql, timeout).splitlines() if line]

    def scalar(self, sql):
        rows = self.rows(sql)
        if len(rows) != 1 or len(rows[0]) != 1:
            raise RuntimeError('archive: unexpected query result')
        return rows[0][0]

    def copy(self, select_sql, sink=None, timeout=COPY_SECONDS):
        """Streams COPY (select) TO STDOUT. Returns (rows, sha256 of the exact bytes); sink gets every chunk."""
        proc = subprocess.Popen(self.command(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, bufsize=0)
        digest, rows, deadline = hashlib.sha256(), 0, time.monotonic() + timeout
        try:
            proc.stdin.write((SESSION + 'COPY (' + select_sql + ') TO STDOUT;\n').encode())
            proc.stdin.close()
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError('archive: export timed out')
                if not select.select([proc.stdout], [], [], min(remaining, 1))[0]:
                    continue
                chunk = os.read(proc.stdout.fileno(), 1024 * 1024)
                if not chunk:
                    break
                digest.update(chunk)
                rows += chunk.count(b'\n')
                if sink:
                    sink(chunk)
            if proc.wait(timeout=max(1, deadline - time.monotonic())) != 0:
                raise RuntimeError('archive: export query failed')
        finally:
            proc.stdout.close()
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        return rows, digest.hexdigest()


def connect():
    container, _ = db.source()
    return Database(container)


# ---------------------------------------------------------------- what belongs to a day

def bounds(day):
    start = dt.datetime.combine(day, dt.time(), dt.timezone.utc)
    return start.strftime('%Y-%m-%d %H:%M:%S+00'), (start + dt.timedelta(days=1)).strftime('%Y-%m-%d %H:%M:%S+00')


def details_where(day):
    start, end = bounds(day)
    return f"started_at >= '{start}' AND started_at < '{end}'"


def events_where(day):
    # A request's events belong to the request's day. observed_at bounds let Timescale skip other chunks;
    # an event outside them (clock skew beyond a day) is simply left in the database, never lost.
    start, end = bounds(day)
    first = dt.datetime.combine(day, dt.time(), dt.timezone.utc)
    low = (first - dt.timedelta(days=1)).strftime('%Y-%m-%d %H:%M:%S+00')
    high = (first + dt.timedelta(days=3)).strftime('%Y-%m-%d %H:%M:%S+00')
    return (f"request_started_at >= '{start}' AND request_started_at < '{end}' "
            f"AND observed_at >= '{low}' AND observed_at < '{high}'")


def blob_keys(day):
    """(member_id, key) of every body piece a manifest of the day refers to (CaptureBodies.keys in SQL)."""
    return ("SELECT DISTINCT d.member_id, k.key FROM request_details d CROSS JOIN LATERAL ("
            "SELECT d.body_manifest::jsonb->>'whole' WHERE d.body_manifest::jsonb ? 'whole' "
            "UNION ALL SELECT r.value #>> '{}' FROM jsonb_each(COALESCE(d.body_manifest::jsonb->'refs','{}'::jsonb)) r "
            "WHERE jsonb_typeof(r.value)='string' "
            "UNION ALL SELECT e FROM jsonb_each(COALESCE(d.body_manifest::jsonb->'refs','{}'::jsonb)) r, "
            "jsonb_array_elements_text(CASE WHEN jsonb_typeof(r.value)='array' THEN r.value ELSE '[]'::jsonb END) e"
            ") AS k(key) WHERE d.body_manifest IS NOT NULL AND " + qualified(details_where(day), 'd'))


def qualified(where, alias):
    return re.sub(r'\b(started_at)\b', alias + r'.\1', where)


def select_for(table, day, columns):
    cols = ','.join(checked(c) for c in columns)
    if table == 'request_details':
        return f'SELECT {cols} FROM request_details WHERE {details_where(day)} ORDER BY request_id,started_at'
    if table == 'request_events':
        return f'SELECT {cols} FROM request_events WHERE {events_where(day)} ORDER BY request_id,sequence,observed_at'
    if table == 'capture_blobs':
        cols = ','.join('b.' + checked(c) for c in columns)
        return (f'SELECT {cols} FROM capture_blobs b JOIN ({blob_keys(day)}) k '
                'ON b.member_id=k.member_id AND b.blob_key=k.key ORDER BY b.member_id,b.blob_key')
    raise ValueError('unknown table')


def checked(identifier):
    if not IDENTIFIER.fullmatch(identifier):
        raise ValueError('archive: unexpected column name')
    return identifier


def columns(database, table):
    names = [r[0] for r in database.rows(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' "
        f"AND table_name='{checked(table)}' ORDER BY ordinal_position;")]
    if not names:
        raise RuntimeError('archive: table missing')
    return [checked(n) for n in names]


def remote_path(day, export_id):
    if not EXPORT_ID.fullmatch(export_id):
        raise ValueError('archive: invalid export id')
    return f'{REMOTE}/{day:%Y}/{day:%m}/{day.isoformat()}/{export_id}'


# ---------------------------------------------------------------- choosing days

def cutoff(today, older_than_days):
    return today - dt.timedelta(days=older_than_days)


# request_details sizes are as stored (pg_column_size, after TOAST compression). Events use octet_length:
# TimescaleDB 2.31 fails pg_column_size on compressed chunks ("cache lookup failed for type 0").
ELIGIBLE_SQL = """
SELECT day, sum(details), sum(detail_bytes), sum(events), sum(event_bytes) FROM (
  SELECT (started_at AT TIME ZONE 'UTC')::date AS day, count(*) AS details,
    sum(COALESCE(pg_column_size(request_headers),0)+COALESCE(pg_column_size(request_body),0)+COALESCE(pg_column_size(response_headers),0)
        +COALESCE(pg_column_size(response_body),0)+COALESCE(pg_column_size(body_manifest),0))::bigint AS detail_bytes,
    0::bigint AS events, 0::bigint AS event_bytes
  FROM request_details WHERE started_at < '{cut}' GROUP BY 1
  UNION ALL
  SELECT (request_started_at AT TIME ZONE 'UTC')::date, 0, 0, count(*), sum(octet_length(event_data)+48)::bigint
  FROM request_events WHERE request_started_at < '{cut}' AND observed_at < '{cut_events}'
    AND observed_at >= date_trunc('day', request_started_at, 'UTC') - interval '1 day'
    AND observed_at < date_trunc('day', request_started_at, 'UTC') + interval '3 days'
  GROUP BY 1) x GROUP BY day ORDER BY day;
"""


def eligible(database, cut):
    """[(day, details, detail_bytes, events, event_bytes)] for days before `cut` that still hold payload."""
    edge = dt.datetime.combine(cut, dt.time(), dt.timezone.utc)
    sql = ELIGIBLE_SQL.replace('{cut}', edge.strftime('%Y-%m-%d %H:%M:%S+00')).replace(
        '{cut_events}', (edge + dt.timedelta(days=3)).strftime('%Y-%m-%d %H:%M:%S+00'))
    return [(dt.date.fromisoformat(r[0]), int(r[1]), int(r[2]), int(r[3]), int(r[4]))
            for r in database.rows('BEGIN READ ONLY; ' + sql + ' COMMIT;')]


def records(database):
    """archive_days rows that still matter, oldest export first: {day: [record, ...]}."""
    out = {}
    for r in database.rows("SELECT day, export_id, state, remote_path, detail_rows, event_rows, blob_rows, manifest_sha256 "
                           "FROM archive_days WHERE state<>'superseded' ORDER BY day, exported_at, export_id;"):
        out.setdefault(dt.date.fromisoformat(r[0]), []).append(
            {'day': dt.date.fromisoformat(r[0]), 'export_id': r[1], 'state': r[2], 'remote': r[3],
             'rows': {'request_details': int(r[4]), 'request_events': int(r[5]), 'capture_blobs': int(r[6])},
             'manifest_sha256': r[7]})
    return out


# ---------------------------------------------------------------- files, rclone and verification

def digest(path):
    return db.digest(path)


def private_dir(path):
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.is_symlink() or path.stat().st_uid != os.getuid():
        raise RuntimeError('archive: work directory must be owned by the operator and not a symlink')
    os.chmod(path, 0o700)
    return path


def rclone(args, timeout=RCLONE_SECONDS):
    if any(str(a).startswith('gdrive:') for a in args):
        raise RuntimeError('archive: only the encrypted archive: remote may be used')
    result = subprocess.run(['rclone', *RCLONE_PACING_FLAGS, *args, '--retries', '3'],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=timeout)
    if result.returncode != 0:
        raise RuntimeError(f'archive: rclone {args[0]} failed (exit {result.returncode})')
    return result.stdout


def read_gzip(path):
    """(rows, sha256 of the decompressed COPY data) of one exported file."""
    hashed, rows = hashlib.sha256(), 0
    with gzip.open(path, 'rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            hashed.update(chunk)
            rows += chunk.count(b'\n')
    return rows, hashed.hexdigest()


def check_folder(manifest, folder):
    """Every file of the manifest is present, has the recorded sha256 and decompresses to the recorded rows."""
    for table in TABLES:
        entry = manifest['tables'][table]
        path = folder / entry['file']
        if not path.is_file() or path.is_symlink():
            raise VerificationFailed(f'{table}: file missing from the archive copy')
        if digest(path) != entry['sha256']:
            raise VerificationFailed(f'{table}: checksum of the archive copy differs')
        try:
            rows, content = read_gzip(path)
        except (OSError, EOFError, gzip.BadGzipFile):
            raise VerificationFailed(f'{table}: archive copy does not decompress') from None
        if rows != entry['rows'] or content != entry['contentSha256']:
            raise VerificationFailed(f'{table}: archive copy content differs from the export')


def check_database(database, manifest, day):
    """The database still holds exactly what was exported: same rows, byte for byte."""
    for table in TABLES:
        entry = manifest['tables'][table]
        rows, content = database.copy(select_for(table, day, entry['columns']))
        if rows != entry['rows'] or content != entry['contentSha256']:
            raise VerificationFailed(f'{table}: database rows changed since the export')


def load_manifest(path, expected_sha=None):
    if not path.is_file() or path.is_symlink():
        raise VerificationFailed('manifest missing from the archive copy')
    if expected_sha is not None and digest(path) != expected_sha:
        raise VerificationFailed('manifest checksum differs from the recorded one')
    try:
        manifest = json.loads(path.read_text())
    except ValueError:
        raise VerificationFailed('manifest is not valid JSON') from None
    if manifest.get('format') != FORMAT or set(manifest.get('tables', {})) != set(TABLES):
        raise VerificationFailed('manifest format is not supported')
    for table in TABLES:
        entry = manifest['tables'][table]
        if not SHA.fullmatch(str(entry.get('sha256'))) or not re.fullmatch(r'[a-z_]+\.copy\.gz', str(entry.get('file'))):
            raise VerificationFailed('manifest entry is malformed')
        [checked(c) for c in entry['columns']]
    return manifest


def download(remote, folder):
    if folder.exists():
        shutil.rmtree(folder)
    private_dir(folder)
    rclone(['copy', remote, str(folder)])


def verify(database, day, export_id, remote, manifest_sha, work):
    """Re-downloads the archive, checks every checksum and row count, then checks the database is unchanged."""
    folder = work / (export_id + '-verify')
    try:
        download(remote, folder)
        manifest = load_manifest(folder / 'manifest.json', manifest_sha)
        if manifest.get('day') != day.isoformat() or manifest.get('exportId') != export_id:
            raise VerificationFailed('manifest belongs to another export')
        check_folder(manifest, folder)
        check_database(database, manifest, day)
    finally:
        if folder.exists():
            shutil.rmtree(folder)
    database.run(f"""BEGIN;
UPDATE archive_days SET state='verified', verified_at=now() WHERE day='{day}' AND export_id='{export_id}' AND state IN ('exported','verified');
UPDATE archive_days SET state='superseded' WHERE day='{day}' AND export_id<>'{export_id}' AND state='exported';
COMMIT;""")


# ---------------------------------------------------------------- export and removal

def schema_version(database):
    rows = database.rows("SELECT COALESCE(max(name) FILTER (WHERE name LIKE 'migrations/%'),''), "
                         "COALESCE(max(name) FILTER (WHERE name LIKE 'timescale-migrations/%'),''), "
                         "md5(string_agg(name||':'||checksum, ',' ORDER BY name)), "
                         "(SELECT extversion FROM pg_extension WHERE extname='timescaledb') FROM control_schema_history;")
    latest, timescale, fingerprint, extension = rows[0]
    return {'latestMigration': latest, 'latestTimescaleMigration': timescale, 'fingerprint': fingerprint,
            'timescaledb': extension}


def export(database, day, work):
    """Writes one gzip'd COPY per table plus manifest.json, uploads them and records state 'exported'."""
    stamp = now()
    export_id = stamp.strftime('%Y%m%dT%H%M%SZ') + '-' + uuid.uuid4().hex[:8]
    folder = private_dir(work / export_id)
    tables = {}
    for table in TABLES:
        cols = columns(database, table)
        name = table + '.copy.gz'
        with open(folder / name, 'xb') as raw:
            with gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=0) as packed:
                rows, content = database.copy(select_for(table, day, cols), packed.write)
            raw.flush()
            os.fsync(raw.fileno())
        tables[table] = {'file': name, 'columns': cols, 'rows': rows, 'contentSha256': content,
                         'sha256': digest(folder / name)}
    start, end = bounds(day)
    manifest = {
        'format': FORMAT, 'day': day.isoformat(), 'exportId': export_id, 'createdAt': stamp.isoformat(),
        'exporter': EXPORTER, 'schema': schema_version(database), 'dayStart': start, 'dayEnd': end,
        'tables': tables, 'payloadColumns': list(PAYLOAD_COLUMNS),
        'scope': {'request_details': 'rows started in the day',
                  'request_events': 'events of requests started in the day',
                  'capture_blobs': 'body pieces the exported rows refer to (copied; they stay in the database)'},
        'restore': f'python3 scripts/restore_archived_day.py {day.isoformat()} --apply',
    }
    (folder / 'manifest.json').write_text(json.dumps(manifest, indent=1, sort_keys=True) + '\n')
    manifest_sha = digest(folder / 'manifest.json')
    remote = remote_path(day, export_id)
    # --immutable: an existing remote file is never replaced. Nothing here ever deletes remote files.
    rclone(['copy', '--immutable', str(folder), remote])
    checksums = json.dumps({t['file']: t['sha256'] for t in tables.values()}, sort_keys=True)
    database.run(f"""INSERT INTO archive_days(day,export_id,state,remote_path,detail_rows,event_rows,blob_rows,manifest_sha256,checksums,exporter_version)
VALUES('{day}','{export_id}','exported','{remote}',{tables['request_details']['rows']},{tables['request_events']['rows']},
{tables['capture_blobs']['rows']},'{manifest_sha}','{checksums}','{EXPORTER}');""")
    return export_id, remote, manifest_sha, manifest


def write_status(**changes):
    try:
        data = json.loads(STATUS.read_text())
        if not isinstance(data, dict):
            data = {}
    except (OSError, ValueError):
        data = {}
    data.update(changes)
    data['schemaVersion'] = 1
    db.write_json(STATUS, data, 0o644)


def gib(value):
    return f'{value / 1024**3:.2f} GiB'


def lock(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = path.open('a')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        return None
    return handle


def stuck(database):
    return int(database.scalar("SELECT count(*) FROM archive_days WHERE state='exported';"))


def verified_day(known, day):
    return any(row['state'] == 'verified' for row in known.get(day, []))


def dry_run(database, cut, args, chosen):
    print(f'Dry run: UTC days before {cut}. Nothing was changed.')
    known = records(database)
    for day, details, detail_bytes, events, event_bytes in eligible(database, cut):
        if chosen and day not in chosen:
            continue
        target = f'{REMOTE}/{day:%Y}/{day:%m}/{day}/<export-id>/'
        action = 'already verified' if verified_day(known, day) else f'would upload to {target}'
        print(f'{day}: request_details {details:,} rows ({gib(detail_bytes)} payload); '
              f'request_events {events:,} rows ({gib(event_bytes)} logical); {action}')
    print(f'--export copies up to {args.max_days} unverified days oldest first, including referenced body pieces.')
    return 0


def run(database, args, cut, chosen):
    import tempfile
    deadline = time.monotonic() + args.max_minutes * 60
    known = records(database)
    days = [row for row in eligible(database, cut) if (not chosen or row[0] in chosen)
            and not verified_day(known, row[0])]
    done = {'exported': 0, 'verified': 0}
    failed = False
    for day, _, detail_bytes, _, event_bytes in days[:args.max_days]:
        if time.monotonic() >= deadline:
            break
        deploy = lock(STATE / 'deploy.lock')
        if deploy is None:
            print('A deploy is in progress; remaining days wait for the next run.')
            return (1 if failed else EXIT_SKIPPED), done
        try:
            with deploy, tempfile.TemporaryDirectory(dir=private_dir(WORK)) as directory:
                work = Path(directory)
                if shutil.disk_usage(work).free < 2 * (detail_bytes + event_bytes) + SPARE_BYTES:
                    raise RuntimeError('archive: not enough free space in the work directory')
                missing = database.scalar(f"SELECT count(*) FROM ({blob_keys(day)}) k WHERE NOT EXISTS "
                                          "(SELECT 1 FROM capture_blobs b WHERE b.member_id=k.member_id AND b.blob_key=k.key);")
                if int(missing):
                    raise VerificationFailed('referenced body pieces are missing')
                export_id, remote, manifest_sha, _ = export(database, day, work)
                done['exported'] += 1
                verify(database, day, export_id, remote, manifest_sha, work)
                done['verified'] += 1
                print(f'{day}: off-site copy {export_id} downloaded and verified; database unchanged since export')
        except VerificationFailed as reason:
            failed = True
            print(f'{day}: VERIFICATION FAILED ({reason})')
        except Exception as failure:
            failed = True
            print(f'{day}: export failed ({type(failure).__name__})')
    print(f'Archive run: {done["exported"]} exported; {done["verified"]} verified.')
    return (1 if failed else 0), done


def parse(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--export', action='store_true', help='Export, upload and verify')
    parser.add_argument('--older-than-days', type=int, default=30, help='Archive UTC days older than this (default 30)')
    parser.add_argument('--max-days', type=int, default=3, help='Days exported per run (default 3)')
    parser.add_argument('--max-minutes', type=int, default=150, help='Start no new day after this many minutes')
    parser.add_argument('--day', action='append', default=[], help='Only this UTC day (YYYY-MM-DD); repeatable')
    args = parser.parse_args(argv)
    if args.older_than_days < MIN_AGE_DAYS:
        parser.error(f'--older-than-days must be at least {MIN_AGE_DAYS}')
    if not 1 <= args.max_days <= 31 or not 1 <= args.max_minutes <= 600:
        parser.error('--max-days must be 1-31 and --max-minutes 1-600')
    args.day = {parse_day(parser, d) for d in args.day}
    return args


def parse_day(parser, text):
    try:
        if re.fullmatch(r'\d{4}-\d{2}-\d{2}', text):
            return dt.date.fromisoformat(text)
    except ValueError:
        pass
    parser.error('a day must be YYYY-MM-DD')


def main(argv=None):
    args = parse(argv)
    cut = cutoff(now().date(), args.older_than_days)
    if args.day and max(args.day) >= cut:
        print(f'--day must be before {cut} (older than {args.older_than_days} days).')
        return 2
    os.umask(0o077)
    database = connect()
    if not args.export:
        return dry_run(database, cut, args, args.day)
    guard = lock(STATE / 'archive.lock')
    if guard is None:
        print('Another archive or restore run is in progress; skipped.')
        return EXIT_SKIPPED
    with guard:
        write_status(lastAttemptAt=now().isoformat(), lastAttemptState='running')
        try:
            code, done = run(database, args, cut, args.day)
        except Exception as failure:  # noqa: BLE001
            message = str(failure) if str(failure).startswith('archive: ') else type(failure).__name__
            print(f'Archive run failed ({message}).')
            code, done = 1, {}
        try:
            stuck_days = stuck(database)
        except Exception:  # noqa: BLE001
            stuck_days = None
        state = {0: 'ok', EXIT_SKIPPED: 'skipped'}.get(code, 'failed')
        changes = {'lastAttemptState': state, 'stuckExported': stuck_days, 'lastRun': done}
        if code == 0:
            changes['lastSuccessAt'] = now().isoformat()
        write_status(**changes)
        if stuck_days:
            print(f'{stuck_days} archived days are exported but not verified; see archive_days and docs/operations.md.')
        return code


if __name__ == '__main__':
    raise SystemExit(main())
