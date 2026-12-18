"""Gold candles from Hyperliquid's public API (xyz:GOLD perpetual). No keys."""
from __future__ import annotations

import json
import urllib.request

URL = "https://api.hyperliquid.xyz/info"
COIN = "xyz:GOLD"
STEP_MS = 300_000          # 5m candles: about 17 days of history per request
MAX_CANDLES = 5000


def fetch(start_ms: int, end_ms: int, timeout: float = 20.0) -> list[dict]:
    body = json.dumps({"type": "candleSnapshot",
                       "req": {"coin": COIN, "interval": "5m", "startTime": int(start_ms), "endTime": int(end_ms)}}).encode()
    req = urllib.request.Request(URL, data=body, headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        if r.status != 200:
            raise RuntimeError(f"price feed HTTP {r.status}")
        raw = r.read(5_000_000)
    rows = json.loads(raw)
    if not isinstance(rows, list):
        raise RuntimeError("price feed returned no candle list")
    out = []
    for row in rows:
        try:
            c = {"t": int(row["t"]), "o": float(row["o"]), "h": float(row["h"]), "l": float(row["l"]), "c": float(row["c"])}
        except (KeyError, TypeError, ValueError):
            continue
        if c["h"] >= max(c["o"], c["c"]) and c["l"] <= min(c["o"], c["c"]) and c["l"] > 0:
            out.append(c)
    out.sort(key=lambda c: c["t"])
    return out
