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
        lines.append(f"  open {b['open']} · never filled {b['not_filled']} · {b['verdict']}")
    return "\n".join(lines)
