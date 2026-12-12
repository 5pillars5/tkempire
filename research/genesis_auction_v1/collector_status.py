"""Read-only status and integrity readback for the research trade collector's archive.

    python3 research/genesis_auction_v1/collector_status.py /var/lib/genesis-trade-collector [--json]

For each coin: attested hours, how many are verified, the newest attested hour, gap time, trade lines,
and a re-verification of the newest verified hours through archive.load_window (hash-checked, point in
time). Exit code 0 when every coin has at least one verified hour and the newest attestation is recent
(within 3 hours), 1 otherwise, 2 on usage errors. Writes nothing.
"""
import json
import os
import shutil
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from archive import ASSET, load_window  # noqa: E402
from auction import HOUR, Unqualified  # noqa: E402

RECENT_MS = 3 * HOUR


def summarize(root, now_ms=None, recheck_hours=3):
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    att_root = os.path.join(root, "attestations")
    coins = sorted(c for c in os.listdir(att_root) if ASSET.match(c)) if os.path.isdir(att_root) else []
    out = {"root": root, "checked_at_ms": now_ms, "coins": {}, "healthy": bool(coins)}
    for coin in coins:
        rows = []
        for name in sorted(os.listdir(os.path.join(att_root, coin))):
            if not name.endswith(".json"):
                continue
            try:
                with open(os.path.join(att_root, coin, name)) as f:
                    rows.append(json.load(f))
            except (OSError, ValueError):
                rows.append({"malformed": name})
        good = [r for r in rows if r.get("verified") is True and not r.get("gaps")]
        gap_ms = sum(b - a for r in rows for a, b in (r.get("gaps") or []) if isinstance(a, int) and isinstance(b, int))
        newest = max((r.get("end_ms", 0) for r in rows if "end_ms" in r), default=0)
        info = {"attested_hours": len(rows), "verified_hours": len(good),
                "unverified_hours": len(rows) - len(good), "malformed": sum(1 for r in rows if "malformed" in r),
                "gap_minutes": round(gap_ms / 60000, 1), "trade_lines": sum(r.get("trade_lines", 0) for r in rows),
                "newest_attested_hour_end_ms": newest or None,
                "newest_age_minutes": round((now_ms - newest) / 60000, 1) if newest else None}
        # Re-verify the newest run of consecutive verified hours exactly as research replay would read it.
        ends = sorted(r["end_ms"] for r in good if isinstance(r.get("end_ms"), int))
        if ends:
            end = ends[-1]
            start = end - HOUR
            n = 1
            while n < recheck_hours and (start in set(ends)):
                start -= HOUR
                n += 1
            try:
                trades, cov = load_window(root, coin, start, end, now_ms)
                info["recheck"] = {"hours": n, "trades": len(trades), "verified": cov.verified, "ok": cov.verified}
            except Unqualified as exc:
                info["recheck"] = {"hours": n, "ok": False, "error": str(exc)}
        else:
            info["recheck"] = {"ok": False, "error": "no verified hour yet"}
        coin_ok = bool(good) and info["recheck"].get("ok") and newest and now_ms - newest <= RECENT_MS
        info["healthy"] = bool(coin_ok)
        out["coins"][coin] = info
        out["healthy"] = out["healthy"] and info["healthy"]
    try:
        usage = shutil.disk_usage(root)
        out["disk_free_gb"] = round(usage.free / 1e9, 2)
        size = 0
        for d, _, files in os.walk(root):
            for f in files:
                try:
                    size += os.path.getsize(os.path.join(d, f))
                except OSError:
                    pass
        out["archive_mb"] = round(size / 1e6, 2)
    except OSError:
        pass
    return out


def main(argv):
    if len(argv) < 2 or not os.path.isdir(argv[1]):
        print(__doc__.strip())
        return 2
    s = summarize(argv[1])
    if "--json" in argv:
        print(json.dumps(s, indent=1))
    else:
        print(f"COLLECTOR_STATUS={'HEALTHY' if s['healthy'] else 'NOT_HEALTHY'} root={s['root']}"
              f" archive_mb={s.get('archive_mb')} disk_free_gb={s.get('disk_free_gb')}")
        for coin, i in s["coins"].items():
            r = i["recheck"]
            print(f"  {coin}: verified {i['verified_hours']}/{i['attested_hours']} h, gaps {i['gap_minutes']} min,"
                  f" trades {i['trade_lines']}, newest sealed {i['newest_age_minutes']} min ago,"
                  f" recheck {'OK' if r.get('ok') else 'FAIL'} {r.get('hours', '')}h {r.get('error', '')}".rstrip())
        if not s["coins"]:
            print("  no attested hours yet (the first hour is sealed about 1 to 2 hours after start)")
    return 0 if s["healthy"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
