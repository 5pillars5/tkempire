"""Point-in-time loader for the research trade collector's archive (collector/run.mjs layout).
Pure, offline, read-only. Turns hourly trade files and attestations into auction.Trade rows and one
auction.Coverage for a window, using only evidence that existed at `asof_ms`.

Rules:
- Windows must be whole UTC hours; every hour needs an attestation written (known_ms) by asof_ms.
- Each attestation hashes the trade file as it was when attested. The file is append-only, so the
  attested content is its first `trade_lines` lines; that prefix must hash to `sha256` exactly.
  Lines appended later (for example trades resent after a reconnect) are not part of the evidence.
- Any unverified hour makes the window's coverage unverified (build_profile then refuses it).
"""
import hashlib
import json
import os
import re

from auction import HOUR, Coverage, Trade, Unqualified, ms

ASSET = re.compile(r"^[A-Z0-9]{1,20}$")
VENUE = "hyperliquid"


def hour_key(t):
    import datetime as _dt
    return _dt.datetime.fromtimestamp(t // 1000, _dt.timezone.utc).strftime("%Y-%m-%dT%H")


def _read(path):
    if os.path.islink(path):
        raise Unqualified("symlinked archive file refused")
    with open(path, "rb") as f:
        return f.read()


def load_window(root, asset, start_ms, end_ms, asof_ms):
    start, end, asof = map(ms, (start_ms, end_ms, asof_ms))
    if not isinstance(asset, str) or not ASSET.match(asset):
        raise Unqualified("invalid asset")
    if start % HOUR or end % HOUR or not start < end <= asof:
        raise Unqualified("window must be whole UTC hours ending by asof")
    root = os.path.realpath(root)
    trades, gaps, evidence, known, verified = [], [], [], 0, True
    for h in range(start, end, HOUR):
        key = hour_key(h)
        att_path = os.path.join(root, "attestations", asset, key + ".json")
        if not os.path.isfile(att_path):
            raise Unqualified("missing attestation for " + key)
        try:
            att = json.loads(_read(att_path))
        except ValueError as exc:
            raise Unqualified("unreadable attestation " + key) from exc
        if (att.get("venue") != VENUE or att.get("asset") != asset or att.get("start_ms") != h
                or att.get("end_ms") != h + HOUR or type(att.get("known_ms")) is not int
                or type(att.get("trade_lines")) is not int or att["trade_lines"] < 0
                or not isinstance(att.get("sha256"), str) or not isinstance(att.get("evidence_id"), str)
                or type(att.get("verified")) is not bool or not isinstance(att.get("gaps"), list)):
            raise Unqualified("malformed attestation " + key)
        if att["known_ms"] > asof:
            raise Unqualified("attestation not known by asof for " + key)
        if att["known_ms"] < h + HOUR:
            raise Unqualified("attestation written before its hour ended " + key)
        trade_path = os.path.join(root, "trades", asset, key + ".jsonl")
        body = _read(trade_path) if os.path.isfile(trade_path) else b""
        lines = body.split(b"\n")
        n = att["trade_lines"]
        prefix_lines = [ln for ln in lines if ln][:n]
        prefix = b"".join(ln + b"\n" for ln in prefix_lines)
        if len(prefix_lines) != n or hashlib.sha256(prefix).hexdigest() != att["sha256"]:
            raise Unqualified("trade file does not match its attestation " + key)
        for ln in prefix_lines:
            try:
                r = json.loads(ln)
            except ValueError as exc:
                raise Unqualified("unreadable trade line " + key) from exc
            if r.get("venue") != VENUE or r.get("asset") != asset:
                raise Unqualified("trade from another market in " + key)
            trades.append(Trade(VENUE, asset, r["event_ms"], r["received_ms"], r["tid"], r["price"], r["size"]))
        for g in att["gaps"]:
            if not (isinstance(g, list) and len(g) == 2):
                raise Unqualified("malformed gap " + key)
            gaps.append((g[0], g[1]))
        verified = verified and att["verified"] is True and not att["gaps"]
        evidence.append(att["evidence_id"])
        known = max(known, att["known_ms"])
    evidence_id = "archive:" + hashlib.sha256("|".join(evidence).encode()).hexdigest()[:24]
    return trades, Coverage(VENUE, asset, start, end, known, verified, evidence_id, tuple(gaps))
