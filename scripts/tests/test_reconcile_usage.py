import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import reconcile_usage

ROOT = Path(__file__).resolve().parents[2]
IMAGE = 'sha256:' + 'a' * 64
SHA = 'b' * 40
ID = '0f8fad5b-d9cb-469f-a165-70867728950e'


class ReconcileUsageTest(unittest.TestCase):
    def run_main(self, argv, manifest=None, ids_text=None):
        manifest = manifest or {'phase': 'stable', 'active': 'green',
                                'slots': {'green': {'image': IMAGE, 'sha': SHA}}}
        with tempfile.TemporaryDirectory() as temp:
            state = Path(temp)
            (state / 'release.json').write_text(json.dumps(manifest))
            if ids_text is not None:
                (state / 'ids.log').write_text(ids_text)
                argv = [a.replace('IDS', str(state / 'ids.log')) for a in argv]
            with mock.patch.object(reconcile_usage.deploy, 'STATE', state), \
                    mock.patch.object(reconcile_usage.deploy, 'release_env', return_value={'K': 'V'}), \
                    mock.patch.object(reconcile_usage.deploy, 'compose') as compose:
                reconcile_usage.main(argv)
                return compose

    def test_dry_run_is_the_default_and_pipes_the_ids_file(self):
        log = 'ERROR Final audit write failed for request ' + ID + '; reconciliation required\n'
        compose = self.run_main(['--ids-file', 'IDS'], ids_text=log)
        args, env = compose.call_args.args
        self.assertEqual(['run', '--rm', '--no-deps', '-T', 'usage-reconcile', '--ids-file', '-'], args)
        self.assertNotIn('--apply', args)
        self.assertEqual(IMAGE, env['RECONCILE_IMAGE'])
        self.assertEqual(log, compose.call_args.kwargs['input'])

    def test_apply_and_explicit_ids(self):
        compose = self.run_main(['--apply', '--request-id', ID])
        args, _ = compose.call_args.args
        self.assertEqual(['run', '--rm', '--no-deps', '-T', 'usage-reconcile', '--apply', '--request-id', ID], args)
        self.assertIsNone(compose.call_args.kwargs['input'])

    def test_requires_ids(self):
        with self.assertRaises(SystemExit):
            self.run_main([])

    def test_refuses_an_unknown_serving_slot(self):
        with self.assertRaises(RuntimeError):
            self.run_main(['--request-id', ID], manifest={'active': 'none', 'slots': {}})

    def test_compose_service_runs_the_java_tool_with_the_release_image(self):
        compose = (ROOT / 'compose.bluegreen.yaml').read_text()
        block = compose.split('  usage-reconcile:\n', 1)[1].split('\nsecrets:', 1)[0]
        self.assertIn('${RECONCILE_IMAGE:-control-usage-unconfigured}', block)
        self.assertIn('-Dloader.main=' + reconcile_usage.MAIN, block)
        self.assertIn('profiles: [reconcile]', block)
        self.assertNotIn('restart:', block)
        self.assertTrue((ROOT / 'src/main/java' / (reconcile_usage.MAIN.replace('.', '/') + '.java')).exists())

    def test_sudo_keeps_the_image_variable(self):
        calls = []
        with mock.patch.dict(reconcile_usage.deploy.os.environ, {'CONTROL_USAGE_DOCKER_SUDO': '1'}), \
                mock.patch.object(reconcile_usage.deploy.subprocess, 'run', side_effect=lambda args, **kw: calls.append(args)):
            reconcile_usage.deploy.run(['docker', 'compose', 'run'])
        preserved = [a for a in calls[0] if a.startswith('--preserve-env=')][0]
        self.assertIn('RECONCILE_IMAGE', preserved.split('=', 1)[1].split(','))

    def test_migration_is_additive(self):
        sql = (ROOT / 'deploy/migrations/V022__request_reconciliations.sql').read_text()
        self.assertIn('CREATE TABLE IF NOT EXISTS request_reconciliations', sql)
        self.assertIsNone(re.search(r'\b(DROP|DELETE|TRUNCATE|UPDATE)\b', sql, re.I))


if __name__ == '__main__':
    unittest.main()
