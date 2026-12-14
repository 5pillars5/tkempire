"""Offline synthetic qualification; no VPS, network, real credentials or services."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.error import URLError

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("publisher_observability", HERE / "refresh_cycle_observability_v1.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class ObservabilityTests(unittest.TestCase):
    def worker(self):
        return mod.worker_from_bytes((HERE / "refresh_cycle_release.py").read_bytes())

    def test_exact_pinned_worker_and_tamper_rejection(self):
        worker = self.worker()
        self.assertEqual(worker.REFRESH_LIB_BLOB, "b387245af0f55df43b9e45f5aec9deec094c1889")
        with self.assertRaisesRegex(mod.ObserverError, "WORKER_PIN_MISMATCH"):
            mod.worker_from_bytes((HERE / "refresh_cycle_release.py").read_bytes() + b" ")

    def test_pass_through_value_and_exception_identity(self):
        o = mod.Observations(clock=iter([0, 4000000, 5000000, 12000000]).__next__)
        token = object()
        fn = Mock(return_value=token)
        self.assertIs(o.call("PROJECTOR_HEALTH", fn, 3), token)
        fn.assert_called_once_with(3)
        err = TimeoutError("secret")
        with self.assertRaises(TimeoutError) as caught:
            o.call("PROJECTOR_HEALTH", Mock(side_effect=err))
        self.assertIs(caught.exception, err)
        self.assertEqual(o.metrics["PROJECTOR_HEALTH"], {
            "calls": 2, "failures": 1, "elapsed_ms": 11, "max_ms": 7,
            "first_class": "TimeoutError", "first_reason": "IO_TIMEOUT",
            "last_class": "TimeoutError", "last_reason": "IO_TIMEOUT"})

    def test_allowlist_exact_type_and_unknown_data_redaction(self):
        class Unverified(Exception):
            pass
        class UnsafeRefresh(Exception):
            pass
        class Spoof(Exception):
            pass
        o = mod.Observations()
        o.register(Unverified, "Unverified", mod.PROJECTOR_CODES)
        o.register(UnsafeRefresh, "UnsafeRefresh", mod.REFRESH_CODES)
        for reason in ("health_stale", "inconsistent_source_snapshot", "source_changed_during_read", "duplicate_admission_identity"):
            self.assertEqual(o.classify(Unverified(reason)), ("Unverified", reason))
        self.assertEqual(o.classify(UnsafeRefresh("POSITION_UNVERIFIED")), ("UnsafeRefresh", "POSITION_UNVERIFIED"))
        for err in (Unverified("token=SECRET"), Unverified("health_stale", "SECRET"), Spoof("health_stale")):
            self.assertEqual(o.classify(err)[1], "REDACTED")
        self.assertEqual(o.classify(subprocess.TimeoutExpired(["SECRET"], 2)), ("TimeoutExpired", "SUBPROCESS_TIMEOUT"))
        self.assertEqual(o.classify(URLError(TimeoutError("SECRET"))), ("URLError", "IO_TIMEOUT"))

    def test_bounded_logs_and_first_failure_preserved(self):
        o = mod.Observations()
        for i in range(40):
            try:
                o.call("READER_VERIFY", Mock(side_effect=TimeoutError("SECRET") if i == 0 else ValueError("SECRET")))
            except Exception:
                pass
        o.call("READER_VERIFY", lambda: True)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            o.report()
        self.assertNotIn("SECRET", out.getvalue())
        self.assertEqual(len(out.getvalue().splitlines()), 1)
        m = o.metrics["READER_VERIFY"]
        self.assertEqual((m["calls"], m["failures"], m["first_reason"], m["last_reason"]),
                         (41, 40, "IO_TIMEOUT", "INVALID_VALUE"))

    def test_diagnostic_clock_or_record_failure_does_not_change_result(self):
        o = mod.Observations(clock=Mock(side_effect=RuntimeError("clock")))
        self.assertEqual(o.call("PROJECTOR_HEALTH", lambda: 17), 17)
        o = mod.Observations()
        with patch.object(o, "record", side_effect=RuntimeError("record")):
            self.assertEqual(o.call("PROJECTOR_HEALTH", lambda: 18), 18)
            with self.assertRaisesRegex(ValueError, "original"):
                o.call("PROJECTOR_HEALTH", Mock(side_effect=ValueError("original")))

    def test_real_pinned_worker_observed_vs_baseline(self):
        # Exercise exact production worker control flow with entirely fake I/O.
        # Both runs must issue the same commands/writes, retain failure behavior,
        # and leave the same final snapshot, including a rollback on reader error.
        def scenario(observed, failure):
            w = self.worker()
            trace = []
            class Unverified(Exception):
                pass
            class UnsafeRefresh(Exception):
                pass
            prior = b'{"publication_scope":"STAGING_NOT_APPROVED","signals":[]}'
            fresh = b'{"publication_scope":"STAGING_NOT_APPROVED","signals":[],"new":true}'
            disk = {w.SNAPSHOT: prior, w.KEY: b"x"*32}
            def log(name, value=None):
                trace.append(name)
                return value
            def health():
                log("health")
                if failure == "timeout":
                    raise TimeoutError("PRIVATE_RAW")
                return {"fake": True}
            def project(*args, **kwargs):
                log("project")
                if failure == "unverified":
                    raise Unverified("inconsistent_source_snapshot")
                return {}
            def scrub(*args):
                log("scrub")
                if failure == "scrub":
                    raise UnsafeRefresh("POSITION_UNVERIFIED")
                return fresh
            def read(path, **kwargs):
                log("read:" + path.name)
                return disk[path]
            def write(path, raw):
                log("write:" + path.name)
                disk[path] = raw
            projector = SimpleNamespace(Unverified=Unverified, health=health, project=project, ROOT=Path("/synthetic"))
            base = SimpleNamespace(UnsafeRefresh=UnsafeRefresh, MAX_OUTPUT_BYTES=60000,
                verify_root_dir=lambda *a: log("verify_dir"), verify_regular_root=read,
                private_key=lambda *a, **k: log("key", (b"x"*32, False)),
                atomic_replacement=write, load_projector=lambda: log("load_projector", projector),
                scrub=scrub)
            def project_snapshot(key):
                p = base.load_projector()
                return base.scrub(p.project(p.ROOT, p.health(), key), None)
            base.project_snapshot = project_snapshot
            w.load_refresh_lib = lambda: log("load_library", base)
            w.baseline = lambda *a, **k: log("baseline")
            def verify(new):
                log("verify")
                if failure == "reader" and disk[w.SNAPSHOT] == fresh:
                    raise w.GuardError("CREDENTIAL_READBACK_MISMATCH")
            w.verify_reader = verify
            w.run = lambda *a, **k: log("run:" + ":".join(a), SimpleNamespace(returncode=0))
            o = mod.Observations()
            if observed:
                mod.install_observers(w, o)
            error = None
            with patch.object(w.os, "open", return_value=9), patch.object(w.os, "close"), \
                 patch.object(w.fcntl, "flock"), patch.object(w.time, "sleep"), \
                 patch.object(Path, "exists", return_value=False), patch.object(Path, "is_symlink", return_value=False), \
                 contextlib.redirect_stdout(io.StringIO()):
                try:
                    w.refresh_once()
                except Exception as exc:
                    error = (type(exc).__name__, str(exc))
            return trace, disk[w.SNAPSHOT], error, o
        for failure in (None, "timeout", "unverified", "scrub", "reader"):
            with self.subTest(failure=failure):
                baseline = scenario(False, failure)
                observed = scenario(True, failure)
                self.assertEqual(baseline[:3], observed[:3])
                o = observed[3]
                self.assertEqual(o.metrics["REFRESH_TOTAL"]["failures"], int(failure is not None))
                if failure == "timeout":
                    self.assertEqual(o.metrics["PROJECTOR_HEALTH"]["last_reason"], "IO_TIMEOUT")
                if failure == "unverified":
                    self.assertEqual(o.metrics["CANONICAL_PROJECTION"]["last_reason"], "inconsistent_source_snapshot")
                if failure == "scrub":
                    self.assertEqual(o.metrics["SNAPSHOT_SCRUB"]["last_reason"], "POSITION_UNVERIFIED")
                if failure == "reader":
                    self.assertEqual(o.metrics["READER_VERIFY"]["failures"], 12)
                    self.assertEqual(o.metrics["SNAPSHOT_WRITE"]["calls"], 2)

    def test_main_fail_closed_and_redacted(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = mod.main(loader=Mock(side_effect=RuntimeError("SECRET")))
        self.assertEqual(code, 1)
        self.assertIn("REFRESH_CYCLE=FAIL_CLOSED", out.getvalue())
        self.assertIn("ERROR_CODE=REDACTED", out.getvalue())
        self.assertNotIn("SECRET", out.getvalue())


if __name__ == "__main__":
    unittest.main()
