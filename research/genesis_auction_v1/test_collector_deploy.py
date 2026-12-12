"""Offline tests for the collector's status readback and its deployment files. No systemd needed."""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

import collector_status as CS
from auction import HOUR

HERE = os.path.dirname(os.path.abspath(__file__))
DEPLOY = os.path.join(HERE, "collector", "deploy")
H0 = 1_765_447_200_000  # 2025-12-11T10:00:00Z


def node_ok():
    node = shutil.which("node")
    if not node:
        return False
    out = subprocess.run([node, "-p", "process.versions.node.split('.')[0]"], capture_output=True, text=True)
    return out.returncode == 0 and int(out.stdout.strip() or 0) >= 22


@unittest.skipUnless(node_ok(), "Node 22+ required")
class StatusReadback(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        subprocess.run(["node", os.path.join(HERE, "collector", "fixture.mjs"), self.dir.name, str(H0)], check=True)

    def tearDown(self):
        self.dir.cleanup()

    def test_healthy_archive_reports_verified_hours_and_rechecks_by_hash(self):
        s = CS.summarize(self.dir.name, now_ms=H0 + 3 * HOUR + 10 * 60_000)
        btc = s["coins"]["BTC"]
        self.assertTrue(s["healthy"], json.dumps(s))
        self.assertEqual(btc["verified_hours"], 2)
        self.assertTrue(btc["recheck"]["ok"])
        self.assertEqual(btc["recheck"]["hours"], 2)
        self.assertGreater(btc["trade_lines"], 10)

    def test_stale_archive_is_not_healthy(self):
        s = CS.summarize(self.dir.name, now_ms=H0 + 9 * HOUR)
        self.assertFalse(s["healthy"])

    def test_tampering_is_caught_by_the_recheck(self):
        path = os.path.join(self.dir.name, "trades", "BTC")
        newest = sorted(os.listdir(path))[-2]   # last fully attested hour
        with open(os.path.join(path, newest), "a") as f:
            pass
        with open(os.path.join(path, newest)) as f:
            text = f.read()
        with open(os.path.join(path, newest), "w") as f:
            f.write(text.replace('"size":"0.5"', '"size":"9.5"', 1))
        s = CS.summarize(self.dir.name, now_ms=H0 + 3 * HOUR + 10 * 60_000)
        self.assertFalse(s["coins"]["BTC"]["recheck"]["ok"])
        self.assertFalse(s["healthy"])

    def test_cli_prints_status_and_exit_code(self):
        out = subprocess.run([sys.executable, os.path.join(HERE, "collector_status.py"), self.dir.name],
                             capture_output=True, text=True)
        self.assertIn("COLLECTOR_STATUS=", out.stdout)
        self.assertIn(out.returncode, (0, 1))      # real clock: the fixture archive is old, so NOT_HEALTHY
        self.assertEqual(subprocess.run([sys.executable, os.path.join(HERE, "collector_status.py")],
                                        capture_output=True).returncode, 2)

    def test_empty_archive_is_not_healthy(self):
        with tempfile.TemporaryDirectory() as empty:
            self.assertFalse(CS.summarize(empty)["healthy"])


class DeploymentFiles(unittest.TestCase):
    def read(self, name):
        with open(os.path.join(DEPLOY, name)) as f:
            return f.read()

    def test_service_is_sandboxed_and_bounded(self):
        unit = self.read("genesis-trade-collector.service")
        for line in ("DynamicUser=yes", "StateDirectory=genesis-trade-collector", "ProtectSystem=strict",
                     "ProtectHome=yes", "NoNewPrivileges=yes", "PrivateDevices=yes", "CapabilityBoundingSet=",
                     "MemoryMax=256M", "CPUQuota=20%", "Restart=always"):
            self.assertIn(line, unit)
        self.assertNotRegex(unit, r"(?im)^\s*(User|Group)=root")
        self.assertNotRegex(unit, r"(?i)(secret|token|password|api[_-]?key|private[_-]?key)")
        self.assertNotRegex(unit, r"(?m)^ReadWritePaths=")   # the state directory is the only writable path
        self.assertIn("--out /var/lib/genesis-trade-collector", unit)
        self.assertIn("/opt/genesis-trade-collector/collector/run.mjs", unit)

    def test_installer_is_dry_run_by_default_and_checkpoints(self):
        sh = self.read("install.sh")
        self.assertIn('APPLY=0; [ "${1:-}" = "--apply" ] && APPLY=1', sh)
        self.assertRegex(sh, r'if \[ "\$APPLY" = 0 \]; then[\s\S]*?exit 0')
        self.assertIn("CHECKPOINT=", sh)
        self.assertIn("engine service states changed", sh)
        self.assertIn("INSTALL=PASS", sh)
        self.assertNotRegex(sh, r"(?i)(secret|token|password|api[_-]?key)")
        # every file the unit and status tool need is copied
        files = re.search(r"FILES=\(([^)]*)\)", sh).group(1).split()
        for need in ("collector/core.mjs", "collector/run.mjs", "archive.py", "auction.py", "collector_status.py"):
            self.assertIn(need, files)
        for f in files:
            self.assertTrue(os.path.isfile(os.path.join(HERE, f)), f)

    def test_installer_dry_run_changes_nothing_without_root(self):
        if os.geteuid() == 0:
            self.skipTest("running as root; the non-root refusal path cannot be exercised")
        out = subprocess.run(["bash", os.path.join(DEPLOY, "install.sh")], capture_output=True, text=True)
        self.assertEqual(out.returncode, 1)
        self.assertIn("run as root", out.stdout)


if __name__ == "__main__":
    unittest.main()
