import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

spec=importlib.util.spec_from_file_location('terminal_setup',Path(__file__).resolve().parents[2]/'frontend/setup/setup-claude.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

@unittest.skipUnless(os.name == 'posix', 'Optional shell launcher is Unix-only')
class SetupTest(unittest.TestCase):
    key='sm_'+'a'*32
    def test_persists_reuses_and_removes_without_touching_personal_login(self):
        with tempfile.TemporaryDirectory() as temp:
            home=Path(temp).resolve();personal=home/'.claude';personal.mkdir();(personal/'settings.json').write_text('{"personal":true}')
            key='sm_'+'a'*32
            launcher=m.configure_profile(home,'https://example.com',key)
            profile=home/'.config/control-usage/claude/settings.json'
            self.assertEqual(stat.S_IMODE(profile.stat().st_mode),0o600)
            config=json.loads(profile.read_text());config['theme']='dark';profile.write_text(json.dumps(config))
            m.configure_profile(home,'https://new.example.com','sm_'+'b'*32)
            config=json.loads(profile.read_text());self.assertEqual(config['theme'],'dark');self.assertEqual(config['env']['ANTHROPIC_BASE_URL'],'https://new.example.com/gateway')
            self.assertNotIn(key,launcher.read_text())
            fake=home/'claude';fake.write_text('#!/bin/sh\n[ -z "$ANTHROPIC_API_KEY" ] && [ -z "$ANTHROPIC_AUTH_TOKEN" ] && [ -f "$CLAUDE_CONFIG_DIR/settings.json" ] && [ "$1" = "--version" ]\n');fake.chmod(0o700)
            for _ in range(2):subprocess.run([str(launcher),'--version'],env={**os.environ,'PATH':str(home)+':'+os.environ['PATH'],'ANTHROPIC_API_KEY':'conflicting','ANTHROPIC_AUTH_TOKEN':'conflicting'},check=True)
            m.remove_profile(home);self.assertFalse(launcher.exists());self.assertNotIn('ANTHROPIC_AUTH_TOKEN',json.loads(profile.read_text())['env'])
            self.assertEqual((personal/'settings.json').read_text(),'{"personal":true}')
    def test_separate_profile_adds_compaction_without_replacing_user_values(self):
        with tempfile.TemporaryDirectory() as temp:
            home=Path(temp).resolve();profile=home/'.config/control-usage/claude';profile.mkdir(parents=True)
            settings=profile/'settings.json';settings.write_text(json.dumps({'env':{'CLAUDE_CODE_AUTO_COMPACT_WINDOW':'120000'}}))
            m.configure_profile(home,'https://example.com',self.key)
            env=json.loads(settings.read_text())['env']
            self.assertEqual(env['CLAUDE_CODE_AUTO_COMPACT_WINDOW'],'120000')
            self.assertNotIn('CLAUDE_CODE_DISABLE_1M_CONTEXT',env)
            m.configure_profile(home,'https://example.com','sm_'+'b'*32)
            self.assertEqual(json.loads(settings.read_text())['env']['CLAUDE_CODE_AUTO_COMPACT_WINDOW'],'120000')
            m.remove_profile(home)
            env=json.loads(settings.read_text())['env']
            self.assertEqual(env['CLAUDE_CODE_AUTO_COMPACT_WINDOW'],'120000')
            self.assertFalse((home/'.config/control-usage/separate-profile-added.json').exists())
    def test_separate_profile_undo_keeps_a_later_user_edit(self):
        with tempfile.TemporaryDirectory() as temp:
            home=Path(temp).resolve()
            m.configure_profile(home,'https://example.com',self.key)
            settings=home/'.config/control-usage/claude/settings.json'
            data=json.loads(settings.read_text())
            self.assertEqual(data['env']['CLAUDE_CODE_AUTO_COMPACT_WINDOW'],'800000')
            data['env']['CLAUDE_CODE_AUTO_COMPACT_WINDOW']='700000';settings.write_text(json.dumps(data))
            m.remove_profile(home)
            self.assertEqual(json.loads(settings.read_text())['env']['CLAUDE_CODE_AUTO_COMPACT_WINDOW'],'700000')
        with tempfile.TemporaryDirectory() as temp:
            home=Path(temp).resolve()
            m.configure_profile(home,'https://example.com',self.key)
            m.remove_profile(home)
            self.assertNotIn('CLAUDE_CODE_AUTO_COMPACT_WINDOW',json.loads((home/'.config/control-usage/claude/settings.json').read_text())['env'])
    def test_rejects_unowned_launcher_and_symlink_without_writing_key(self):
        with tempfile.TemporaryDirectory() as temp:
            home=Path(temp).resolve();binary=home/'.local/bin';binary.mkdir(parents=True);(binary/'claude-work').write_text('user script')
            with self.assertRaises(ValueError):m.configure_profile(home,'https://example.com','sm_'+'a'*32)
            self.assertFalse((home/'.config/control-usage/claude/settings.json').exists())
            (binary/'claude-work').unlink();(home/'.config/control-usage/claude/settings.json').symlink_to(home/'target')
            with self.assertRaises(ValueError):m.configure_profile(home,'https://example.com','sm_'+'a'*32)
            self.assertFalse((home/'target').exists())
    def test_rejects_invalid_origin_and_upstream_credentials(self):
        for url in ['http://example.com','https://user:pass@example.com','https://example.com/gateway','https://example.com?x=1']:
            with self.assertRaises(ValueError):m.origin(url)
        with self.assertRaises(ValueError):m.configure_profile(Path('/unused'),'https://example.com','upstream-token')

class DirectSetupTest(unittest.TestCase):
    key = 'sm_' + 'a' * 32

    def test_default_merges_rotates_and_undo_restores_first_values(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            folder = home / '.claude'; folder.mkdir()
            settings = folder / 'settings.json'
            original = {'permissions': {'allow': ['Read']}, 'hooks': {'Stop': []},
                        'env': {'ANTHROPIC_API_KEY': 'prior-private-key', 'OTHER': 'keep',
                                'CLAUDE_CODE_USE_BEDROCK': '1'}}
            settings.write_text(json.dumps(original))
            credential = folder / '.credentials.json'; credential.write_text('do not read or alter')
            m.configure(home, 'https://example.com', self.key)
            backup = home / '.config/control-usage/direct-setup-backup.json'
            self.assertEqual(json.loads(backup.read_text())['original'], original)
            for private in (settings, backup):
                if os.name == 'posix':
                    self.assertEqual(stat.S_IMODE(private.stat().st_mode), 0o600)
                else:
                    self.assert_private_acl(private)
            data = json.loads(settings.read_text())
            self.assertEqual(data['hooks'], original['hooks'])
            self.assertEqual(data['permissions'], original['permissions'])
            self.assertEqual(data['env']['ANTHROPIC_API_KEY'], '')
            data['theme'] = 'dark'; settings.write_text(json.dumps(data))
            m.configure(home, 'https://new.example.com', 'sm_' + 'b' * 32)
            self.assertEqual(json.loads(backup.read_text())['original'], original)
            self.assertEqual(json.loads(settings.read_text())['env']['ANTHROPIC_BASE_URL'], 'https://new.example.com/gateway')
            self.assertEqual(m.remove(home), [])
            self.assertEqual(json.loads(settings.read_text()), {**original, 'theme': 'dark'})
            self.assertFalse(backup.exists())
            self.assertEqual(credential.read_text(), 'do not read or alter')
            self.assertFalse((home / '.local/bin/claude-work').exists())
            m.remove(home)  # idempotent

    def test_managed_settings_file_matches_installer_values(self):
        path = Path(__file__).resolve().parents[2] / 'deploy/claude-code-managed-settings.json'
        self.assertEqual(json.loads(path.read_text()), {'env': m.COMPACTION})

    def test_compaction_settings_are_added_and_undone(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve(); folder = home / '.claude'; folder.mkdir()
            settings = folder / 'settings.json'; settings.write_text('{"model":"keep"}')
            m.configure(home, 'https://example.com', self.key)
            env = json.loads(settings.read_text())['env']
            self.assertEqual(env['CLAUDE_CODE_AUTO_COMPACT_WINDOW'], '800000')
            self.assertNotIn('CLAUDE_CODE_DISABLE_1M_CONTEXT', env)
            m.configure(home, 'https://new.example.com', 'sm_' + 'b' * 32)  # rotation keeps ownership
            self.assertEqual(m.remove(home), [])
            self.assertEqual(json.loads(settings.read_text()), {'model': 'keep'})

    def test_compaction_never_replaces_a_users_own_value(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve(); folder = home / '.claude'; folder.mkdir()
            settings = folder / 'settings.json'
            original = {'env': {'CLAUDE_CODE_AUTO_COMPACT_WINDOW': '600000'}}
            settings.write_text(json.dumps(original))
            for key in (self.key, 'sm_' + 'b' * 32):
                m.configure(home, 'https://example.com', key)
                env = json.loads(settings.read_text())['env']
                self.assertEqual(env['CLAUDE_CODE_AUTO_COMPACT_WINDOW'], '600000')
            self.assertEqual(m.remove(home), [])
            self.assertEqual(json.loads(settings.read_text()), original)

    def test_undo_keeps_a_later_edit_to_an_added_compaction_value(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            settings = m.configure(home, 'https://example.com', self.key)
            data = json.loads(settings.read_text())
            data['env']['CLAUDE_CODE_AUTO_COMPACT_WINDOW'] = '700000'; settings.write_text(json.dumps(data))
            m.configure(home, 'https://example.com', 'sm_' + 'b' * 32)  # a later run keeps the user's edit
            self.assertEqual(json.loads(settings.read_text())['env']['CLAUDE_CODE_AUTO_COMPACT_WINDOW'], '700000')
            self.assertEqual(m.remove(home), ['CLAUDE_CODE_AUTO_COMPACT_WINDOW'])
            self.assertEqual(json.loads(settings.read_text()), {'env': {'CLAUDE_CODE_AUTO_COMPACT_WINDOW': '700000'}})

    def test_backup_from_earlier_installer_upgrades_and_undoes(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            settings = m.configure(home, 'https://example.com', self.key)
            # Recreate the state an installer without compaction settings left behind.
            backup = home / '.config/control-usage/direct-setup-backup.json'
            state = json.loads(backup.read_text()); state.pop('added'); state.pop('added_previous')
            backup.write_text(json.dumps(state))
            data = json.loads(settings.read_text())
            # Without a record, even a value equal to the installer's belongs to the user.
            self.assertEqual(data['env']['CLAUDE_CODE_AUTO_COMPACT_WINDOW'], '800000')
            self.assertEqual(m.remove(home), [])
            self.assertEqual(json.loads(settings.read_text()), {'env': {'CLAUDE_CODE_AUTO_COMPACT_WINDOW': '800000'}})
            settings.write_text(json.dumps(data))
            m.configure(home, 'https://example.com', self.key)
            backup.write_text(json.dumps({**json.loads(backup.read_text()), 'added': {'OTHER': 'x'}}))
            with self.assertRaises(ValueError): m.remove(home)

    def test_undo_preserves_later_managed_edits_and_unrelated_settings(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            settings = m.configure(home, 'https://example.com', self.key)
            data = json.loads(settings.read_text())
            data['env']['ANTHROPIC_AUTH_TOKEN'] = 'user replacement'
            data['model'] = 'personal model'
            settings.write_text(json.dumps(data))
            self.assertEqual(m.remove(home), ['ANTHROPIC_AUTH_TOKEN'])
            self.assertEqual(json.loads(settings.read_text()), {'model': 'personal model', 'env': {'ANTHROPIC_AUTH_TOKEN': 'user replacement'}})

    def test_new_settings_undo_and_interrupted_reinstall(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            settings = m.configure(home, 'https://example.com', self.key)
            original_atomic = m.atomic
            def interrupt(path, content, mode):
                if path == settings: raise OSError('simulated interruption')
                return original_atomic(path, content, mode)
            with patch.object(m, 'atomic', side_effect=interrupt):
                with self.assertRaises(OSError):
                    m.configure(home, 'https://new.example.com', 'sm_' + 'b' * 32)
            m.remove(home)
            self.assertEqual(json.loads(settings.read_text()), {})

    def test_unsafe_or_invalid_settings_are_not_replaced(self):
        for kind in (('malformed', 'invalid-env') if os.name == 'nt' else ('symlink', 'malformed', 'invalid-env', 'backup-link')):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as temp:
                home = Path(temp).resolve(); folder = home / '.claude'; folder.mkdir()
                settings = folder / 'settings.json'
                if kind == 'symlink': settings.symlink_to(home / 'target')
                else: settings.write_text('{broken' if kind == 'malformed' else '{"env":[]}' if kind == 'invalid-env' else '{}')
                if kind == 'backup-link':
                    state = home / '.config/control-usage'; state.mkdir(parents=True)
                    (state / 'direct-setup-backup.json').symlink_to(home / 'target')
                before = settings.read_text() if settings.exists() else None
                with self.assertRaises(ValueError): m.configure(home, 'https://example.com', self.key)
                self.assertFalse((home / 'target').exists())
                if before is not None: self.assertEqual(settings.read_text(), before)

    def test_custom_config_directory_stops_before_prompt(self):
        result = subprocess.run([sys.executable, str(Path(m.__file__)), '--url', 'https://example.com'],
                                env={**os.environ, 'CLAUDE_CONFIG_DIR': '/other/profile'},
                                stdin=subprocess.DEVNULL, capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('CLAUDE_CONFIG_DIR is set', result.stdout)
        self.assertNotIn('member key (hidden)', result.stderr)

    def test_permissions_failure_is_reported_before_key_prompt(self):
        from unittest.mock import patch
        with patch.object(sys, 'argv', ['setup', '--url', 'https://example.com']), \
                patch.dict(os.environ, {'CLAUDE_CONFIG_DIR': ''}), \
                patch.object(m, 'direct_files', side_effect=ValueError('fixture permissions denied')), \
                patch.object(m, 'getpass') as prompt, patch('builtins.print') as output:
            with self.assertRaises(SystemExit) as failure: m.main()
            self.assertEqual(failure.exception.code, 1)
            prompt.assert_not_called()
            output.assert_called_once_with('Setup failed: fixture permissions denied')

    def assert_private_acl(self, path):
        script = r"""
$ErrorActionPreference = 'Stop'
$acl = Get-Acl -LiteralPath $env:CONTROL_USAGE_TEST_PATH
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if (-not $acl.AreAccessRulesProtected) { throw 'inherited' }
if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid) { throw 'wrong owner' }
$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
if ($rules.Count -ne 2) { throw 'rule count' }
foreach ($rule in $rules) {
 if ($rule.IdentityReference.Value -notin @($sid, 'S-1-5-18') -or $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl') { throw 'unsafe rule' }
}
"""
        subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script],
                       env={**os.environ, 'CONTROL_USAGE_TEST_PATH': str(path),
                            'PSModulePath': str(Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/Modules')}, check=True,
                       capture_output=True, timeout=30)

    def test_unicode_settings_and_bom(self):
        with tempfile.TemporaryDirectory(prefix='control usage ') as temp:
            home = Path(temp).resolve() / 'équipe'; home.mkdir()
            folder = home / '.claude'; folder.mkdir()
            settings = folder / 'settings.json'
            settings.write_text(json.dumps({'language': '日本語'}, ensure_ascii=False), encoding='utf-8-sig')
            m.configure(home, 'https://example.com', self.key)
            self.assertEqual(json.loads(settings.read_text(encoding='utf-8'))['language'], '日本語')
            m.remove(home)
            self.assertEqual(json.loads(settings.read_text(encoding='utf-8')), {'language': '日本語'})

    @unittest.skipUnless(os.name == 'nt', 'Native Windows junction check')
    def test_windows_junction_is_rejected_before_writing(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve(); target = home / 'target'; target.mkdir()
            link = home / '.claude'
            subprocess.run(['cmd.exe', '/c', 'mklink', '/J', str(link), str(target)], check=True, capture_output=True)
            try:
                with self.assertRaises(ValueError): m.configure(home, 'https://example.com', self.key)
                self.assertEqual(list(target.iterdir()), [])
            finally:
                link.rmdir()

    def test_concurrent_setup_retains_first_backup(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve(); folder = home / '.claude'; folder.mkdir()
            (folder / 'settings.json').write_text('{"model":"keep"}')
            code = "import importlib.util,os;from pathlib import Path;s=importlib.util.spec_from_file_location('setup',os.environ['SETUP_SCRIPT']);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);m.configure(Path(os.environ['SETUP_TEST_HOME']),os.environ['SETUP_TEST_URL'],'sm_'+'a'*32)"
            processes = []
            try:
                for origin in ('https://one.example.com', 'https://two.example.com'):
                    processes.append(subprocess.Popen([sys.executable, '-c', code], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                        env={**os.environ, 'SETUP_SCRIPT': m.__file__, 'SETUP_TEST_HOME': str(home), 'SETUP_TEST_URL': origin}))
                for process in processes:
                    output = process.communicate(timeout=120)
                    self.assertEqual(process.returncode, 0, output)
                state = json.loads((home / '.config/control-usage/direct-setup-backup.json').read_text())
                self.assertEqual(state['original'], {'model': 'keep'})
                m.remove(home)
                self.assertEqual(json.loads((folder / 'settings.json').read_text()), {'model': 'keep'})
            finally:
                for process in processes:
                    if process.poll() is None: process.kill(); process.communicate()

    @unittest.skipUnless(os.name == 'nt', 'Native Windows ACL diagnostics on an empty fixture')
    def test_windows_private_directory(self):
        from unittest.mock import patch
        original_run = subprocess.run
        def fixture_run(*args, **kwargs):
            kwargs.update(stderr=subprocess.PIPE, text=True)
            try: return original_run(*args, **kwargs)
            except subprocess.CalledProcessError as error:
                # This test only touches an empty temporary directory: no keys or settings.
                raise AssertionError(error.stderr) from None
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp).resolve() / 'private'
            with patch.object(m.subprocess, 'run', side_effect=fixture_run):
                m.secure_directory(folder)
                m.atomic(folder / 'empty-fixture', '', 0o600)
                m.secure_directory(folder)
                m.windows_access(folder / 'empty-fixture', private=True)
            self.assert_private_acl(folder)

    @unittest.skipUnless(os.name == 'nt' and os.environ.get('CONTROL_USAGE_ADMIN_OWNED_HOME'), 'CI-created administrator-owned fixture for a normal user')
    def test_normal_user_repairs_prior_admin_setup_without_losing_settings(self):
        home = Path(os.environ['CONTROL_USAGE_ADMIN_OWNED_HOME'])
        settings = home / '.claude/settings.json'
        original = json.loads(settings.read_text())
        expected = 'S-1-5-32-544'
        def owner(path):
            result = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
                '(Get-Acl -LiteralPath $env:CONTROL_USAGE_TEST_PATH).GetOwner([System.Security.Principal.SecurityIdentifier]).Value'],
                env={**os.environ, 'CONTROL_USAGE_TEST_PATH': str(path)}, capture_output=True, text=True, check=True)
            return result.stdout.strip()
        state = home / '.config/control-usage'
        for path in (settings.parent, settings, state, state / 'direct-setup.lock'):
            self.assertEqual(owner(path), expected)
        m.configure(home, 'https://example.com', self.key)
        for path in (settings.parent, settings, state, state / 'direct-setup.lock', state / 'direct-setup-backup.json'):
            self.assert_private_acl(path)
        env = json.loads(settings.read_text())['env']
        self.assertEqual({name: env[name] for name in m.COMPACTION}, m.COMPACTION)
        m.configure(home, 'https://new.example.com', 'sm_' + 'b' * 32)
        m.remove(home)
        self.assertEqual(json.loads(settings.read_text()), original)
        self.assertEqual((home / '.claude/.credentials.json').read_text(), 'untouched fixture')

    @unittest.skipUnless(os.name == 'nt' and os.environ.get('CONTROL_USAGE_ELEVATED_TEST') == '1', 'Elevated CI fixture ownership checks')
    def test_administrator_owner_is_normalized_but_other_owner_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp).resolve() / 'private'; folder.mkdir()
            subprocess.run(['icacls.exe', str(folder), '/setowner', '*S-1-5-32-544'], check=True, capture_output=True)
            m.secure_directory(folder)
            self.assert_private_acl(folder)
            target = folder / 'foreign-owner.json'; target.write_text('{"keep":true}')
            # LOCAL SERVICE is a distinct identity, never an accepted personal owner.
            subprocess.run(['icacls.exe', str(target), '/setowner', '*S-1-5-19'], check=True, capture_output=True)
            with self.assertRaisesRegex(ValueError, 'another Windows account'):
                m.atomic(target, '{"replacement":true}', 0o600)
            self.assertEqual(target.read_text(), '{"keep":true}')
