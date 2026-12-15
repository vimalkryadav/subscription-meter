"""Export, verify and restore rehearsal against the real TimescaleDB image, with a local fake rclone.

Runs only with ARCHIVE_INTEGRATION=1 (CI sets it). It starts its own throwaway database container carrying
the compose labels the scripts look for, so it must not run on a host where the project's database runs.
"""
import datetime as dt
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[2]
IMAGE = 'timescale/timescaledb:latest-pg18@sha256:0fcff5761363809d1242f2261a3482197b5a5337407f8b97a976fb174206d579'
ENABLED = os.environ.get('ARCHIVE_INTEGRATION') == '1'


def day_start(days_ago):
    today = dt.datetime.now(dt.timezone.utc).date()
    return dt.datetime.combine(today - dt.timedelta(days=days_ago), dt.time(), dt.timezone.utc)


@unittest.skipUnless(ENABLED, 'set ARCHIVE_INTEGRATION=1 to run against a real TimescaleDB container')
class ArchiveRoundTripTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.name = 'archive-it-' + uuid.uuid4().hex[:8]
        subprocess.run(['docker', 'run', '-d', '--rm', '--name', cls.name,
                        '--label', 'com.docker.compose.project=subscription-meter',
                        '--label', 'com.docker.compose.service=timescaledb',
                        '-e', 'POSTGRES_USER=meter', '-e', 'POSTGRES_DB=meter', '-e', 'POSTGRES_PASSWORD=integration-only',
                        '-e', 'TIMESCALEDB_TELEMETRY=off', IMAGE], check=True, stdout=subprocess.DEVNULL)
        for _ in range(120):
            ready = subprocess.run(['docker', 'exec', cls.name, 'pg_isready', '-h', '127.0.0.1', '-U', 'meter', '-d', 'meter'],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if ready.returncode == 0:
                break
            time.sleep(1)
        time.sleep(2)  # the image restarts once after initialisation
        migrations = subprocess.run([sys.executable, str(ROOT / 'scripts/migrate.py'), '--timescale'],
                                    check=True, stdout=subprocess.PIPE, text=True).stdout
        cls.psql(migrations)
        cls.temp = tempfile.TemporaryDirectory()
        base = Path(cls.temp.name)
        bin_dir = base / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'rclone').write_text(f'#!/bin/sh\nexec "{sys.executable}" "{ROOT}/scripts/tests/fake_rclone.py" "$@"\n')
        (bin_dir / 'rclone').chmod(0o755)
        cls.remote = base / 'remote'
        cls.env = dict(os.environ, PATH=str(bin_dir) + os.pathsep + os.environ['PATH'], FAKE_RCLONE_ROOT=str(cls.remote),
                       FAKE_RCLONE_LOG=str(base / 'rclone.log'), CONTROL_USAGE_ARCHIVE_WORK=str(base / 'work'),
                       CONTROL_USAGE_ARCHIVE_STATUS=str(base / 'archive-status.json'))
        cls.env.pop('CONTROL_USAGE_DOCKER_SUDO', None)
        cls.fixture()

    @classmethod
    def tearDownClass(cls):
        subprocess.run(['docker', 'rm', '-f', cls.name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cls.temp.cleanup()

    @classmethod
    def psql(cls, sql):
        return subprocess.run(['docker', 'exec', '-i', cls.name, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-U', 'meter', '-d', 'meter'],
                              input=sql, text=True, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout.strip()

    @classmethod
    def fixture(cls):
        old, older, recent = day_start(40), day_start(41), day_start(2)
        rows = []
        for label, start in (('a', older), ('b', old), ('r', recent)):
            for n in range(3):
                at = start + dt.timedelta(hours=20, minutes=n * 90)  # the last request crosses midnight
                rid = f'{label}{n}'
                manifest = '{"v":1,"whole":"' + ('k' + rid).ljust(64, '0') + '"}' if n == 0 else None
                body = None if manifest else '{"messages":[{"role":"user","content":"line one\\nline two \\\\ tab\\t' + rid + '"}]}'
                body_sql = 'NULL' if body is None else "E'" + body.replace('\\', '\\\\').replace("'", "''") + "'"
                manifest_sql = 'NULL' if manifest is None else "'" + manifest + "'"
                rows.append(f"""
INSERT INTO requests(id,member_id,started_at,path,model,state,status_code,usage_components,usage_complete)
  VALUES('{rid}','m1','{at.isoformat()}','/v1/messages','claude-opus-5-5','complete',200,'{{"input":1}}',TRUE);
INSERT INTO request_details(request_id,started_at,member_id,upstream_mode,method,path,request_headers,request_body,
  response_headers,response_body,capture_state,event_count,first_byte_ms,body_manifest,body_format,body_check)
  VALUES('{rid}','{at.isoformat()}','m1','subscription','POST','/v1/messages','{{"h":"{rid}"}}',
  {body_sql},'{{"r":"{rid}"}}','out {rid}',
  'complete',2,{n + 10},{manifest_sql},{2 if manifest else 1},{1 if manifest else 2});
INSERT INTO request_events(request_id,request_started_at,observed_at,sequence,elapsed_ms,event_type,event_data)
  VALUES('{rid}','{at.isoformat()}','{(at + dt.timedelta(minutes=1)).isoformat()}',1,5,'message_start','{{"e":1}}'),
        ('{rid}','{at.isoformat()}','{(at + dt.timedelta(hours=3)).isoformat()}',2,9,'message_stop','{{"e":2}}');
INSERT INTO request_assessments(request_id,usage_digest,cost_status,missing_components,category,method,confidence,
  classifier_version,source_usage,source_complete,source_capture_state,source_event_count,source_detail_started_at)
  VALUES('{rid}','d','complete','[]','debugging','rules','high','work-rules-v2','{{"input":1}}',TRUE,'complete',2,'{at.isoformat()}');""")
                if manifest:
                    rows.append(f"INSERT INTO capture_blobs(member_id,blob_key,data,chars) VALUES('m1','{('k' + rid).ljust(64, '0')}','piece {rid}',7);")
        cls.psql("INSERT INTO members(id,name,key_hash,key_prefix,rpm,concurrency_limit) VALUES('m1','Member','h','p',60,4);"
                 + ''.join(rows)
                 + "SELECT count(compress_chunk(c)) FROM show_chunks('request_events', older_than => interval '7 days') c;")

    def snapshot(self):
        return {table: self.psql(f"SET TimeZone='UTC'; SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text),'')) FROM {table} t;")
                for table in ('requests', 'request_details', 'request_events', 'capture_blobs', 'request_assessments')}

    def archive(self, *args, **env):
        return subprocess.run([sys.executable, str(ROOT / 'scripts/archive_old_days.py'), *args], env=dict(self.env, **env),
                              text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def restore(self, *args):
        return subprocess.run([sys.executable, str(ROOT / 'scripts/restore_archived_day.py'), *args], env=self.env,
                              text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def test_round_trip(self):
        original = self.snapshot()
        compressed = self.psql("SELECT count(*) FROM timescaledb_information.chunks WHERE hypertable_name='request_events' AND is_compressed;")
        self.assertGreater(int(compressed), 0, 'old events must sit in compressed chunks')

        dry = self.archive()
        self.assertEqual(dry.returncode, 0, dry.stdout)
        self.assertIn(day_start(41).date().isoformat(), dry.stdout)
        self.assertEqual(self.snapshot(), original, 'a dry run changes nothing')
        self.assertFalse(self.remote.exists(), 'a dry run uploads nothing')

        corrupt = self.archive('--export', FAKE_RCLONE_CORRUPT='request_events')
        self.assertEqual(corrupt.returncode, 1, corrupt.stdout)
        self.assertIn('VERIFICATION FAILED', corrupt.stdout)
        self.assertEqual(self.snapshot(), original, 'a corrupted copy removes nothing')
        self.assertEqual(self.psql("SELECT string_agg(DISTINCT state, ',') FROM archive_days;"), 'exported')

        exported = self.archive('--export')
        self.assertEqual(exported.returncode, 0, exported.stdout)
        self.assertEqual(self.snapshot(), original, '--export removes nothing')
        self.assertEqual(self.psql("SELECT state||':'||count(*) FROM archive_days GROUP BY state ORDER BY state;"),
                         'superseded:2\nverified:2')

        again = self.archive("--export")
        self.assertEqual(again.returncode, 0, again.stdout)
        self.assertIn("0 exported", again.stdout)
        day = day_start(41).date().isoformat()
        dry_restore = self.restore(day)
        self.assertEqual(dry_restore.returncode, 0, dry_restore.stdout)
        self.assertIn("request_details already present: 3", dry_restore.stdout)
        for _ in range(2):
            restored = self.restore(day, "--apply")
            self.assertEqual(restored.returncode, 0, restored.stdout)
            self.assertIn("request_events rows inserted: 0", restored.stdout)
            self.assertEqual(self.snapshot(), original)
        log = Path(self.env['FAKE_RCLONE_LOG']).read_text()
        self.assertNotIn('gdrive:', log)


if __name__ == '__main__':
    unittest.main()
