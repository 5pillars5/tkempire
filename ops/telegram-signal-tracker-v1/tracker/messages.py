"""Text for the alerts sent to the owner."""
from __future__ import annotations


def _fmt(x: float) -> str:
    return f"{x:g}"


def new_signal(channel: str, sig: dict) -> str:
    risk = abs(sig["entries"][0] - sig["sl"])
    tp1 = abs(sig["tps"][0] - sig["entries"][0])
    how = "now" if sig["order"] == "MARKET" else "limit"
    return (f"📡 {channel}: GOLD {sig['side']} ({how})\n"
            f"Entry {' / '.join(_fmt(e) for e in sig['entries'])} · SL {_fmt(sig['sl'])}\n"
            f"TP {' · '.join(_fmt(t) for t in sig['tps'])}\n"
            f"Risk ${_fmt(round(risk, 2))}/oz · TP1 pays {tp1 / risk:.2f}x the risk\n"
            f"Tracking on real gold prices.")


def closed(channel: str, sig: dict, res: dict) -> str:
    mark = "✅" if res["r"] > 0 else "❌" if res["r"] < 0 else "➖"
    why = {"STOP": "stop hit", "ALL_TARGETS": "all targets hit", "TIME": "closed after 72h"}[res["exit"]]
    return (f"{mark} {channel}: GOLD {sig['side']} from {res['entry']:g}: {why}, "
            f"{res['targets_hit']}/{res['targets']} targets, {res['r']:+.2f}R")


def late(channel: str, sig: dict, res: dict) -> str:
    return (f"⚠️ {channel}: GOLD {sig['side']} posted late: price was {res['entry']:g}, already past "
            f"TP1 {sig['tps'][0]:g}. Not counted.")


def not_filled(channel: str, sig: dict) -> str:
    return f"⏳ {channel}: GOLD {sig['side']} limit {sig['entries'][0]:g} never filled in 24h (not counted)."


def board(rows: dict) -> str:
    if not rows:
        return "📊 No signals tracked yet."
    lines = ["📊 Signal scoreboard (real gold prices, losses included)"]
    for ch, b in rows.items():
        if b["closed"]:
            lines.append(f"\n{ch}: {b['closed']} closed · win {b['win_rate']}% · avg {b['avg_r']:+.2f}R · "
                         f"total {b['total_r']:+.2f}R · stopped before TP1 {b['stops_before_tp1']}")
        else:
            lines.append(f"\n{ch}: no closed trades yet")
        lines.append(f"  open {b['open']} · never filled {b['not_filled']} · late posts {b['late']} · {b['verdict']}")
    return "\n".join(lines)


def history(signals: dict, tz: str = "America/Chicago") -> str:
    import datetime
    import zoneinfo
    z = zoneinfo.ZoneInfo(tz)
    rows = sorted(signals.values(), key=lambda r: r["posted_ms"])
    out = []
    for ch in sorted({r["channel"] for r in rows}):
        out.append(f"\n== {ch}")
        for r in (x for x in rows if x["channel"] == ch):
            s, res = r["signal"], r.get("result", {})
            when = datetime.datetime.fromtimestamp(r["posted_ms"] / 1000, z).strftime("%b %d %I:%M%p")
            st = res.get("status", "?")
            if st == "CLOSED":
                how = {"STOP": "STOP", "ALL_TARGETS": "ALL TP", "TIME": "72h"}[res["exit"]]
                result = f"{how} {res['targets_hit']}/{res['targets']} TP {res['r']:+.2f}R"
            elif st == "LATE":
                result = "LATE POST (not counted)"
            else:
                result = st
            out.append(f"{when}  {s['side']} @{res.get('entry', s['entries'][0]):g}  SL {s['sl']:g}  "
                       f"TP {'/'.join(f'{x:g}' for x in s['tps'])}  ->  {result}")
    return "\n".join(out) if out else "No signals tracked yet."
