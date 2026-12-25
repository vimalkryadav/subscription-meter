import base64
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import continuous_backup as c
import monitor_operations as m

ID = '7723192328939991079'
SEGMENTS = ['0000000100000005000000BE.gz', '0000000100000005000000FF.gz', '000000010000000600000000.gz']


class ContinuousBackupTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.store = Path(folder.name)
        (self.store / 'incoming').mkdir()
        for name in SEGMENTS + ['000000010000000600000001.gz.partial', 'notes.txt']:
            (self.store / 'incoming' / name).write_text(name)
        self.calls = []
        for target, value in ((patch.object(c, 'STORE', self.store), None),
                              (patch.object(c, 'report_path', lambda: self.store / 'report.json'), None),
                              (patch.object(c, 'rclone', self.rclone), None)):
            target.start()
            self.addCleanup(target.stop)
        self.broken = False

    def rclone(self, *args, **kwargs):
        listing = next(a for a in args if a.startswith('--files-from=')).split('=', 1)[1]
        self.calls.append((args[0], args[-1], Path(listing).read_text().split()))
        if self.broken and args[0] == 'check':
            raise subprocess.CalledProcessError(1, 'rclone')

    def names(self, folder):
        return sorted(p.name for p in (self.store / folder).rglob('*') if p.is_file())

    def test_ships_finished_segments_once_and_keeps_a_local_copy(self):
        self.assertEqual(3, c.ship(ID))
        self.assertEqual([('copy', f'archive:db-wal/{ID}/0000000100000005', SEGMENTS[:2]), ('check', f'archive:db-wal/{ID}/0000000100000005', SEGMENTS[:2]),
                          ('copy', f'archive:db-wal/{ID}/0000000100000006', SEGMENTS[2:]), ('check', f'archive:db-wal/{ID}/0000000100000006', SEGMENTS[2:])], self.calls)
        self.assertEqual(SEGMENTS, self.names('shipped'))
        # The receiver resumes from its newest finished file; the unfinished one is not ours to move.
        self.assertEqual([SEGMENTS[2], '000000010000000600000001.gz.partial', 'notes.txt'], self.names('incoming'))
        self.assertEqual(0, c.ship(ID))
        self.assertEqual(4, len(self.calls))
        self.assertEqual('ok', json.loads((self.store / 'report.json').read_text())['lastAttemptState'])

    def test_a_copy_that_does_not_read_back_is_not_counted_as_shipped(self):
        self.broken = True
        with self.assertRaises(subprocess.CalledProcessError):
            c.ship(ID)
        self.assertFalse((self.store / 'shipped').exists())
        self.assertTrue(set(SEGMENTS) <= set(self.names('incoming')))
        self.broken = False
        self.assertEqual(3, c.ship(ID))

    def test_large_files_are_split_into_parts_that_join_back(self):
        path = self.store / 'base.tar.gz'
        path.write_bytes(bytes(range(256)) * 10)
        with patch.object(c, 'PART_BYTES', 1000):
            c.split(path)
            c.split(self.store / 'base.tar.gz.part002')
        parts = sorted(self.store.glob('base.tar.gz*'))
        self.assertEqual(['base.tar.gz.part000', 'base.tar.gz.part001', 'base.tar.gz.part002'], [p.name for p in parts])
        self.assertEqual(bytes(range(256)) * 10, b''.join(p.read_bytes() for p in parts))

    def test_only_a_finished_base_is_restored_from(self):
        listing = 'base-20261225T000000Z/backup_manifest\nbase-20261226T000000Z/base.tar.gz.part000\n'
        with patch.object(c.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, listing)):
            self.assertEqual('base-20261225T000000Z', c.newest_base(ID))

    def age(self, path, days):
        stamp = c.time.time() - days * 86400
        c.os.utime(path, (stamp, stamp))

    def test_clean_removes_only_old_files_that_still_match_off_site(self):
        c.ship(ID)
        folder = self.store / 'shipped' / ID / '0000000100000005'
        self.age(folder / SEGMENTS[0], 4)
        self.broken = True
        with self.assertRaises(subprocess.CalledProcessError):
            c.clean_local(ID)
        self.assertEqual(SEGMENTS, self.names('shipped'))
        self.broken = False
        self.calls.clear()
        self.assertEqual(1, c.clean_local(ID))
        self.assertEqual([('check', f'archive:db-wal/{ID}/0000000100000005', SEGMENTS[:1])], self.calls)
        self.assertEqual(SEGMENTS[1:], self.names('shipped'))
        self.assertEqual(0, c.clean_local(ID))

    def test_clean_keeps_the_newest_base_and_any_that_was_never_verified(self):
        for day, verified in (('01', True), ('02', False), ('03', True)):
            base = self.store / 'base' / f'base-202612{day}T000000Z'
            base.mkdir(parents=True)
            (base / 'base.tar.gz.part000').write_text('x')
            if verified:
                (base / 'offsite.json').write_text(json.dumps({'identity': ID}))
            self.age(base, 10)
        self.assertEqual(2, c.clean_local(ID))
        self.assertEqual(['base-20261202T000000Z', 'base-20261203T000000Z'], sorted(p.name for p in (self.store / 'base').iterdir()))


class MonitorChecksTest(unittest.TestCase):
    NOW = 1800000000

    def at(self, minutes):
        return m.dt.datetime.fromtimestamp(self.NOW - minutes * 60, m.dt.timezone.utc).isoformat()

    def test_continuous_backup_must_be_recent_drained_and_restorable(self):
        good = {'lastSuccessAt': self.at(3), 'waiting': 0, 'lastRestoreState': 'ok'}
        self.assertEqual('ok', m.wal_check(good, self.NOW)[0])
        for change in ({'lastSuccessAt': self.at(21)}, {'waiting': 5}, {'lastRestoreState': 'failed'}):
            self.assertEqual('failed', m.wal_check({**good, **change}, self.NOW)[0])

    def test_logins_report_the_first_to_expire(self):
        with tempfile.TemporaryDirectory() as root:
            folders = []
            for hours in (100, 23):
                folder = Path(root) / str(hours)
                folder.mkdir()
                claims = base64.urlsafe_b64encode(json.dumps({'exp': self.NOW + hours * 3600}).encode()).decode().rstrip('=')
                (folder / 'access-token').write_text('h.' + claims + '.s\n')
                folders.append(folder)
            self.assertEqual(('ok', 100.0, 'hours left'), m.logins_check(self.NOW, folders[:1]))
            self.assertEqual(('failed', 23.0, 'hours left'), m.logins_check(self.NOW, folders))

    def test_alerts_use_fixed_wording_and_need_a_webhook(self):
        self.assertEqual(set(m.CHECKS), set(m.LABELS))
        with tempfile.TemporaryDirectory() as root, patch.object(m.urllib.request, 'urlopen') as sent:
            hook = Path(root) / 'hook'
            self.assertFalse(m.notify(['ALERT backup'], hook))
            hook.write_text('https://hooks.example.test/x\n')
            self.assertFalse(m.notify([], hook))
            self.assertTrue(m.notify(['ALERT backup', 'RECOVERED disk'], hook))
            text = json.loads(sent.call_args.args[0].data)['text']
            self.assertIn('The daily database backup failed', text)
            self.assertIn('Fixed: The disk', text)
            hook.write_text('http://plain.example.test')
            with self.assertRaises(ValueError):
                m.notify(['ALERT backup'], hook)


if __name__ == '__main__':
    unittest.main()
