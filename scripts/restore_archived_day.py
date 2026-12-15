#!/usr/bin/env python3
"""Verify an archived day and insert missing rows only. Dry run by default."""
import argparse
import datetime as dt
import gzip
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import archive_old_days as archive  # noqa: E402

RESTORE_SECONDS = 4 * 3600


def exports_for(database, day, export_id):
    """[(export_id, remote, recorded manifest sha or None)] to restore, oldest first."""
    rows = database.rows(f"SELECT export_id, state, remote_path, manifest_sha256 FROM archive_days WHERE day='{day}' "
                         "ORDER BY exported_at, export_id;")
    if export_id:
        known = [r for r in rows if r[0] == export_id]
        if known:
            return [(export_id, known[0][2], known[0][3])]
        print('Warning: this export is not recorded in archive_days; its manifest is checked only against itself.')
        return [(export_id, archive.remote_path(day, export_id), None)]
    chosen = [(r[0], r[2], r[3]) for r in rows if r[1] in ('verified',)]
    if not chosen:
        raise RuntimeError('archive: no verified archive is recorded for this day; list exports with '
                           f'rclone lsf {archive.REMOTE}/{day:%Y}/{day:%m}/{day}/ and pass --export-id')
    return chosen


def merge_sql(day, export_id, manifest, current, apply):
    """The statements that run after the three COPY blocks have filled the temporary tables."""
    cols = {t: manifest['tables'][t]['columns'] for t in archive.TABLES}
    for table, names in cols.items():
        missing = [n for n in names if n not in current[table]]
        if missing:
            raise RuntimeError('archive: the database no longer has a column this archive holds')
    details, events, blobs = (','.join(cols[t]) for t in archive.TABLES)
    return f"""
WITH added AS (INSERT INTO request_details({details}) SELECT {details} FROM restore_request_details t
  WHERE NOT EXISTS (SELECT 1 FROM request_details d WHERE d.request_id=t.request_id AND d.started_at=t.started_at) RETURNING 1)
SELECT 'request_details rows inserted|'||count(*) FROM added;
SELECT 'request_details already present|'||count(*) FROM restore_request_details t
  WHERE EXISTS (SELECT 1 FROM request_details d WHERE d.request_id=t.request_id AND d.started_at=t.started_at);
WITH added AS (INSERT INTO request_events({events}) SELECT {events} FROM restore_request_events t
  WHERE NOT EXISTS (SELECT 1 FROM request_events e WHERE e.request_id=t.request_id AND e.sequence=t.sequence
                    AND e.observed_at=t.observed_at) RETURNING 1)
SELECT 'request_events rows inserted|'||count(*) FROM added;
WITH added AS (INSERT INTO capture_blobs({blobs}) SELECT {blobs} FROM restore_capture_blobs
  ON CONFLICT (member_id, blob_key) DO NOTHING RETURNING 1)
SELECT 'capture_blobs rows inserted|'||count(*) FROM added;
{'COMMIT' if apply else 'ROLLBACK'};
"""


def load(database, day, export_id, manifest, folder, apply):
    """Streams the three files into temporary tables and merges them in one transaction."""
    current = {t: archive.columns(database, t) for t in archive.TABLES}
    tail = merge_sql(day, export_id, manifest, current, apply)
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        proc = subprocess.Popen(database.command(), stdin=subprocess.PIPE, stdout=out, stderr=err)
        try:
            proc.stdin.write((archive.SESSION + "BEGIN;\nSET LOCAL lock_timeout='10s';\n").encode())
            for table in archive.TABLES:
                entry = manifest['tables'][table]
                proc.stdin.write((f'CREATE TEMP TABLE restore_{table} (LIKE {table} INCLUDING DEFAULTS) ON COMMIT DROP;\n'
                                  f'COPY restore_{table}({",".join(entry["columns"])}) FROM STDIN;\n').encode())
                with gzip.open(folder / entry['file'], 'rb') as stream:
                    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                        proc.stdin.write(chunk)
                proc.stdin.write(b'\\.\n')
            proc.stdin.write(tail.encode())
            proc.stdin.close()
            code = proc.wait(timeout=RESTORE_SECONDS)
        except BaseException:
            proc.kill()
            proc.wait()
            raise
        err.seek(0)
        if code != 0:
            raise RuntimeError(archive.safe_error(err.read().decode(errors='replace')))
        out.seek(0)
        return [line.split('|') for line in out.read().decode().splitlines() if '|' in line]


def restore(database, day, export_id, remote, manifest_sha, apply):
    folder = archive.WORK / ('restore-' + day.isoformat()) / export_id
    try:
        archive.download(remote, folder)
        try:
            manifest = archive.load_manifest(folder / 'manifest.json', manifest_sha)
            if manifest.get('day') != day.isoformat() or manifest.get('exportId') != export_id:
                raise archive.VerificationFailed('manifest belongs to another export')
            archive.check_folder(manifest, folder)
        except archive.VerificationFailed as reason:
            raise RuntimeError(f'archive: the downloaded archive failed verification ({reason}); nothing restored') from None
        print(f'{day}: archive {export_id} downloaded; every checksum and row count matches its manifest')
        for label, count in load(database, day, export_id, manifest, folder, apply):
            print(f'{day}: {label}: {count}' + ('' if apply else ' (dry run, rolled back)'))
        if apply:
            try:
                archive.check_database(database, manifest, day)
                print(f'{day}: database rows are identical to the archive')
            except archive.VerificationFailed as reason:
                print(f'{day}: restored, but the database now differs from the archive ({reason}); '
                      'rows added after archiving are kept')
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('day', help='UTC day to restore, YYYY-MM-DD')
    parser.add_argument('--apply', action='store_true', help='Commit the restore; default is a rolled-back dry run')
    parser.add_argument('--export-id', help='Restore this export (for a day not recorded in archive_days)')
    args = parser.parse_args(argv)
    day = archive.parse_day(parser, args.day)
    if args.export_id and not archive.EXPORT_ID.fullmatch(args.export_id):
        parser.error('--export-id must look like 20261210T023000Z-0123abcd')
    os.umask(0o077)
    guard = archive.lock(archive.STATE / 'archive.lock')
    if guard is None:
        print('An archive or restore run is in progress; skipped.')
        return archive.EXIT_SKIPPED
    with guard:
        deploy = archive.lock(archive.STATE / 'deploy.lock')
        if deploy is None:
            print('A deploy is in progress; try again after it finishes.')
            return archive.EXIT_SKIPPED
        with deploy:
            try:
                database = archive.connect()
                for export_id, remote, manifest_sha in exports_for(database, day, args.export_id):
                    restore(database, day, export_id, remote, manifest_sha, args.apply)
            except Exception as failure:  # noqa: BLE001 - details may quote captured data
                message = str(failure) if str(failure).startswith('archive: ') else type(failure).__name__
                print(f'Restore failed ({message}).')
                return 1
    if not args.apply:
        print('Dry run only. Run again with --apply to restore.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
