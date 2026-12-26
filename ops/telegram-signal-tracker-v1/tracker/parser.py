"""Turn a Telegram channel post into a trade signal, or None.

Only complete setups count: a side (BUY/SELL), at least one entry, at least one
take profit and a stop loss, in a consistent order. Progress posts such as
"60+ PIPS RUNNING" or "Take Profit 1 : (150) Pips Complete" are not signals and
are ignored: the tracker scores trades against real prices, not the channel's
own claims.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field, asdict

NUM = r"(\d{3,6}(?:\.\d+)?)"

_GOLD = re.compile(r"\b(xau\s*/?\s*usd|gold)\b", re.I)
_SIDE = re.compile(r"\b(buy|sell)\b", re.I)
_LIMIT = re.compile(r"\blimit\b", re.I)
# "SELL NOW 3680/3683" or "BUY NOW 3650 - 3647"
_NOW = re.compile(r"\b(?:buy|sell)\s+now\s*[:@]?\s*" + NUM + r"(?:\s*[/\-–]\s*" + NUM + r")?", re.I)
_ENTRY = re.compile(r"\b(?:entry(?:\s*price)?|second\s+limit|third\s+limit)\s*[:：@]?\s*" + NUM, re.I)
# "TP 3676", "TP1: 3690", "Take Profit 2: 3685". A number must follow directly,
# so "Take Profit 1 : (150) Pips Complete" and "TP1: 🛫" do not match.
_TP = re.compile(r"\b(?:tp|take\s*profit)(?:\s*\d(?=\s*[:：]|\s+\d{3}))?\s*[:：]?\s*" + NUM + r"(?!\s*\)?\s*pips)", re.I)
_SL = re.compile(r"\b(?:sl|stop\s*loss)\s*[:：]?\s*" + NUM + r"\b", re.I)


@dataclass
class Signal:
    asset: str
    side: str            # "BUY" or "SELL"
    order: str           # "MARKET" (now) or "LIMIT"
    entries: list[float]
    tps: list[float]
    sl: float
    raw: str = field(repr=False, default="")

    def to_dict(self) -> dict:
        d = asdict(self)
        d.pop("raw", None)
        return d


def _nums(pattern: re.Pattern, text: str) -> list[float]:
    out = []
    for m in pattern.finditer(text):
        for g in m.groups():
            if g is not None:
                out.append(float(g))
    return out


def _dedupe(xs: list[float]) -> list[float]:
    seen, out = set(), []
    for x in xs:
        if x not in seen:
            seen.add(x)
            out.append(x)
    return out


def parse(text: str) -> Signal | None:
    if not text or not _GOLD.search(text):
        return None
    sides = {m.group(1).upper() for m in _SIDE.finditer(text)}
    if len(sides) != 1:
        return None
    side = sides.pop()

    now = _NOW.search(text)
    if now:
        order = "MARKET"
        entries = [float(g) for g in now.groups() if g is not None]
    else:
        order = "LIMIT" if _LIMIT.search(text) or _ENTRY.search(text) else "MARKET"
        entries = _nums(_ENTRY, text)
    entries = _dedupe(entries)
    tps = _dedupe(_nums(_TP, text))
    sls = _dedupe(_nums(_SL, text))
    if not entries or not tps or len(sls) != 1:
        return None
    sl = sls[0]

    first = entries[0]
    if side == "SELL":
        if not (sl > first and all(tp < first for tp in tps)):
            return None
        tps = sorted(tps, reverse=True)       # nearest target first
    else:
        if not (sl < first and all(tp > first for tp in tps)):
            return None
        tps = sorted(tps)
    # Gold sanity: every level within 15% of the first entry.
    if any(abs(x - first) / first > 0.15 for x in entries + tps + [sl]):
        return None
    return Signal("GOLD", side, order, entries, tps, sl, raw=text)
