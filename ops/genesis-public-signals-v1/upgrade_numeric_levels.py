#!/usr/bin/env python3
"""One-shot, rollback-capable fix so Genesis signal levels reach the website.

The Genesis engine saves entry/stop/tp1 as decimal text ("0.3736"). The
installed projector only accepted numbers, so every public signal showed empty
trigger, stop loss and target. This replaces exactly three files of the public
signal refresh chain with the versions that accept decimal text:

  publisher.py              (projector, read by refresh_snapshot.py)
  refresh_snapshot.py       (pins the new projector hash)
  refresh_cycle_release.py  (pins the new refresh_snapshot.py)

Nothing else changes: not the Genesis engine (tkempire.service), its data,
trading settings, keys, Nginx, systemd units or Vercel. The 24-hour public
level delay is applied by the website and is unchanged.

  --preflight --ref REF   read only: checks the installed files and downloads
  --apply --ref REF       backs up, installs, runs one refresh, verifies;
                          restores the backup automatically on any failure
  --rollback DIR          restores a backup folder printed by --apply
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
from urllib.request import Request, urlopen

APP_DIR = Path("/usr/local/lib/tkempire-genesis-public-signals")
BACKUP_ROOT = Path("/root/tkempire/backups/security")
SNAPSHOT = Path("/var/lib/tkempire-genesis-signals-staging/unapproved-projection.json")
REFRESH_SERVICE = "genesis-private-signal-refresh.service"
REFRESH_TIMER = "genesis-private-signal-refresh.timer"
ENGINE_SERVICE = "tkempire.service"
RAW = "https://raw.githubusercontent.com/5pillars5/tkempire/"

# (installed path, repo file name, git blob installed today, git blob to install)
FILES = (
    (Path("/root/tkempire/research/genesis_public_signals_staging/publisher.py"),
     "publisher.py",
     "757753677a8ee5449c97d6e5d35c820b5d9f97e9",
     "301eb6a48eb0751dd0add0d1198bf69992662401"),
    (APP_DIR / "refresh_snapshot.py",
     "refresh_snapshot.py",
     "b387245af0f55df43b9e45f5aec9deec094c1889",
     "d52c22f00c74d720daa16b3d769a3d42f3e7c7c0"),
    (APP_DIR / "refresh_cycle_release.py",
     "refresh_cycle_release.py",
     "147bee64f173fa13d8cea5f7d906d4980b1d7d4e",
     "e39fc41a5483b452d36ebc0c97f2e9c412672330"),
)


class Stop(Exception):
    pass


def need(ok, code):
    if not ok:
        raise Stop(code)


def git_blob(raw):
    return hashlib.sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest()


def run(*args, timeout=60):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout)


def installed(path):
    need(path.is_file() and not path.is_symlink(), "MISSING_" + path.name)
    st = path.stat()
    need(st.st_uid == 0 and stat.S_ISREG(st.st_mode), "OWNER_INVALID_" + path.name)
    return path.read_bytes(), st


def download(ref, name, blob):
    need(ref.isalnum() and 7 <= len(ref) <= 40, "REF_MUST_BE_A_COMMIT_SHA")
    req = Request(RAW + ref + "/ops/genesis-public-signals-v1/" + name,
                  headers={"User-Agent": "TK-Empire-Verified-Upgrade"})
    with urlopen(req, timeout=20) as resp:
        raw = resp.read(200001)
    need(len(raw) <= 200000, "DOWNLOAD_TOO_LARGE_" + name)
    need(git_blob(raw) == blob, "DOWNLOAD_BLOB_MISMATCH_" + name)
    compile(raw, name, "exec")
    return raw


def write_like(path, raw, st):
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix="." + path.name + ".")
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(raw)
            out.flush()
            os.fsync(out.fileno())
        os.chown(tmp, st.st_uid, st.st_gid)
        os.chmod(tmp, stat.S_IMODE(st.st_mode))
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    need(git_blob(path.read_bytes()) == git_blob(raw), "READBACK_MISMATCH_" + path.name)


def wait_until_idle(seconds=180):
    for _ in range(seconds):
        state = run("systemctl", "is-active", REFRESH_SERVICE).stdout.strip()
        if state not in ("activating", "deactivating", "reloading"):
            return
        time.sleep(1)
    raise Stop("REFRESH_STILL_RUNNING")


def levels_in_snapshot():
    data = json.loads(SNAPSHOT.read_bytes())
    rows = data.get("signals") or []
    with_levels = sum(1 for s in rows if isinstance(s.get("trigger"), (int, float)))
    return len(rows), with_levels


def preflight(ref):
    need(os.geteuid() == 0, "RUN_AS_ROOT")
    status = []
    for path, name, old, new in FILES:
        raw, _ = installed(path)
        blob = git_blob(raw)
        need(blob in (old, new), "UNEXPECTED_INSTALLED_VERSION_" + name)
        status.append((name, "ALREADY_UPGRADED" if blob == new else "READY"))
    sources = {name: download(ref, name, new) for _, name, _, new in FILES}
    need(run("systemctl", "is-active", "--quiet", ENGINE_SERVICE).returncode == 0,
         "GENESIS_ENGINE_NOT_ACTIVE")
    for name, state in status:
        print("FILE_" + name + "=" + state, flush=True)
    print("ENGINE_SERVICE=active (not touched)")
    print("PREFLIGHT=PASS")
    return sources


def restore(folder):
    for path, name, _, _ in FILES:
        saved = folder / name
        if saved.is_file():
            _, st = installed(path)
            write_like(path, saved.read_bytes(), st)
    print("RESTORED_FROM=" + str(folder), flush=True)


def apply(ref):
    sources = preflight(ref)
    BACKUP_ROOT.mkdir(parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix="genesis-numeric-levels-", dir=str(BACKUP_ROOT)))
    os.chmod(folder, 0o700)
    for path, name, _, _ in FILES:
        raw, _ = installed(path)
        (folder / name).write_bytes(raw)
        os.chmod(folder / name, 0o600)
    print("BACKUP_DIR=" + str(folder), flush=True)
    timer_stopped = run("systemctl", "stop", REFRESH_TIMER).returncode == 0
    try:
        # A refresh the timer already started keeps running the old code; wait
        # for it to finish so the verification run below uses the new files.
        wait_until_idle()
        for path, name, _, new in FILES:
            _, st = installed(path)
            write_like(path, sources[name], st)
            print("INSTALLED_" + name + "=" + new, flush=True)
        result = run("systemctl", "start", REFRESH_SERVICE, timeout=180)
        need(result.returncode == 0, "REFRESH_RUN_FAILED")
        total, with_levels = levels_in_snapshot()
        print("SNAPSHOT_SIGNALS=" + str(total))
        print("SNAPSHOT_SIGNALS_WITH_LEVELS=" + str(with_levels))
        need(total == 0 or with_levels > 0, "LEVELS_STILL_MISSING")
        need(run("systemctl", "is-active", "--quiet", ENGINE_SERVICE).returncode == 0,
             "GENESIS_ENGINE_NOT_ACTIVE")
        print("UPGRADE=PASS")
    except Exception as exc:
        print("UPGRADE=FAIL " + str(exc), flush=True)
        restore(folder)
        run("systemctl", "start", REFRESH_SERVICE, timeout=180)
        print("ROLLBACK=DONE")
        raise
    finally:
        if timer_stopped:
            ok = run("systemctl", "start", REFRESH_TIMER).returncode == 0
            print("REFRESH_TIMER_RESUMED=" + ("PASS" if ok else "FAIL"))


def main():
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--preflight", action="store_true")
    group.add_argument("--apply", action="store_true")
    group.add_argument("--rollback", metavar="DIR")
    parser.add_argument("--ref", help="commit sha of 5pillars5/tkempire to install from")
    args = parser.parse_args()
    try:
        if args.rollback:
            need(os.geteuid() == 0, "RUN_AS_ROOT")
            restore(Path(args.rollback))
            run("systemctl", "start", REFRESH_SERVICE, timeout=180)
            return
        need(bool(args.ref), "REF_REQUIRED")
        if args.preflight:
            preflight(args.ref)
        else:
            apply(args.ref)
    except Stop as exc:
        print("STOPPED=" + str(exc))
        sys.exit(1)


if __name__ == "__main__":
    main()
