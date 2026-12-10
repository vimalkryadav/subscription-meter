import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import maintain_audit

ROOT=Path(__file__).resolve().parents[2]


class AuditMaintenanceScheduleTest(unittest.TestCase):
    def test_timer_runs_every_fifteen_minutes_and_catches_up(self):
        timer=(ROOT/'deploy/control-usage-audit-maintenance.timer').read_text()
        self.assertIn('\nOnCalendar=*:0/15\n',timer)
        self.assertEqual(len(re.findall(r'^OnCalendar=',timer,re.M)),1)
        self.assertIn('\nPersistent=true\n',timer)
        delay=int(re.search(r'^RandomizedDelaySec=(\d+)$',timer,re.M).group(1))
        self.assertLess(delay,15*60)  # jitter must not swallow a whole interval

    def test_kept_history_matches_the_worker(self):
        source=(ROOT/'src/main/java/dev/subscriptionmeter/messaging/AuditCommittedPruner.java').read_text()
        hours=int(re.search(r'SCHEDULED_HISTORY=Duration\.ofHours\((\d+)\)',source).group(1))
        self.assertEqual(maintain_audit.KEPT_HISTORY_HOURS,hours)
        self.assertEqual(hours,3)
        worker=(ROOT/'src/main/java/dev/subscriptionmeter/messaging/AuditWorkerMain.java').read_text()
        self.assertIn('AuditCommittedPruner.SCHEDULED_HISTORY',worker)
        self.assertNotIn('Duration.ofDays(1)',worker)
        service=(ROOT/'deploy/control-usage-audit-maintenance.service').read_text()
        self.assertIn('older than '+str(hours)+' hours',service)


class AuditMaintenanceRunTest(unittest.TestCase):
    def run_main(self,manifest,pressure=False,api=None):
        with tempfile.TemporaryDirectory() as temp:
            state=Path(temp)
            (state/'release.json').write_text(json.dumps(manifest))
            with patch.object(maintain_audit.deploy,'STATE',state), \
                    patch.object(maintain_audit.deploy,'release_env',return_value={'K':'V'}), \
                    patch.object(maintain_audit.deploy,'verify_shared_audit') as verify, \
                    patch.object(maintain_audit.deploy,'api',return_value=api or {}), \
                    patch.object(maintain_audit.deploy,'compose') as compose:
                maintain_audit.main(pressure=pressure)
                return verify,compose

    def test_scheduled_run_uses_the_history_keeping_committed_prune(self):
        verify,compose=self.run_main({'phase':'stable','active':'blue','audit':{'transport':'kafka'}})
        verify.assert_called_once()
        compose.assert_called_once_with(['run','--rm','--no-deps','audit-group-init','--prune-committed'],{'K':'V'},True)

    def test_a_release_left_draining_is_still_pruned(self):
        _,compose=self.run_main({'phase':'draining','active':'blue','audit':{'transport':'kafka'}})
        compose.assert_called_once_with(['run','--rm','--no-deps','audit-group-init','--prune-committed'],{'K':'V'},True)

    def test_unstable_or_non_kafka_deployment_is_skipped(self):
        for manifest in ({'phase':'switching','audit':{'transport':'kafka'}},{'phase':'preparing','audit':{'transport':'kafka'}},{'phase':'stable','audit':{'transport':'jdbc'}}):
            _,compose=self.run_main(manifest)
            compose.assert_not_called()

    def test_pressure_prune_requires_a_live_rejection(self):
        with self.assertRaises(RuntimeError):
            self.run_main({'phase':'stable','active':'blue','audit':{'transport':'kafka'}},pressure=True,api={'auditReady':True})


if __name__=='__main__':unittest.main()
