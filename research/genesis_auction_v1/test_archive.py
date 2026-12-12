"""Offline tests for the point-in-time archive loader. Synthetic files only."""
import hashlib
import json
import os
import tempfile
import unittest
from decimal import Decimal

import auction as A
from archive import hour_key, load_window
from auction import HOUR, Unqualified

H0 = 1_765_447_200_000  # 2025-12-11T10:00:00Z


def trade_line(t, tid, px="100.5", sz="0.25", asset="BTC"):
    return json.dumps({"venue": "hyperliquid", "asset": asset, "event_ms": t, "received_ms": t + 40,
                       "tid": tid, "price": px, "size": sz})


class ArchiveLoader(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = self.dir.name

    def tearDown(self):
        self.dir.cleanup()

    def write_hour(self, h, lines, verified=True, gaps=(), known=None, asset="BTC", extra=()):
        key = hour_key(h)
        os.makedirs(os.path.join(self.root, "trades", asset), exist_ok=True)
        os.makedirs(os.path.join(self.root, "attestations", asset), exist_ok=True)
        body = "".join(ln + "\n" for ln in lines)
        with open(os.path.join(self.root, "trades", asset, key + ".jsonl"), "w") as f:
            f.write(body + "".join(ln + "\n" for ln in extra))
        sha = hashlib.sha256(body.encode()).hexdigest()
        att = {"venue": "hyperliquid", "asset": asset, "start_ms": h, "end_ms": h + HOUR,
               "known_ms": h + HOUR + 120_000 if known is None else known, "verified": verified,
               "gaps": [list(g) for g in gaps], "trade_lines": len(lines), "sha256": sha,
               "evidence_id": f"hyperliquid:{asset}:{key}:{sha[:16]}"}
        with open(os.path.join(self.root, "attestations", asset, key + ".json"), "w") as f:
            json.dump(att, f)

    def three_hours(self):
        for i in range(3):
            h = H0 + i * HOUR
            self.write_hour(h, [trade_line(h + 1000 * k, i * 100 + k, str(100 + k)) for k in range(5)])

    def test_loads_trades_and_verified_coverage_that_build_profile_accepts(self):
        self.three_hours()
        asof = H0 + 3 * HOUR + 200_000
        trades, cov = load_window(self.root, "BTC", H0, H0 + 3 * HOUR, asof)
        self.assertEqual(len(trades), 15)
        self.assertTrue(cov.verified)
        self.assertEqual((cov.start_ms, cov.end_ms, cov.gaps), (H0, H0 + 3 * HOUR, ()))
        p = A.build_profile(trades, cov, H0, H0 + 3 * HOUR, asof, "1")
        self.assertEqual(p.total_volume, Decimal("3.75"))

    def test_attestation_not_known_by_asof_is_refused(self):
        self.three_hours()
        with self.assertRaises(Unqualified):
            load_window(self.root, "BTC", H0, H0 + 3 * HOUR, H0 + 3 * HOUR + 60_000)

    def test_missing_hour_is_refused(self):
        self.write_hour(H0, [trade_line(H0 + 1, 1)])
        self.write_hour(H0 + 2 * HOUR, [trade_line(H0 + 2 * HOUR + 1, 2)])
        with self.assertRaises(Unqualified):
            load_window(self.root, "BTC", H0, H0 + 3 * HOUR, H0 + 4 * HOUR)

    def test_tampered_file_is_refused(self):
        self.three_hours()
        path = os.path.join(self.root, "trades", "BTC", hour_key(H0 + HOUR) + ".jsonl")
        with open(path) as f:
            text = f.read()
        with open(path, "w") as f:
            f.write(text.replace('"price": "101"', '"price": "999"'))
        with self.assertRaises(Unqualified):
            load_window(self.root, "BTC", H0, H0 + 3 * HOUR, H0 + 4 * HOUR)

    def test_lines_appended_after_attestation_are_not_evidence(self):
        h = H0
        self.write_hour(h, [trade_line(h + 10, 1)], extra=[trade_line(h + 20, 2, "500")])
        trades, cov = load_window(self.root, "BTC", h, h + HOUR, h + 2 * HOUR)
        self.assertEqual([t.tid for t in trades], [1])

    def test_unverified_hour_makes_coverage_unverified_and_profile_refused(self):
        self.write_hour(H0, [trade_line(H0 + 10, 1)])
        self.write_hour(H0 + HOUR, [trade_line(H0 + HOUR + 10, 2)], verified=False,
                        gaps=[(H0 + HOUR + 600_000, H0 + HOUR + 660_000)])
        trades, cov = load_window(self.root, "BTC", H0, H0 + 2 * HOUR, H0 + 3 * HOUR)
        self.assertFalse(cov.verified)
        self.assertEqual(len(cov.gaps), 1)
        with self.assertRaises(Unqualified):
            A.build_profile(trades, cov, H0, H0 + 2 * HOUR, H0 + 3 * HOUR, "1")

    def test_quiet_verified_hour_with_no_trades_is_valid_coverage(self):
        self.write_hour(H0, [trade_line(H0 + 10, 1)])
        self.write_hour(H0 + HOUR, [])
        trades, cov = load_window(self.root, "BTC", H0, H0 + 2 * HOUR, H0 + 3 * HOUR)
        self.assertTrue(cov.verified)
        self.assertEqual(len(trades), 1)

    def test_window_rules_and_names(self):
        self.three_hours()
        for args in (("BTC", H0 + 1, H0 + HOUR, H0 + 2 * HOUR), ("BTC", H0, H0 + HOUR, H0),
                     ("../x", H0, H0 + HOUR, H0 + 2 * HOUR), ("btc", H0, H0 + HOUR, H0 + 2 * HOUR)):
            with self.assertRaises(Unqualified, msg=repr(args)):
                load_window(self.root, *args)

    def test_attestation_written_before_its_hour_ended_is_refused(self):
        self.write_hour(H0, [trade_line(H0 + 10, 1)], known=H0 + HOUR - 1)
        with self.assertRaises(Unqualified):
            load_window(self.root, "BTC", H0, H0 + HOUR, H0 + 2 * HOUR)

    def test_symlinked_files_are_refused(self):
        self.write_hour(H0, [trade_line(H0 + 10, 1)])
        p = os.path.join(self.root, "attestations", "BTC", hour_key(H0) + ".json")
        os.rename(p, p + ".real")
        os.symlink(p + ".real", p)
        with self.assertRaises(Unqualified):
            load_window(self.root, "BTC", H0, H0 + HOUR, H0 + 2 * HOUR)


if __name__ == "__main__":
    unittest.main()
