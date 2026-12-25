import contextlib
import datetime as dt
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import textwrap
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
ROOT = SCRIPTS.parent
sys.path.insert(0, str(SCRIPTS))
spec = importlib.util.spec_from_file_location('offsite_backup', SCRIPTS / 'offsite_backup.py')
offsite = importlib.util.module_from_spec(spec)
spec.loader.exec_module(offsite)
backups = offsite.backups

# A stand-in for rclone: "archive:" is a plain folder, every call is logged, and
# FAKE_RCLONE_CORRUPT makes uploads of .dump files land corrupted.
FAKE_RCLONE = textwrap.dedent('''\
    #!/usr/bin/env python3
    import hashlib, json, os, sys
    from pathlib import Path
    root = Path(os.environ['FAKE_RCLONE_ROOT'])
    with open(os.environ['FAKE_RCLONE_LOG'], 'a') as log:
        log.write(json.dumps(sys.argv[1:]) + '\\n')
    def local(remote):
        if not remote.startswith('archive:'):
            sys.exit('only the archive: remote is configured')
        return root / remote[len('archive:'):].strip('/')
    args = [a for a in sys.argv[1:] if not a.startswith('-')]
    command = args[0]
    if command == 'copyto':
        target = local(args[2]); target.parent.mkdir(parents=True, exist_ok=True)
        data = Path(args[1]).read_bytes()
        if os.environ.get('FAKE_RCLONE_CORRUPT') and target.suffix == '.dump':
            data = data[:-1] + bytes([data[-1] ^ 1])
        target.write_bytes(data)
    elif command == 'rcat':
        target = local(args[1]); target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(sys.stdin.buffer.read())
    elif command == 'hashsum':
        assert args[1] == 'sha256' and '--download' in sys.argv
        path = local(args[2])
        if not path.is_file():
            sys.exit(3)
        print(hashlib.sha256(path.read_bytes()).hexdigest() + '  ' + path.name)
    else:
        sys.exit('unsupported command ' + command)
''')


class OffsiteBackupTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        base = Path(self.temp.name)
        self.store, self.drive, self.bin = base / 'backups', base / 'drive', base / 'bin'
        for folder in (self.store, self.drive, self.bin):
            folder.mkdir()
        self.log = base / 'rclone.log'
        fake = self.bin / 'rclone'
        fake.write_text(FAKE_RCLONE)
        fake.chmod(0o755)
        self.patches = [patch.object(backups, 'STORE', self.store),
                        patch.object(backups, 'REPORT', base / 'operations/backup-status.json'),
                        patch.dict(os.environ, {'PATH': str(self.bin) + os.pathsep + os.environ['PATH'],
                                                'FAKE_RCLONE_ROOT': str(self.drive), 'FAKE_RCLONE_LOG': str(self.log)})]
        for item in self.patches:
            item.start()
        sleep = patch.object(offsite, 'sleep')
        self.sleep = sleep.start()
        self.addCleanup(sleep.stop)
        os.environ.pop('FAKE_RCLONE_CORRUPT', None)
        os.environ.pop('CONTROL_USAGE_RCLONE', None)

    def tearDown(self):
        for item in reversed(self.patches):
            item.stop()
        self.temp.cleanup()

    def archive(self, stamp='20261101T010000Z', body=b'PGDMPfixture', verified=False):
        archive = self.store / ('backup-' + stamp + '-1234abcd.dump')
        archive.write_bytes(body)
        meta = {'createdAt': dt.datetime.strptime(stamp, '%Y%m%dT%H%M%SZ').replace(tzinfo=dt.timezone.utc).isoformat(),
                'image': 'sha256:' + 'a' * 64, 'sha256': backups.digest(archive), 'bytes': len(body),
                'inventoryVersion': 4, 'inventory': {'requests': 12}}
        if verified:
            meta['verifiedAt'] = '2026-11-01T02:00:00+00:00'
        backups.write_json(archive.with_suffix('.json'), meta)
        return archive

    def snapshot(self):
        return {p.name: p.read_bytes() for p in self.store.iterdir()
                if p.is_file() and p.name not in (offsite.STATE_NAME, '.offsite.lock')}

    def calls(self):
        calls = [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []
        pacing = ['--drive-chunk-size=256M', '--tpslimit=2', '--tpslimit-burst=2', '--low-level-retries=10']
        for call in calls:
            self.assertEqual(pacing, call[:len(pacing)])
        return [call[len(pacing):] for call in calls]

    def remote(self, archive, file=None):
        return self.drive / 'db-backups' / archive.stem / (file or archive.name)

    def test_large_dumps_go_up_in_parts_and_only_a_bad_part_is_sent_again(self):
        body = b'PGDMP' + bytes(range(256)) * 10
        archive = self.archive(body=body)
        # The second part was damaged by an earlier, interrupted run.
        for number, data in enumerate((body[:1000], b'damaged')):
            path = self.remote(archive, f'{archive.name}.part{number:03d}')
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        offsite.save_state(self.store, {'schemaVersion': 1, 'backups': {archive.stem: {'state': 'failed', 'attempts': 1}}})
        before = self.snapshot()
        with patch.object(offsite, 'PART_BYTES', 1000):
            self.assertEqual({'uploaded': 1, 'alreadyOffsite': 0, 'failed': 0, 'localUnverified': 0}, offsite.run(self.store))
        parts = sorted(self.remote(archive).parent.glob('*.part*'))
        self.assertEqual(body, b''.join(p.read_bytes() for p in parts))
        sent = [call[1].rsplit('/', 1)[1] for call in self.calls() if call[0] == 'rcat']
        self.assertEqual([f'{archive.name}.part001', f'{archive.name}.part002', archive.stem + '.json', offsite.OFFSITE_MANIFEST], sent)
        self.assertEqual(before, self.snapshot())
        self.assertEqual(3, offsite.load_state(self.store)['backups'][archive.stem]['parts'])

    def report(self):
        return json.loads(offsite.report_path().read_text())

    def run_main(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            try:
                offsite.main(list(args))
                code = 0
            except SystemExit as exit:
                code = exit.code
        return code, out.getvalue()

    def test_uploads_only_backups_that_match_their_checksum(self):
        good = self.archive('20261101T010000Z')
        corrupt = self.archive('20261102T010000Z')
        corrupt.write_bytes(b'PGDMPtampered')
        partial = self.store / 'backup-20261103T010000Z-1234abcd.partial'
        partial.write_bytes(b'PGDMPhalf')
        no_manifest = self.store / 'backup-20261104T010000Z-1234abcd.dump'
        no_manifest.write_bytes(b'PGDMPorphan')
        code, _ = self.run_main()
        self.assertEqual(0, code)
        self.assertEqual(good.read_bytes(), self.remote(good).read_bytes())
        self.assertEqual(['backup-20261101T010000Z-1234abcd'], sorted(p.name for p in (self.drive / 'db-backups').iterdir()))
        manifest = json.loads(self.remote(good, offsite.OFFSITE_MANIFEST).read_text())
        self.assertEqual({'size': 12, 'sha256': backups.digest(good), 'created_at': '2026-11-01T01:00:00+00:00',
                          'source_path': str(good)}, {k: manifest[k] for k in ('size', 'sha256', 'created_at', 'source_path')})
        self.assertEqual(good.with_suffix('.json').read_bytes(), self.remote(good, good.stem + '.json').read_bytes())
        # Every write went through the archive: crypt remote, under db-backups/, and the dump was read back.
        for call in self.calls():
            self.assertTrue(all(not a.startswith(('archive:', 'gdrive:')) or a.startswith('archive:db-backups/') for a in call), call)
        self.assertIn(['hashsum', 'sha256', '--download', 'archive:db-backups/' + good.stem + '/' + good.name], self.calls())
        state = json.loads((self.store / offsite.STATE_NAME).read_text())['backups']
        self.assertEqual('verified', state[good.stem]['state'])
        self.assertEqual('local_unverified', state[corrupt.stem]['state'])
        report = self.report()
        self.assertEqual(('ok', '2026-11-01T01:00:00+00:00', 1), (report['lastAttemptState'], report['newestCopyCreatedAt'], report['verifiedCopies']))
        self.assertNotIn(good.stem, json.dumps(report))

    def test_rerun_is_idempotent_and_only_sends_new_backups(self):
        first = self.archive('20261101T010000Z')
        self.assertEqual(0, self.run_main()[0])
        self.log.unlink()
        self.assertEqual(0, self.run_main()[0])
        self.assertEqual([], self.calls())  # nothing to do: no uploads and no downloads
        second = self.archive('20261102T010000Z')
        self.assertEqual(0, self.run_main()[0])
        uploads = [c for c in self.calls() if c[0] == 'copyto']
        self.assertEqual(1, len(uploads))
        self.assertEqual(['--ignore-times', '--retries=5', '--retries-sleep=3m'], uploads[0][1:-2])
        self.assertEqual(str(second), uploads[0][-2])
        self.assertTrue(self.remote(first).exists())
        self.assertEqual('2026-11-02T01:00:00+00:00', self.report()['newestCopyCreatedAt'])

    def test_corrupted_remote_copy_fails_then_is_resent_and_local_is_untouched(self):
        archive = self.archive()
        before = self.snapshot()
        os.environ['FAKE_RCLONE_CORRUPT'] = '1'
        code, out = self.run_main()
        self.assertEqual(1, code)
        self.assertIn('"failed": 1', out)
        self.sleep.assert_not_called()
        self.assertEqual(before, self.snapshot())
        self.assertNotEqual(archive.read_bytes(), self.remote(archive).read_bytes())
        report = self.report()
        self.assertEqual(('failed', None, 1), (report['lastAttemptState'], report['newestCopyCreatedAt'], report['failedCopies']))
        state = json.loads((self.store / offsite.STATE_NAME).read_text())['backups'][archive.stem]
        self.assertEqual(('failed', 'VerificationError'), (state['state'], state['lastError']))
        del os.environ['FAKE_RCLONE_CORRUPT']
        self.log.unlink()
        self.assertEqual(0, self.run_main()[0])
        self.assertEqual(archive.read_bytes(), self.remote(archive).read_bytes())
        self.assertIn('--ignore-times', next(c for c in self.calls() if c[0] == 'copyto'))
        self.assertEqual('ok', self.report()['lastAttemptState'])
        self.assertEqual(before, self.snapshot())

    def test_interrupted_run_resumes_by_verifying_without_resending(self):
        archive = self.archive()
        with patch.object(offsite, 'remote_matches', side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                offsite.run(self.store)
        self.assertEqual('uploading', json.loads((self.store / offsite.STATE_NAME).read_text())['backups'][archive.stem]['state'])
        self.log.unlink()
        self.assertEqual(0, self.run_main()[0])
        self.assertEqual([], [c for c in self.calls() if c[0] in ('copyto', 'rcat')])
        self.assertEqual(1, self.report()['verifiedCopies'])

    def test_rclone_failure_is_reported_and_never_touches_local_files(self):
        self.archive('20261101T010000Z')
        self.archive('20261102T010000Z', verified=True)
        before = self.snapshot()
        os.environ['CONTROL_USAGE_RCLONE'] = str(self.bin / 'missing-rclone')
        code, _ = self.run_main()
        self.assertEqual(1, code)
        self.sleep.assert_called_once_with(600)
        self.assertEqual(2, self.report()['failedCopies'])
        self.assertEqual('failed', self.report()['lastAttemptState'])
        self.assertEqual(before, self.snapshot())
        self.assertFalse((self.drive / 'db-backups').exists())

    def test_failed_upload_defers_next_backup_when_cooldown_would_exceed_deadline(self):
        older = self.archive('20261101T010000Z')
        newer = self.archive('20261102T010000Z')
        with patch.object(offsite.time, 'monotonic', side_effect=[0, offsite.RUN_SECONDS - 599]), \
                patch.object(offsite, 'upload', side_effect=TimeoutError):
            summary = offsite.run(self.store)
        self.sleep.assert_not_called()
        self.assertEqual(1, summary['failed'])
        entries = offsite.load_state(self.store)['backups']
        self.assertEqual('failed', entries[newer.stem]['state'])
        self.assertNotIn(older.stem, entries)

    def test_restore_drill_result_is_mirrored_without_resending_the_dump(self):
        archive = self.archive()
        self.assertEqual(0, self.run_main()[0])
        meta = json.loads(archive.with_suffix('.json').read_text())
        meta['verifiedAt'] = '2026-11-02T02:30:00+00:00'
        backups.write_json(archive.with_suffix('.json'), meta)
        self.log.unlink()
        self.assertEqual(0, self.run_main()[0])
        self.assertEqual([], [c for c in self.calls() if c[0] == 'copyto'])
        remote = json.loads(self.remote(archive, offsite.OFFSITE_MANIFEST).read_text())
        self.assertEqual('2026-11-02T02:30:00+00:00', remote['restore_verified_at'])
        self.assertEqual(archive.with_suffix('.json').read_bytes(), self.remote(archive, archive.stem + '.json').read_bytes())

    def test_only_copy_and_verify_commands_leave_existing_remote_files_alone(self):
        self.archive('20261101T010000Z')
        self.archive('20261102T010000Z')
        unrelated = self.drive / 'db-backups' / 'backup-20250101T010000Z-deadbeef' / 'existing.dump'
        unrelated.parent.mkdir(parents=True)
        unrelated.write_bytes(b'existing backup')
        before = self.snapshot()
        self.assertEqual(0, self.run_main()[0])
        self.assertEqual({'copyto', 'rcat', 'hashsum'}, {call[0] for call in self.calls()})
        self.assertEqual(b'existing backup', unrelated.read_bytes())
        self.assertEqual(before, self.snapshot())

    def test_no_code_path_deletes_or_rewrites_local_backups(self):
        source = (SCRIPTS / 'offsite_backup.py').read_text()
        for forbidden in ('unlink', 'rmtree', 'os.remove', 'os.replace', 'rename', "'delete'", "'move'", "'sync'"):
            self.assertNotIn(forbidden, source)
        self.assertIn("REMOTE = 'archive:db-backups'", source)

    def test_units_run_after_the_nightly_backup_as_the_operator(self):
        service = (ROOT / 'deploy/control-usage-offsite-backup.service').read_text()
        timer = (ROOT / 'deploy/control-usage-offsite-backup.timer').read_text()
        self.assertIn('ExecStart=/usr/bin/python3 /home/coder/control-usage-deploy/scripts/offsite_backup.py\n', service)
        self.assertIn('User=coder', service)
        self.assertIn('Environment=CONTROL_USAGE_BACKUP_DIR=/home/coder/control-usage-backups', service)
        self.assertIn('Persistent=true', timer)
        self.assertIn('Unit=control-usage-offsite-backup.service', timer)
        backup_timer = (ROOT / 'deploy/control-usage-backup.timer').read_text()
        self.assertIn('01:15:00', backup_timer)
        self.assertIn('OnCalendar=*-*-* 03:15:00 UTC', timer)


if __name__ == '__main__':
    unittest.main()
