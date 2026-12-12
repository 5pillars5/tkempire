"""Cross-language check: files written by the Node collector core load in the Python archive loader
and build a qualified profile. Skipped when Node 22+ is not available. Synthetic session only."""
import os
import shutil
import subprocess
import tempfile
import unittest

import auction as A
from archive import load_window
from auction import HOUR

H0 = 1_765_447_200_000  # 2025-12-11T10:00:00Z
HERE = os.path.dirname(os.path.abspath(__file__))


def node_ok():
    node = shutil.which("node")
    if not node:
        return False
    out = subprocess.run([node, "-p", "process.versions.node.split('.')[0]"], capture_output=True, text=True)
    return out.returncode == 0 and int(out.stdout.strip() or 0) >= 22


@unittest.skipUnless(node_ok(), "Node 22+ required")
class EndToEnd(unittest.TestCase):
    def test_collector_files_load_point_in_time_and_build_a_profile(self):
        with tempfile.TemporaryDirectory() as root:
            subprocess.run(["node", os.path.join(HERE, "collector", "fixture.mjs"), root, str(H0)], check=True)
            start, end = H0 + HOUR, H0 + 3 * HOUR      # the first full live hours
            asof = end + 10 * 60_000
            trades, cov = load_window(root, "BTC", start, end, asof)
            self.assertTrue(cov.verified)
            self.assertGreater(len(trades), 10)
            self.assertTrue(all(t.received_ms >= t.event_ms for t in trades))
            p = A.build_profile(trades, cov, start, end, asof, "1")
            self.assertEqual(p.trade_count, len(trades))
            # the hour the collector started in was never attested, so it cannot be used
            with self.assertRaises(A.Unqualified):
                load_window(root, "BTC", H0, end, asof)
            # no wallet identifiers anywhere in the archive
            for dirpath, _, files in os.walk(root):
                for name in files:
                    with open(os.path.join(dirpath, name)) as f:
                        text = f.read()
                    self.assertNotIn("users", text)
                    self.assertNotIn("0xa", text)


if __name__ == "__main__":
    unittest.main()
