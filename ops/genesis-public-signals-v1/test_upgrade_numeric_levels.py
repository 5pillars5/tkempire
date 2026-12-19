#!/usr/bin/env python3
"""Offline tests of the numeric-levels upgrade; never touches a VPS or network."""
import importlib.util
import json
from pathlib import Path
import os
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("upgrade", HERE / "upgrade_numeric_levels.py")
upgrade = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upgrade)


class Result:
    def __init__(self, code=0):
        self.returncode = code


class UpgradeTests(unittest.TestCase):
    def test_new_blobs_match_this_repo_and_chain_pins_agree(self):
        for _, name, old, new in upgrade.FILES:
            self.assertEqual(upgrade.git_blob((HERE / name).read_bytes()), new, name)
            self.assertNotEqual(old, new)
        import hashlib
        publisher_sha = hashlib.sha256((HERE / "publisher.py").read_bytes()).hexdigest()
        self.assertIn(publisher_sha, (HERE / "refresh_snapshot.py").read_text())
        refresh_blob = upgrade.git_blob((HERE / "refresh_snapshot.py").read_bytes())
        self.assertIn(refresh_blob, (HERE / "refresh_cycle_release.py").read_text())

    def test_release_worker_keeps_server_edits_and_changes_only_the_pin(self):
        # The installed copy (PR #157, blob 470d7233...) keeps the server's own
        # edits; the upgrade must keep them and swap only the refresh_snapshot.py pin.
        raw = (HERE / "refresh_cycle_release.py").read_bytes()
        new_pin = upgrade.git_blob((HERE / "refresh_snapshot.py").read_bytes()).encode()
        old = raw.replace(new_pin, b"d52c22f00c74d720daa16b3d769a3d42f3e7c7c0")
        self.assertEqual(upgrade.git_blob(old), "470d7233b2aa8e0c2022367270bf07d5cf05d0ee")

    def test_only_the_reader_and_its_pins_change_from_pr_157(self):
        # The other two files differ from PR #157 only by the re-pinned hash.
        import hashlib
        pins = {
            "refresh_snapshot.py": (
                hashlib.sha256((HERE / "publisher.py").read_bytes()).hexdigest(),
                "e3547464b301eedeb304e5241ab841f6956d5b5bca394a64b58b3dfac9c9cf6f"),
        }
        for name, (new_pin, old_pin) in pins.items():
            _, _, old_blob, _ = next(f for f in upgrade.FILES if f[1] == name)
            raw = (HERE / name).read_bytes().replace(new_pin.encode(), old_pin.encode())
            self.assertEqual(upgrade.git_blob(raw), old_blob, name)

    def test_failed_refresh_restores_backup_and_resumes_timer(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            files, sources = [], {}
            for path, name, old, new in upgrade.FILES:
                target = tmp / name
                old_raw = b"# old " + name.encode() + b"\n"
                target.write_bytes(old_raw)
                files.append((target, name, upgrade.git_blob(old_raw), new))
                sources[name] = (HERE / name).read_bytes()
            calls = []

            states = iter(["activating", "activating", "inactive"])

            def fake_run(*args, timeout=60):
                calls.append(args)
                if args[:2] == ("systemctl", "is-active") and len(args) == 3:
                    r = Result(0)
                    r.stdout = next(states, "inactive")
                    return r
                return Result(1 if args[:2] == ("systemctl", "start") and
                              args[2] == upgrade.REFRESH_SERVICE else 0)

            snap = tmp / "snap.json"
            snap.write_text(json.dumps({"signals": []}))

            def fake_installed(path):
                raw = path.read_bytes()
                st = path.stat()
                return raw, st

            with patch.object(upgrade, "FILES", tuple(files)), \
                 patch.object(upgrade, "BACKUP_ROOT", tmp / "backups"), \
                 patch.object(upgrade, "SNAPSHOT", snap), \
                 patch.object(upgrade, "run", fake_run), \
                 patch.object(upgrade, "installed", fake_installed), \
                 patch.object(upgrade, "preflight", lambda ref: sources), \
                 patch.object(upgrade.os, "chown", lambda *a: None), \
                 patch.object(upgrade.time, "sleep", lambda s: None):
                with self.assertRaises(upgrade.Stop):
                    upgrade.apply("abc1234")
            self.assertEqual(sum(1 for a in calls if a[:2] == ("systemctl", "is-active")
                                 and len(a) == 3), 3, "waited for the running refresh")
            for target, name, old_blob, _ in files:
                self.assertEqual(upgrade.git_blob(target.read_bytes()), old_blob, name)
            self.assertIn(("systemctl", "start", upgrade.REFRESH_TIMER), calls)
            self.assertNotIn(upgrade.ENGINE_SERVICE,
                             [a[2] for a in calls if a[1] in ("start", "stop", "restart")])

    def test_ref_must_be_a_commit_sha(self):
        with self.assertRaises(upgrade.Stop):
            upgrade.download("main;rm", "publisher.py", "x")


if __name__ == "__main__":
    unittest.main()
