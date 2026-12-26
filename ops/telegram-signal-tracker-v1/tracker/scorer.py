"""Score a parsed signal against real candles. Conservative and simple.

Rules (one unit, split equally across the take profits):
- MARKET ("NOW") signals fill at the open of the first candle that starts after
  the post. LIMIT signals fill at the first entry when price trades there within
  FILL_HOURS, otherwise NOT_FILLED. The second limit is not used.
- The stop stays at the posted stop loss. No break-even moves are assumed,
  because channels rarely say when they move stops.
- If a candle touches the stop and a target, the stop counts first.
- On a LIMIT fill candle only the stop is checked (the order inside that candle
  is unknown).
- Whatever is still open after MAX_HOURS closes at that candle's close (TIME).
- LATE: a MARKET signal whose fill is already past its first target (the post
  came after the move, or the price sources disagree). Not scored.
Result is in R: profit divided by the distance from entry to stop.
Prices come from Hyperliquid's xyz:GOLD perpetual, which tracks XAU/USD spot but
is not a broker quote; small differences from a channel's broker are expected.
"""
from __future__ import annotations

RULES_VERSION = 2
FILL_HOURS = 24
MAX_HOURS = 72
HOUR = 3_600_000


def _touch(side: str, candle: dict, level: float, kind: str) -> bool:
    # kind "stop": adverse touch; kind "target"/"entry": favourable for TP, upward for sell entry
    hi, lo = candle["h"], candle["l"]
    if side == "SELL":
        return hi >= level if kind in ("stop", "entry") else lo <= level
    return lo <= level if kind in ("stop", "entry") else hi >= level


def score(sig: dict, posted_ms: int, candles: list[dict], step_ms: int, now_ms: int) -> dict:
    side, sl, tps = sig["side"], float(sig["sl"]), [float(x) for x in sig["tps"]]
    d = -1.0 if side == "SELL" else 1.0
    after = sorted((c for c in candles if c["t"] >= posted_ms), key=lambda c: c["t"])
    if not after:
        return {"status": "NO_DATA" if now_ms - posted_ms > 2 * step_ms else "WAITING"}
    # Data must start within two candles of the post, or the result is unknowable.
    if after[0]["t"] - posted_ms > 2 * step_ms:
        return {"status": "NO_DATA"}

    # Fill.
    fill_i, entry = None, None
    if sig["order"] == "MARKET":
        fill_i, entry = 0, after[0]["o"]
    else:
        level = float(sig["entries"][0])
        for i, c in enumerate(after):
            if c["t"] - posted_ms > FILL_HOURS * HOUR:
                break
            if _touch(side, c, level, "entry"):
                fill_i, entry = i, level
                break
        if fill_i is None:
            waited = (after[-1]["t"] + step_ms) - posted_ms
            if waited >= FILL_HOURS * HOUR:
                return {"status": "NOT_FILLED"}
            return {"status": "WAITING"}
    if sig["order"] == "MARKET" and d * (entry - tps[0]) >= 0:
        return {"status": "LATE", "entry": round(entry, 3)}
    risk = abs(entry - sl)
    if risk <= 0 or (side == "SELL" and entry >= sl) or (side == "BUY" and entry <= sl):
        return {"status": "INVALID_FILL", "entry": entry}

    filled_at = after[fill_i]["t"]
    part = 1.0 / len(tps)
    hit = [False] * len(tps)
    realized = 0.0
    exit_reason, exit_t = None, None

    for i in range(fill_i, len(after)):
        c = after[i]
        if c["t"] - filled_at > MAX_HOURS * HOUR:
            left = part * hit.count(False)
            realized += left * d * (after[i - 1]["c"] - entry)
            exit_reason, exit_t = "TIME", after[i - 1]["t"]
            break
        if _touch(side, c, sl, "stop"):
            left = part * hit.count(False)
            realized += left * d * (sl - entry)
            exit_reason, exit_t = "STOP", c["t"]
            break
        if sig["order"] == "LIMIT" and i == fill_i:
            continue
        for k, tp in enumerate(tps):
            if not hit[k] and _touch(side, c, tp, "target"):
                hit[k] = True
                realized += part * d * (tp - entry)
        if all(hit):
            exit_reason, exit_t = "ALL_TARGETS", c["t"]
            break

    out = {
        "entry": round(entry, 3),
        "filled_at": filled_at,
        "targets_hit": hit.count(True),
        "targets": len(tps),
        "tp1_before_stop": hit[0],
    }
    if exit_reason is None:
        open_part = part * hit.count(False)
        mark = realized + open_part * d * (after[-1]["c"] - entry)
        out.update(status="OPEN", r_so_far=round(mark / risk, 3))
        return out
    out.update(status="CLOSED", exit=exit_reason, closed_at=exit_t,
               r=round(realized / risk, 3), move_usd=round(realized, 2))
    return out


def scoreboard(rows: list[dict], min_closed: int = 20) -> dict:
    """rows: [{channel, result}] -> per-channel summary."""
    board: dict[str, dict] = {}
    for row in rows:
        b = board.setdefault(row["channel"], {"signals": 0, "not_filled": 0, "late": 0, "open": 0, "closed": 0,
                                               "wins": 0, "stops_before_tp1": 0, "total_r": 0.0})
        res = row["result"]
        b["signals"] += 1
        st = res.get("status")
        if st == "NOT_FILLED":
            b["not_filled"] += 1
        elif st == "LATE":
            b["late"] += 1
        elif st in ("OPEN", "WAITING"):
            b["open"] += 1
        elif st == "CLOSED":
            b["closed"] += 1
            b["total_r"] += res["r"]
            b["wins"] += res["r"] > 0
            b["stops_before_tp1"] += (res["exit"] == "STOP" and not res["tp1_before_stop"])
    for b in board.values():
        n = b["closed"]
        b["total_r"] = round(b["total_r"], 2)
        b["avg_r"] = round(b["total_r"] / n, 3) if n else None
        b["win_rate"] = round(100 * b["wins"] / n, 1) if n else None
        b["verdict"] = ("NOT ENOUGH TRADES YET" if n < min_closed
                        else "MAKING MONEY" if b["avg_r"] > 0 else "LOSING MONEY")
    return board
