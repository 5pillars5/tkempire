#!/usr/bin/env python3
"""Gemini price check v1: confirm Genesis closed trades against an independent exchange.

Read-only and offline except for Gemini's public market-data API
(https://api.gemini.com/v2/candles/{symbol}/1hr): no API key, no account,
no orders. It never touches the engine, VPS services or credentials.

For each closed trade in the canonical ledger (data/genesis/canonical_closed_trades.json)
whose coin Gemini lists and whose times fall inside Gemini's hourly history:

  * ENTRY / EXIT: was the recorded price inside Gemini's [low, high] for the hour,
    widened by --tolerance percent (Genesis prices come from another venue, so a
    small basis is normal)?
  * TP1: for trades whose pnl does not recompute from entry/exit (scorecard label
    TP1_CLAIMED or UNVERIFIED wins), the engine's half-at-TP1 rule implies
    pnl = 0.5*tp1_pct + 0.5*raw_pct, so tp1_pct = 2*pnl - raw_pct. Did Gemini's
    price reach that TP1 level while the trade was open?

Labels per trade: CONFIRMED, PRICE_MISMATCH, NOT_COVERED (coin not on Gemini or
outside its history), THIN_MARKET (Gemini traded too little that hour to judge:
high == low; seen on BNBUSD). TP1 adds TP1_REACHED / TP1_NOT_REACHED where it applies.
A mismatch is evidence to investigate, not proof of a bad record.

Usage:
  python3 price_check.py /root/tkempire/data/genesis/canonical_closed_trades.json
  python3 price_check.py LEDGER --tolerance 0.5 --json
"""
import argparse
import bisect
import json
import math
import sys
from datetime import datetime, timezone
from urllib.request import Request, urlopen

API = "https://api.gemini.com/v2/candles/{symbol}/1hr"
HOUR_MS = 3600 * 1000
# Genesis coin -> Gemini symbol. ADA, APT and TIA are not listed on Gemini.
SYMBOLS = {
    "BTC": "btcusd", "ETH": "ethusd", "SOL": "solusd", "BNB": "bnbusd",
    "DOGE": "dogeusd", "XRP": "xrpusd", "AVAX": "avaxusd", "LINK": "linkusd",
    "DOT": "dotusd", "ARB": "arbusd", "OP": "opusd", "INJ": "injusd",
    "LDO": None, "SUI": "suiusd", "TRX": "trxusd", "WLD": "wldusd",
    "HYPE": "hypeusd", "ENS": "ensusd",
}
VERIFY_TOLERANCE = 0.02   # percent points, same rule as ops/scorecard-v1


