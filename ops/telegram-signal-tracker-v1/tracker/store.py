"""Private files on the server. Nothing here is published."""
from __future__ import annotations

import json
import os
import tempfile

DATA = os.environ.get("TRACKER_DATA", "/var/lib/empire-signal-tracker")


def path(name: str) -> str:
    return os.path.join(DATA, name)


def read_json(name: str, default):
    try:
        with open(path(name), encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def write_json(name: str, value) -> None:
    os.makedirs(DATA, mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=DATA, prefix="." + name)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(value, f, indent=1, sort_keys=True)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path(name))


def load_signals() -> dict:
    """key 'channel_id:msg_id' -> record"""
    return read_json("signals.json", {})


def save_signals(signals: dict) -> None:
    write_json("signals.json", signals)
