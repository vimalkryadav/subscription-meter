import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import deploy_browser_relay as relay

IMAGE = "ghcr.io/vimalkryadav/control-usage@sha256:" + "a" * 64
OLD = "ghcr.io/vimalkryadav/control-usage@sha256:" + "b" * 64
SHA, OLD_SHA = "1" * 40, "2" * 40


class DeployBrowserRelayTest(unittest.TestCase):
    def setUp(self):
        self.state = Path(tempfile.mkdtemp())
        self.write({"phase": "stable", "active": "blue", "slots": {"blue": {"image": IMAGE, "sha": SHA}},
                    "browser_relay": {"image": OLD, "sha": OLD_SHA}})
        self.patches = [mock.patch.object(relay.bg, "STATE", self.state), mock.patch.object(relay.bg, "prepare_image")]
        for p in self.patches: p.start()
        self.started = []

    def tearDown(self):
        for p in self.patches: p.stop()

    def write(self, manifest):
        (self.state / "release.json").write_text(json.dumps(manifest))

    def manifest(self):
        return json.loads((self.state / "release.json").read_text())

    def run_deploy(self, healths, changed=True, previous=OLD):
        states = iter(healths)
        with mock.patch.object(relay, "running_image", return_value=previous), \
             mock.patch.object(relay, "health", side_effect=lambda env: next(states)), \
             mock.patch.object(relay, "changed", return_value=changed), \
             mock.patch.object(relay, "start", side_effect=lambda image, env: self.started.append(image)):
            return relay.deploy(IMAGE, SHA, timeout=5, sleep=lambda s: None)

    def test_an_unchanged_healthy_relay_is_left_running(self):
        self.assertEqual(self.run_deploy(["healthy"], changed=False), "unchanged")
        self.assertEqual(self.started, [])
        self.assertEqual(self.manifest()["browser_relay"]["sha"], OLD_SHA)

    def test_changed_code_is_deployed_and_recorded(self):
        self.assertEqual(self.run_deploy(["healthy", "healthy"]), "deployed")
        self.assertEqual(self.started, [IMAGE])
        self.assertEqual(self.manifest()["browser_relay"], {"image": IMAGE, "sha": SHA})

    def test_an_unhealthy_relay_is_restored_to_the_previous_image(self):
        with self.assertRaisesRegex(RuntimeError, "previous image restored"):
            self.run_deploy(["healthy", "unhealthy", "healthy"])
        self.assertEqual(self.started, [IMAGE, OLD])
        self.assertEqual(self.manifest()["browser_relay"]["sha"], OLD_SHA)

    def test_a_missing_relay_is_started_even_without_changes(self):
        self.assertEqual(self.run_deploy(["healthy"], changed=False, previous=None), "deployed")
        self.assertEqual(self.started, [IMAGE])

    def test_only_the_active_release_can_be_deployed(self):
        self.write({"phase": "stable", "active": "blue", "slots": {"blue": {"image": OLD, "sha": OLD_SHA}}})
        with self.assertRaisesRegex(RuntimeError, "active release"):
            self.run_deploy(["healthy"])

    def test_waits_for_a_stable_release(self):
        self.write({"phase": "switching", "active": "blue", "slots": {"blue": {"image": IMAGE, "sha": SHA}}})
        with self.assertRaisesRegex(RuntimeError, "stable"):
            self.run_deploy(["healthy"])


class SudoEnvironmentTest(unittest.TestCase):
    def test_sudo_keeps_the_relay_image_variable(self):
        calls = []
        with mock.patch.dict(relay.bg.os.environ, {"CONTROL_USAGE_DOCKER_SUDO": "1"}), \
             mock.patch.object(relay.bg.subprocess, "run", side_effect=lambda args, **kw: calls.append(args)):
            relay.bg.run(["docker", "compose", "up"])
        preserved = [a for a in calls[0] if a.startswith("--preserve-env=")][0]
        self.assertIn("BROWSER_RELAY_IMAGE", preserved.split("=", 1)[1].split(","))


if __name__ == "__main__":
    unittest.main()
