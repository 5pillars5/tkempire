"""Empire's own setup rules run on gold (published by the eai-gold-setups workflow),
lined up against the channels over the same dates. Paper backtest, not live trades."""
from __future__ import annotations

import json
import urllib.request

URL = "https://raw.githubusercontent.com/5pillars5/tkempire/eai-gold-data/trades.json"


def fetch(timeout: float = 20.0) -> list[dict]:
    with urllib.request.urlopen(URL, timeout=timeout) as r:
        rows = json.loads(r.read(20_000_000))
    if not isinstance(rows, list):
        raise RuntimeError("empire gold trades: not a list")
    return [t for t in rows if t.get("asset") == "GOLD" and isinstance(t.get("realized_pnl"), (int, float))]


def _iso_ms(s: str) -> int:
    import datetime
    return int(datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)


def _stats(rs: list[float]) -> dict:
    n = len(rs)
    return {"closed": n,
            "win_rate": round(100 * sum(r > 0 for r in rs) / n, 1) if n else None,
            "avg_r": round(sum(rs) / n, 3) if n else None,
            "total_r": round(sum(rs), 2)}


def head_to_head(board: dict, signals: dict, trades: list[dict]) -> dict:
    """Same window as the tracked channel signals: first signal -> now."""
    if not signals:
        return {}
    start = min(r["posted_ms"] for r in signals.values())
    window = [t for t in trades if _iso_ms(t["opened_at"]) >= start]
    out = {ch: {"closed": b["closed"], "win_rate": b["win_rate"], "avg_r": b["avg_r"], "total_r": b["total_r"]}
           for ch, b in board.items()}
    out["Empire rules on gold (all)"] = _stats([t["realized_pnl"] for t in window])
    out["Empire rules on gold (B+)"] = _stats([t["realized_pnl"] for t in window if t.get("grade") == "plus"])
    return {"since_ms": start, "rows": out}
