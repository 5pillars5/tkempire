#!/usr/bin/env python3
"""Genesis Publisher Observability v1: isolated release candidate.

Wrap the exact existing release worker and its pinned dependencies in-process.
No changes to decisions, guards, retries, timeouts, credentials, output data,
write targets, or service commands. No installer or timer activation here.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import time
from types import ModuleType
from urllib.error import URLError

WORKER = Path("/usr/local/lib/tkempire-genesis-public-signals/refresh_cycle_release.py")
WORKER_BLOB = "147bee64f173fa13d8cea5f7d906d4980b1d7d4e"
MAX_SOURCE_BYTES = 100000
PROJECTOR_CODES = frozenset(["duplicate_admission_identity","health_endpoint_unavailable","health_payload_too_large","health_stale","health_unavailable","inconsistent_source_snapshot","invalid_source_file","invalid_source_schema","missing_id_key","paper_engine_not_running","projection_too_large","source_changed_during_read"])
GUARD_CODES = frozenset(["CREDENTIAL_OVERRIDE_MISSING","CREDENTIAL_READBACK_MISMATCH","CREDENTIAL_READER_CONFIGURATION_CHANGED","GENESIS_HEALTH_FAILED","INVOCATION_UNAVAILABLE","NEW_SNAPSHOT_READBACK_FAILED","NGINX_CONFIGURATION_CHANGED","OLD_SNAPSHOT_NOT_PRIVATE","POST","PREVIOUS_SNAPSHOT_READBACK_FAILED","PRIVATE_ID_KEY_CHANGED","PUBLIC_FEED_BODY_TRUNCATED","PUBLIC_FEED_SCHEMA_INVALID","PUBLIC_FEED_UNAVAILABLE","READER_CODE_CHANGED","READER_JOURNAL_UNAVAILABLE","READER_NOT_VERIFIED","READER_RESTART_FAILED","REFRESH_IMPORT_UNAVAILABLE","REFRESH_SOURCE_HASH_MISMATCH","REFRESH_SOURCE_NOT_FOUND","ROOT_REQUIRED","SERVICE_NOT_ACTIVE","SNAPSHOT_CHANGED_AFTER_READER_RELOAD","STABLE_KEY_WAS_NOT_INITIALIZED","STABLE_SIGNAL_ID_REGRESSION","STAGING_UNIT_BOOT_ENABLED","STAGING_UNIT_CHANGED","UNEXPECTEDLY_LARGE_RESPONSE","UNKNOWN_ROUTE_EXPOSED","UNSAFE_UNAVAILABLE_RESPONSE"])
REFRESH_CODES = frozenset(["ASSET_INVALID","BACKUP_ROOT_UNAVAILABLE","CONFIDENCE_OUT_OF_RANGE","EXECUTION_AUTHORITY_UNSAFE","IDENTIFIER_STABILITY_FAILED","INVALID_NUMERIC_TYPE","INVALID_PRIVATE_ID_KEY_LENGTH","INVALID_TIMESTAMP","NONFINITE_VALUE","NOT_PAPER","OPAQUE_ID_INVALID","OPAQUE_ID_REPEATED","PAPER_OPEN","POSITION_EVIDENCE_MISSING","POSITION_UNVERIFIED","PRICE_OUT_OF_RANGE","PRIVATE_DIR_MISSING","PRIVATE_DIR_UNSAFE","PRIVATE_KEY_READBACK_FAILED","PROJECTOR_HASH_CHANGED","PROJECTOR_IMPORT_FAILED","REASON_INVALID","ROOT_REQUIRED","SCHEMA_VERSION_INVALID","SELL","SIGNAL_COUNT_UNSAFE","SNAPSHOT_BACKUP_FAILED","SNAPSHOT_READBACK_FAILED","SNAPSHOT_TOO_LARGE","SOURCE_CHANGED_WHILE_READING","SOURCE_INVALID","SOURCE_MODE_CHANGED","SOURCE_NOT_REGULAR","SOURCE_NOT_ROOT_OWNED","SOURCE_SCOPE_INVALID","SOURCE_TOO_LARGE","STABLE_ID_KEY_NOT_YET_INITIALIZED","TIMESTAMP_OUT_OF_RANGE","UNEXPECTED_POSITION_EVIDENCE","UNEXPECTED_PROJECTION_FIELDS","UNSAFE_SIGNAL_FIELD"])
LOAD_CODES = frozenset(("WORKER_UNSAFE_FILE", "WORKER_CHANGED_DURING_READ",
                        "WORKER_PIN_MISMATCH", "WORKER_SOURCE_TOO_LARGE"))
PHASES = (
    "WORKER_LOAD", "REFRESH_TOTAL", "REFRESH_LIBRARY_LOAD", "BASELINE",
    "SERVICE_QUERY", "BASELINE_HEALTH", "READER_HTTP", "PRIVATE_READBACK",
    "PRIVATE_KEY", "PROJECT_SNAPSHOT", "PROJECTOR_LOAD", "PROJECTOR_HEALTH",
    "CANONICAL_PROJECTION", "SNAPSHOT_SCRUB", "STABLE_OVERLAP",
    "PREDECESSOR_WRITE", "SNAPSHOT_WRITE", "READER_RESTART",
    "READER_VERIFY", "READER_JOURNAL", "OTHER_LOCAL"
)


class ObserverError(Exception):
    pass


def worker_from_bytes(raw, filename=str(WORKER)):
    if len(raw) > MAX_SOURCE_BYTES:
        raise ObserverError("WORKER_SOURCE_TOO_LARGE")
    blob = hashlib.sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest()
    if blob != WORKER_BLOB:
        raise ObserverError("WORKER_PIN_MISMATCH")
    module = ModuleType("genesis_pinned_release_worker")
    module.__file__ = filename
    exec(compile(raw, filename, "exec"), module.__dict__)
    return module


def load_worker(path=WORKER):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_mode & 0o022:
            raise ObserverError("WORKER_UNSAFE_FILE")
        if before.st_size > MAX_SOURCE_BYTES:
            raise ObserverError("WORKER_SOURCE_TOO_LARGE")
        with os.fdopen(os.dup(fd), "rb") as stream:
            raw = stream.read(MAX_SOURCE_BYTES + 1)
        after = os.fstat(fd)
        def identity(s):
            return (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns,
                    s.st_uid, s.st_mode)
        if identity(before) != identity(after) or len(raw) != before.st_size:
            raise ObserverError("WORKER_CHANGED_DURING_READ")
    finally:
        os.close(fd)
    return worker_from_bytes(raw, str(path))


class Observations:
    """Bounded aggregate per-phase metrics; never retain exception objects or raw inputs."""
    def __init__(self, clock=time.monotonic_ns):
        self.clock = clock
        self.types = {}
        self.metrics = {}
        self.register(ObserverError, "ObserverError", LOAD_CODES)

    def register(self, cls, label, reasons):
        self.types[cls] = (label, reasons)

    def classify(self, exc):
        known = self.types.get(type(exc))
        if known:
            label, reasons = known
            args = exc.args
            reason = args[0] if len(args) == 1 and type(args[0]) is str and args[0] in reasons else "REDACTED"
            return label, reason
        if type(exc) is subprocess.TimeoutExpired:
            return "TimeoutExpired", "SUBPROCESS_TIMEOUT"
        if type(exc) is TimeoutError:
            return "TimeoutError", "IO_TIMEOUT"
        if type(exc) is URLError:
            return "URLError", "IO_TIMEOUT" if type(exc.reason) is TimeoutError else "URL_ERROR"
        if isinstance(exc, OSError):
            return "OSError", "OS_ERROR"
        if isinstance(exc, ValueError):
            return "ValueError", "INVALID_VALUE"
        return "UnknownError", "REDACTED"

    def record(self, phase, start, error):
        elapsed = max(0, (self.clock() - start) // 1000000)
        m = self.metrics.setdefault(phase, {"calls": 0, "failures": 0,
                                           "elapsed_ms": 0, "max_ms": 0})
        m["calls"] += 1
        m["elapsed_ms"] += elapsed
        m["max_ms"] = max(m["max_ms"], elapsed)
        if error is not None:
            label, reason = self.classify(error)
            m["failures"] += 1
            if "first_reason" not in m:
                m["first_class"], m["first_reason"] = label, reason
            m["last_class"], m["last_reason"] = label, reason

    def call(self, phase, fn, *args, **kwargs):
        # Diagnostic failures cannot turn a valid operation into a failure or
        # swallow its original exception. Only known fixed phase names are logged.
        phase = phase if phase in PHASES else "OTHER_LOCAL"
        try:
            start = self.clock()
        except Exception:
            return fn(*args, **kwargs)
        error = None
        try:
            return fn(*args, **kwargs)
        except Exception as exc:
            error = exc
            raise
        finally:
            try:
                self.record(phase, start, error)
            except Exception:
                pass

    def report(self):
        # One line per fixed phase, independent of retries, private data or error text.
        for phase in PHASES:
            if phase in self.metrics:
                print("OBS_PHASE=" + phase + " " + json.dumps(
                    self.metrics[phase], sort_keys=True, separators=(",", ":")), flush=True)


def install_observers(worker, obs):
    """Instrument only this process. The pinned worker owns every side effect."""
    obs.register(worker.GuardError, "GuardError", GUARD_CODES)

    def wrap(obj, name, phase):
        fn = getattr(obj, name)
        def observed(*args, **kwargs):
            return obs.call(phase, fn, *args, **kwargs)
        setattr(obj, name, observed)

    original_load = worker.load_refresh_lib

    def load_library():
        base = obs.call("REFRESH_LIBRARY_LOAD", original_load)
        obs.register(base.UnsafeRefresh, "UnsafeRefresh", REFRESH_CODES)
        original_projector = base.load_projector
        def load_projector(*args, **kwargs):
            projector = obs.call("PROJECTOR_LOAD", original_projector, *args, **kwargs)
            obs.register(projector.Unverified, "Unverified", PROJECTOR_CODES)
            wrap(projector, "health", "PROJECTOR_HEALTH")
            wrap(projector, "project", "CANONICAL_PROJECTION")
            return projector
        base.load_projector = load_projector
        wrap(base, "project_snapshot", "PROJECT_SNAPSHOT")
        wrap(base, "scrub", "SNAPSHOT_SCRUB")
        wrap(base, "verify_regular_root", "PRIVATE_READBACK")
        wrap(base, "private_key", "PRIVATE_KEY")
        atomic = base.atomic_replacement
        def replacement(target, raw):
            phase = "PREDECESSOR_WRITE" if target == worker.PREVIOUS else "SNAPSHOT_WRITE"
            return obs.call(phase, atomic, target, raw)
        base.atomic_replacement = replacement
        return base

    worker.load_refresh_lib = load_library
    original_run = worker.run
    def run(*args, **kwargs):
        phase = "READER_RESTART" if args[:2] == ("systemctl", "restart") else (
            "READER_JOURNAL" if args[:1] == ("journalctl",) else "SERVICE_QUERY")
        return obs.call(phase, original_run, *args, **kwargs)
    worker.run = run
    original_probe = worker.probe
    def probe(port, path, method="GET"):
        phase = "BASELINE_HEALTH" if port == 5000 else "READER_HTTP" if port == 5097 else "OTHER_LOCAL"
        return obs.call(phase, original_probe, port, path, method)
    worker.probe = probe
    wrap(worker, "baseline", "BASELINE")
    wrap(worker, "verify_reader", "READER_VERIFY")
    wrap(worker, "stable_overlap", "STABLE_OVERLAP")
    wrap(worker, "refresh_once", "REFRESH_TOTAL")


def main(loader=load_worker):
    obs = Observations()
    try:
        worker = obs.call("WORKER_LOAD", loader)
        install_observers(worker, obs)
        worker.refresh_once()
        return 0
    except Exception as exc:
        label, reason = obs.classify(exc)
        print("REFRESH_CYCLE=FAIL_CLOSED")
        print("ERROR_CLASS=" + label)
        print("ERROR_CODE=" + reason)
        return 1
    finally:
        try:
            obs.report()
        except Exception:
            # Preserve the worker exit result if diagnostic output fails.
            pass


if __name__ == "__main__":
    raise SystemExit(main())