def fetch_candles(symbol, opener=urlopen):
    """Return {hour_start_ms: (open, high, low, close)} from Gemini's public API."""
    if not symbol.isalnum():
        raise ValueError("bad symbol")
    req = Request(API.format(symbol=symbol), headers={"User-Agent": "genesis-price-check-v1"})
    with opener(req, timeout=20) as resp:
        raw = resp.read(5_000_001)
    if len(raw) > 5_000_000:
        raise ValueError("response too large")
    out = {}
    for row in json.loads(raw):
        if not isinstance(row, list) or len(row) < 5:
            continue
        ts, o, h, l, c = row[:5]
        vals = [float(v) for v in (o, h, l, c)]
        if all(math.isfinite(v) and v > 0 for v in vals) and vals[2] <= vals[1]:
            out[int(ts) // HOUR_MS * HOUR_MS] = tuple(vals)
    return out


def parse_ms(value):
    if not isinstance(value, str) or not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def within(price, candle, tolerance_pct):
    _, high, low, _ = candle
    pad = tolerance_pct / 100.0
    return low * (1 - pad) <= price <= high * (1 + pad)


def raw_pct(trade):
    e, x = trade["entry_price"], trade["exit_price"]
    return (x - e) / e * 100 * (1 if trade["direction"] == "BUY" else -1)


def needs_tp1_check(trade):
    """True when pnl does not recompute from prices and the trade is a TP1 claim or a win."""
    if abs(raw_pct(trade) - trade["pnl"]) <= VERIFY_TOLERANCE:
        return False
    tp = trade.get("tp_hit")
    tp_claimed = tp is True or (type(tp) is int and tp >= 1)
    return tp_claimed or str(trade.get("result", "")).upper() == "WIN"


def check_trade(trade, candles, tolerance_pct):
    """Label one trade. candles: {hour_ms: (o, h, l, c)} or None if the coin is not covered."""
    e, x, p = trade.get("entry_price"), trade.get("exit_price"), trade.get("pnl")
    side = str(trade.get("direction") or "").upper()
    opened, closed = parse_ms(trade.get("opened_at")), parse_ms(trade.get("closed_at"))
    nums = all(type(v) in (int, float) and math.isfinite(v) for v in (e, x, p))
    if not candles or not nums or e <= 0 or side not in ("BUY", "SELL") or opened is None or closed is None:
        return {"label": "NOT_COVERED"}
    hours = sorted(candles)
    h_open, h_close = opened // HOUR_MS * HOUR_MS, closed // HOUR_MS * HOUR_MS
    if h_open not in candles or h_close not in candles or h_close < h_open:
        return {"label": "NOT_COVERED"}
    if any(candles[h][1] <= candles[h][2] for h in (h_open, h_close)):
        return {"label": "THIN_MARKET"}
    trade = dict(trade, direction=side)
    entry_ok = within(e, candles[h_open], tolerance_pct)
    exit_ok = within(x, candles[h_close], tolerance_pct)
    result = {"label": "CONFIRMED" if entry_ok and exit_ok else "PRICE_MISMATCH",
              "entry_ok": entry_ok, "exit_ok": exit_ok}
    if needs_tp1_check(trade):
        tp1_pct = 2 * p - raw_pct(trade)
        result["implied_tp1_pct"] = round(tp1_pct, 4)
        if tp1_pct <= 0:
            result["tp1"] = "TP1_NOT_REACHED"
        else:
            lo, hi = bisect.bisect_left(hours, h_open), bisect.bisect_right(hours, h_close)
            span = [candles[h] for h in hours[lo:hi]]
            pad = tolerance_pct / 100.0
            if side == "BUY":
                level = e * (1 + tp1_pct / 100)
                reached = max(c[1] for c in span) * (1 + pad) >= level
            else:
                level = e * (1 - tp1_pct / 100)
                reached = min(c[2] for c in span) * (1 - pad) <= level
            result["tp1"] = "TP1_REACHED" if reached else "TP1_NOT_REACHED"
    return result


def run(trades, tolerance_pct, fetch=fetch_candles):
    cache, rows = {}, []
    for t in trades:
        if not isinstance(t, dict):
            continue
        coin = str(t.get("coin") or "").upper()
        symbol = SYMBOLS.get(coin)
        if symbol and symbol not in cache:
            try:
                cache[symbol] = fetch(symbol)
            except Exception as exc:   # fail closed: an unreachable feed covers nothing
                print(f"warning: {symbol}: {exc}", file=sys.stderr)
                cache[symbol] = None
        r = check_trade(t, cache.get(symbol) if symbol else None, tolerance_pct)
        r.update(coin=coin, result=t.get("result"), closed_at=t.get("closed_at"))
        rows.append(r)
    return rows


def summarize(rows):
    def count(sel, key):
        out = {}
        for r in rows:
            if sel(r) and key in r:
                out[r[key]] = out.get(r[key], 0) + 1
        return out
    by_coin = {}
    for r in rows:
        c = by_coin.setdefault(r["coin"], {})
        c[r["label"]] = c.get(r["label"], 0) + 1
    return {"trades": len(rows),
            "labels": count(lambda r: True, "label"),
            "tp1_checks": count(lambda r: True, "tp1"),
            "tp1_checks_on_wins": count(lambda r: str(r.get("result")).upper() == "WIN", "tp1"),
            "by_coin": dict(sorted(by_coin.items()))}


def load(path):
    with open(path) as f:
        data = json.load(f)
    if isinstance(data, dict):
        return data.get("trades") or data.get("records") or []
    return data if isinstance(data, list) else []


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("path")
    ap.add_argument("--tolerance", type=float, default=0.5,
                    help="percent widening of each hourly range for venue basis (default 0.5)")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    if not (0 <= a.tolerance <= 5):
        print("--tolerance must be between 0 and 5", file=sys.stderr)
        return 2
    summary = summarize(run(load(a.path), a.tolerance))
    summary["tolerance_pct"] = a.tolerance
    if a.json:
        print(json.dumps(summary, indent=2))
        return 0
    print(f"GEMINI PRICE CHECK v1  {a.path}  (tolerance ±{a.tolerance}%)")
    for k in ("trades", "labels", "tp1_checks", "tp1_checks_on_wins"):
        print(f"  {k:20} {summary[k]}")
    print("  by_coin:")
    for coin, labels in summary["by_coin"].items():
        print(f"    {coin:6} {labels}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
