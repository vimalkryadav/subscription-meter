"""archive_old_days.py and restore_archived_day.py against a fake database and a fake rclone.

The real TimescaleDB round trip (export -> remove -> restore, compressed chunks) is
test_archive_integration.py, which CI runs with ARCHIVE_INTEGRATION=1.
"""
import contextlib
import datetime as dt
import fcntl
import io
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
import archive_old_days as archive  # noqa: E402
import restore_archived_day as restore  # noqa: E402

TODAY = dt.datetime.now(dt.timezone.utc).date()
OLD = TODAY - dt.timedelta(days=45)
OLDER = TODAY - dt.timedelta(days=46)
COLUMNS = {'request_details': ['request_id', 'started_at', 'request_body'],
           'request_events': ['request_id', 'request_started_at', 'observed_at', 'sequence', 'event_data'],
           'capture_blobs': ['member_id', 'blob_key', 'data']}


class FakeDatabase:
    """Answers the queries the scripts send; records every statement that could write."""

    def __init__(self, days=(OLDER, OLD), rows=None):
        self.days = list(days)
        self.rows_per_table = rows or {'request_details': 2, 'request_events': 5, 'capture_blobs': 1}
        self.changed_after_export = False
        self.pending_compaction = 0
        self.copies = 0
        self.writes = []
        self.archive_days = {}  # (day, export_id) -> dict

    def content(self, table, day):
        rows = self.rows_per_table[table] + (1 if self.changed_after_export and self.copies > 3 else 0)
        return b''.join(f'{table}\t{day}\t{n}\tline\\nwith escapes\n'.encode() for n in range(rows))

    def copy(self, select_sql, sink=None, timeout=None):
        self.copies += 1
        table = next(t for t in ('capture_blobs', 'request_events', 'request_details') if 'FROM ' + t in select_sql)
        day = re.search(r"(\d{4}-\d{2}-\d{2}) 00:00:00\+00", select_sql).group(1)
        data = self.content(table, day)
        if sink:
            sink(data)
        import hashlib
        return data.count(b'\n'), hashlib.sha256(data).hexdigest()

    def rows(self, sql, timeout=None):
        if 'GROUP BY day' in sql:
            return [[d.isoformat(), '2', str(5 * 1024**2), '5', '4096'] for d in self.days]
        if 'information_schema.columns' in sql:
            return [[c] for c in COLUMNS[re.search(r"table_name='(\w+)'", sql).group(1)]]
        if "FROM archive_days WHERE state<>'superseded'" in sql:
            return [[k[0], k[1], v['state'], v['remote'], str(v['rows'][0]), str(v['rows'][1]), str(v['rows'][2]), v['sha']]
                    for k, v in sorted(self.archive_days.items(), key=lambda i: (i[0][0], i[1]['at'], i[0][1]))
                    if v['state'] != 'superseded']
        if "FROM archive_days WHERE day=" in sql:
            day = re.search(r"day='([\d-]+)'", sql).group(1)
            return [[k[1], v['state'], v['remote'], v['sha']] for k, v in sorted(self.archive_days.items(), key=lambda i: i[1]['at'])
                    if k[0] == day]
        if 'COALESCE(body_check,0) IN (0,1)' in sql:
            return [[str(self.pending_compaction), '0']]
        if 'control_schema_history' in sql:
            return [['migrations/V023__archive_days.sql', 'timescale-migrations/V004__x.sql', 'f' * 32, '2.31.0']]
        if sql.startswith('SELECT (SELECT count(*) FROM request_details'):
            return [['0', '0']]
        raise AssertionError('unexpected query: ' + sql[:120])

    def scalar(self, sql):
        if "state='exported'" in sql:
            return str(sum(1 for v in self.archive_days.values() if v['state'] == 'exported'))
        if 'NOT EXISTS (SELECT 1 FROM capture_blobs' in sql:
            return '0'
        raise AssertionError('unexpected scalar: ' + sql[:120])

    def run(self, sql, timeout=None):
        self.writes.append(sql)
        inserted = re.search(r"VALUES\('([\d-]+)','([^']+)','exported','([^']+)',(\d+),(\d+),\s*(\d+),'([0-9a-f]{64})'", sql, re.S)
        if inserted:
            day, export_id, remote, d, e, b, sha = inserted.groups()
            self.archive_days[(day, export_id)] = {'state': 'exported', 'remote': remote, 'rows': (int(d), int(e), int(b)),
                                                   'sha': sha, 'at': len(self.writes)}
        elif "SET state='verified'" in sql:
            day, export_id = re.search(r"day='([\d-]+)' AND export_id='([^']+)'", sql).groups()
            self.archive_days[(day, export_id)]['state'] = 'verified'
            for (d, e), v in self.archive_days.items():
                if d == day and e != export_id and v['state'] == 'exported':
                    v['state'] = 'superseded'
        elif "SET state='superseded'" in sql:
            day, export_id = re.search(r"day='([\d-]+)' AND export_id='([^']+)'", sql).groups()
            self.archive_days[(day, export_id)]['state'] = 'superseded'
        else:
            raise AssertionError('unexpected statement: ' + sql[:120])
        return ''

    def removals(self):
        return [s for s in self.writes if 'DELETE FROM request_events' in s or 'request_body=NULL' in s]


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        base = Path(self.temp.name)
        bin_dir = base / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'rclone').write_text(f'#!/bin/sh\nexec "{sys.executable}" "{SCRIPTS}/tests/fake_rclone.py" "$@"\n')
        (bin_dir / 'rclone').chmod(0o755)
        self.remote, self.log, self.status = base / 'remote', base / 'rclone.log', base / 'archive-status.json'
        self.work, self.state = base / 'work', base / 'state'
        env = {'PATH': str(bin_dir) + os.pathsep + os.environ['PATH'], 'FAKE_RCLONE_ROOT': str(self.remote),
               'FAKE_RCLONE_LOG': str(self.log)}
        self.patches = [patch.dict(os.environ, env), patch.object(archive, 'WORK', self.work),
                        patch.object(archive, 'STATE', self.state), patch.object(archive, 'STATUS', self.status)]
        for p in self.patches:
            p.start()
        self.db = FakeDatabase()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.temp.cleanup()

    def main(self, *args):
        out = io.StringIO()
        with patch.object(archive, 'connect', return_value=self.db), contextlib.redirect_stdout(out):
            code = archive.main(list(args))
        return code, out.getvalue()

    def rclone_calls(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def status_file(self):
        return json.loads(self.status.read_text())

    def test_day_selection(self):
        self.assertEqual(archive.cutoff(dt.date(2026, 12, 10), 30), dt.date(2026, 11, 10))
        rows = [(OLDER, 1, 1, 1, 1), (OLD, 1, 1, 1, 1), (OLD + dt.timedelta(days=1), 1, 1, 1, 1)]
        self.assertTrue(archive.verified_day({OLD: [{'state': 'verified'}]}, OLD))
        self.assertFalse(archive.verified_day({}, OLD))
        self.assertIn("started_at >= '2026-11-10 00:00:00+00' AND started_at < '2026-11-11 00:00:00+00'",
                      archive.details_where(dt.date(2026, 11, 10)))
        self.assertIn("observed_at >= '2026-11-09 00:00:00+00' AND observed_at < '2026-11-13 00:00:00+00'",
                      archive.events_where(dt.date(2026, 11, 10)))
        self.assertEqual(archive.remote_path(dt.date(2026, 11, 10), '20261210T023000Z-0123abcd'),
                         'archive:days/2026/11/2026-11-10/20261210T023000Z-0123abcd')
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            archive.parse(['--older-than-days', '3'])
        code, out = self.main('--day', TODAY.isoformat())
        self.assertEqual(code, 2)

    def test_dry_run_changes_nothing(self):
        code, out = self.main()
        self.assertEqual(code, 0)
        self.assertIn(OLDER.isoformat(), out)
        self.assertIn('would upload to archive:days/', out)
        self.assertIn('Nothing was changed', out)
        self.assertEqual(self.db.writes, [])
        self.assertEqual(self.db.copies, 0)
        self.assertEqual(self.rclone_calls(), [])
        self.assertFalse(self.status.exists())
        self.assertFalse(self.work.exists())

    def test_export_uploads_verifies_and_removes_nothing(self):
        code, out = self.main('--export')
        self.assertEqual(code, 0, out)
        self.assertEqual(self.db.removals(), [])
        self.assertEqual(sorted(v['state'] for v in self.db.archive_days.values()), ['verified', 'verified'])
        folders = sorted(self.remote.glob('days/*/*/*/*'))
        self.assertEqual(len(folders), 2)
        files = sorted(p.name for p in folders[0].iterdir())
        self.assertEqual(files, ['capture_blobs.copy.gz', 'manifest.json', 'request_details.copy.gz', 'request_events.copy.gz'])
        manifest = json.loads((folders[0] / 'manifest.json').read_text())
        self.assertEqual(manifest['day'], OLDER.isoformat())
        self.assertEqual(manifest['exporter'], archive.EXPORTER)
        self.assertEqual(manifest['schema']['latestMigration'], 'migrations/V023__archive_days.sql')
        for table, entry in manifest['tables'].items():
            self.assertEqual(entry['rows'], self.db.rows_per_table[table])
            self.assertEqual(entry['sha256'], archive.digest(folders[0] / entry['file']))
            self.assertEqual(entry['columns'], COLUMNS[table])
        self.assertTrue(all(' archive:' in line for line in self.rclone_calls()))
        pacing = '--drive-chunk-size=256M --tpslimit=2 --tpslimit-burst=2 --low-level-retries=10 '
        self.assertTrue(all(line.startswith(pacing + 'copy ') for line in self.rclone_calls()))
        self.assertTrue(any(line.startswith(pacing + 'copy --immutable ') for line in self.rclone_calls()))
        self.assertFalse(any('gdrive:' in line for line in self.rclone_calls()))
        self.assertEqual(self.status_file()['lastAttemptState'], 'ok')
        self.assertEqual(self.status_file()['stuckExported'], 0)
        self.assertIn('lastSuccessAt', self.status_file())
        self.assertFalse(any(self.work.iterdir()), 'local copies are cleaned up')

    def test_corrupted_download_removes_nothing(self):
        with patch.dict(os.environ, {'FAKE_RCLONE_CORRUPT': 'request_events'}):
            code, out = self.main('--export')
        self.assertEqual(code, 1)
        self.assertIn('VERIFICATION FAILED', out)
        self.assertEqual(self.db.removals(), [])
        self.assertEqual(sorted(v['state'] for v in self.db.archive_days.values()), ['exported', 'exported'])
        self.assertEqual(self.status_file()['lastAttemptState'], 'failed')
        self.assertEqual(self.status_file()['stuckExported'], 2)
        self.assertNotIn('lastSuccessAt', self.status_file())
        # The next clean run exports again and supersedes the unverified attempts.
        code, out = self.main('--export')
        self.assertEqual(code, 0, out)
        self.assertEqual(sorted(v['state'] for v in self.db.archive_days.values()), ['superseded'] * 2 + ['verified'] * 2)
        self.assertEqual(self.status_file()['stuckExported'], 0)

    def test_rows_changed_after_export_remove_nothing(self):
        self.db.changed_after_export = True
        code, out = self.main('--export', '--max-days', '1')
        self.assertEqual(code, 1)
        self.assertIn('database rows changed since the export', out)
        self.assertEqual(self.db.removals(), [])

    def test_archive_has_no_apply_mode(self):
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            archive.parse(['--apply'])

    def test_only_the_encrypted_remote_is_used(self):
        with self.assertRaisesRegex(RuntimeError, 'only the encrypted archive'):
            archive.rclone(['copy', 'local', 'gdrive:control-usage-archive'])
        self.assertEqual(self.rclone_calls(), [])

    def test_deploy_in_progress_skips_the_run(self):
        self.state.mkdir(parents=True)
        with (self.state / 'deploy.lock').open('a') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            code, out = self.main('--export')
        self.assertEqual(code, archive.EXIT_SKIPPED)
        self.assertIn('deploy is in progress', out)
        self.assertEqual(self.db.writes, [])
        self.assertEqual(self.status_file()['lastAttemptState'], 'skipped')
        with (self.state / 'archive.lock').open('a') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            code, out = self.main('--export')
        self.assertEqual(code, archive.EXIT_SKIPPED)

    def test_nightly_unit_is_export_only(self):
        deploy = SCRIPTS.parent / 'deploy'
        service = (deploy / 'control-usage-archive.service').read_text()
        commands = [line for line in service.splitlines() if line.startswith('ExecStart=')]
        self.assertEqual(commands, ['ExecStart=/usr/bin/python3 /home/coder/control-usage-deploy/scripts/archive_old_days.py --export'])
        self.assertIn('SuccessExitStatus=3', service)
        timer = (deploy / 'control-usage-archive.timer').read_text()
        for line in ('OnCalendar=*-*-* 02:30:00 UTC', 'RandomizedDelaySec=900', 'Persistent=true'):
            self.assertIn(line, timer)

    def test_safe_errors_never_echo_database_text(self):
        self.assertEqual(archive.safe_error('ERROR:  archive: request_details count changed (3)\n'),
                         'archive: request_details count changed (3)')
        self.assertEqual(archive.safe_error('ERROR:  duplicate key value (secret body text)'), 'database command failed')

    def restore_main(self, *args, load=None):
        out = io.StringIO()
        calls = []
        def fake_load(database, day, export_id, manifest, folder, apply):
            calls.append((day, export_id, apply))
            return [['request_details payload restored', '2'], ['request_events rows inserted', '5']]
        with patch.object(archive, 'connect', return_value=self.db), patch.object(restore, 'load', load or fake_load), \
                contextlib.redirect_stdout(out):
            code = restore.main(list(args))
        return code, out.getvalue(), calls

    def test_restore_checks_the_archive_before_writing(self):
        self.main('--export', '--max-days', '1')
        with patch.dict(os.environ, {'FAKE_RCLONE_CORRUPT': 'request_details'}):
            code, out, calls = self.restore_main(OLDER.isoformat(), '--apply')
        self.assertEqual(code, 1)
        self.assertIn('failed verification', out)
        self.assertEqual(calls, [])
        code, out, calls = self.restore_main(OLDER.isoformat())
        self.assertEqual(code, 0, out)
        self.assertEqual(len(calls), 1)
        self.assertFalse(calls[0][2], 'restore is a dry run by default')
        self.assertIn('Dry run only', out)
        code, out, calls = self.restore_main(OLD.isoformat())
        self.assertEqual(code, 1)
        self.assertIn('no verified archive is recorded', out)

    def test_restore_merge_is_idempotent_and_rolls_back_by_default(self):
        manifest = {'tables': {t: {'columns': COLUMNS[t]} for t in archive.TABLES}}
        current = {t: COLUMNS[t] + ['newer_column'] for t in archive.TABLES}
        dry = restore.merge_sql(OLDER, '20261210T023000Z-0123abcd', manifest, current, apply=False)
        self.assertTrue(dry.rstrip().endswith('ROLLBACK;'))
        applied = restore.merge_sql(OLDER, '20261210T023000Z-0123abcd', manifest, current, apply=True)
        self.assertTrue(applied.rstrip().endswith('COMMIT;'))
        # Only archived rows get their payload back; existing rows are never overwritten or duplicated.
        self.assertEqual(applied.count('WHERE NOT EXISTS'), 2)
        self.assertIn('ON CONFLICT (member_id, blob_key) DO NOTHING', applied)
        self.assertNotRegex(applied, r'(?i)\bDELETE\b')
        with self.assertRaisesRegex(RuntimeError, 'no longer has a column'):
            restore.merge_sql(OLDER, 'x', manifest, {t: COLUMNS[t][:1] for t in archive.TABLES}, apply=True)


if __name__ == '__main__':
    unittest.main()
