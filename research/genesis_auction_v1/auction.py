"""Genesis Auction Intelligence v1: pure, offline, research-only feature extraction.
No broker clients, engine imports, writes, network calls or execution authority.
All time fields are UTC epoch milliseconds; decimal inputs are strings or integers.
"""
from dataclasses import dataclass
from decimal import Decimal, localcontext
from typing import Iterable

DAY = 86_400_000
HOUR = 3_600_000
TARGET = Decimal("0.70")
MAX_BINS = 20_000
AUTHORITY = "RESEARCH_ONLY"


class Unqualified(ValueError):
    """Missing, ambiguous, invalid or incomplete research evidence."""


def ms(x):
    if type(x) is not int or x < 0:
        raise Unqualified("invalid timestamp")
    return x


def number(x, positive=True):
    if type(x) not in (str, int, Decimal):
        raise Unqualified("decimal inputs must be exact")
    try:
        d = Decimal(x)
    except (ArithmeticError, ValueError) as exc:
        raise Unqualified("invalid decimal") from exc
    if (not d.is_finite() or len(d.as_tuple().digits) > 24
            or not -12 <= d.as_tuple().exponent <= 12
            or abs(d) > Decimal("1e15") or (positive and d <= 0)):
        raise Unqualified("decimal outside supported range")
    return d


@dataclass(frozen=True)
class Trade:
    venue: str
    asset: str
    event_ms: int
    received_ms: int
    tid: int
    price: str
    size: str


@dataclass(frozen=True)
class Coverage:
    """A collector's as-of coverage attestation, not inferred from trade counts."""
    venue: str
    asset: str
    start_ms: int
    end_ms: int
    known_ms: int
    verified: bool
    evidence_id: str
    gaps: tuple = ()  # half-open intervals in event time


@dataclass(frozen=True)
class Profile:
    venue: str
    asset: str
    start_ms: int
    end_ms: int
    asof_ms: int
    bin_width: Decimal
    poc: Decimal           # midpoint of highest-volume bin
    val: Decimal           # lower edge (inclusive)
    vah: Decimal           # upper edge (exclusive)
    total_volume: Decimal
    value_volume: Decimal
    trade_count: int
    evidence_id: str
    bins: tuple


def require_coverage(c, start, end, cutoff):
    if (not c.venue or not c.asset or not c.evidence_id or c.verified is not True
            or not ms(c.start_ms) <= start < end <= ms(c.end_ms)
            or not c.end_ms <= ms(c.known_ms) <= cutoff):
        raise Unqualified("coverage unverified or unavailable as of cutoff")
    for a, b in c.gaps:
        if not ms(a) < ms(b):
            raise Unqualified("invalid gap")
        if a < end and b > start:
            raise Unqualified("coverage gap")


def build_profile(trades: Iterable[Trade], coverage: Coverage,
                  start_ms: int, end_ms: int, asof_ms: int, bin_width):
    """Aggregate exact executed base quantity. Never distribute candle volume."""
    start, end, cutoff = map(ms, (start_ms, end_ms, asof_ms))
    if not start < end <= cutoff:
        raise Unqualified("invalid or future window")
    require_coverage(coverage, start, end, cutoff)
    width = number(bin_width)
    hist, seen = {}, {}
    with localcontext() as ctx:
        ctx.prec = 64
        for t in trades:
            if (t.venue, t.asset) != (coverage.venue, coverage.asset):
                continue
            event, received = ms(t.event_ms), ms(t.received_ms)
            if not start <= event < end or received > cutoff:
                continue  # future or late-arriving data cannot alter past decisions
            if received < event or type(t.tid) is not int or t.tid < 0:
                raise Unqualified("invalid trade identity or clock")
            px, sz = number(t.price), number(t.size)
            # Hyperliquid globally unique identity: block time, coin, tid.
            key = (t.venue, t.asset, event, t.tid)
            if key in seen:
                if seen[key] != (px, sz):
                    raise Unqualified("conflicting duplicate trade")
                continue
            seen[key] = (px, sz)
            k = int(px // width)
            hist[k] = hist.get(k, Decimal(0)) + sz
        if not hist:
            raise Unqualified("empty trade window")
        low, high = min(hist), max(hist)
        if high - low + 1 > MAX_BINS:
            raise Unqualified("bin range exceeds research bound")
        # Stable tie policy: lower-priced POC, then lower neighbor on equal volume.
        poc = min(hist, key=lambda k: (-hist[k], k))
        total = sum(hist.values(), Decimal(0))
        lo = hi = poc
        value = hist[poc]
        while value < TARGET * total:
            left = hist.get(lo - 1, Decimal(0)) if lo > low else None
            right = hist.get(hi + 1, Decimal(0)) if hi < high else None
            if left is not None and (right is None or left >= right):
                lo -= 1
                value += left
            elif right is not None:
                hi += 1
                value += right
            else:
                raise Unqualified("value area expansion failed")
        return Profile(coverage.venue, coverage.asset, start, end, cutoff, width,
                       (Decimal(poc) + Decimal("0.5")) * width,
                       Decimal(lo) * width, Decimal(hi + 1) * width, total,
                       value, len(seen), coverage.evidence_id,
                       tuple(sorted((Decimal(k) * width, v) for k, v in hist.items())))


def reference_profiles(trades, coverage, cutoff_ms, bin_width):
    """Freeze profiles before the first of two confirmation bars.
    The seven-day warm-up and preceding UTC session are mandatory here.
    """
    cutoff = ms(cutoff_ms)
    day = cutoff // DAY * DAY
    rows = tuple(trades)
    windows = {"rolling_24h": (cutoff - DAY, cutoff),
               "previous_utc_day": (day - DAY, day),
               "rolling_7d": (cutoff - 7 * DAY, cutoff),
               "prior_24h": (cutoff - 2 * DAY, cutoff - DAY)}
    return {name: build_profile(rows, coverage, start, end, cutoff, bin_width)
            for name, (start, end) in windows.items()}


@dataclass(frozen=True)
class Bar:
    venue: str
    asset: str
    start_ms: int
    end_ms: int
    received_ms: int
    low: str
    high: str
    close: str
    verified_closed: bool


def checked_bar(bar, decision):
    if (bar.verified_closed is not True or not ms(bar.start_ms) < ms(bar.end_ms)
            <= ms(bar.received_ms) <= decision or bar.end_ms - bar.start_ms != HOUR):
        raise Unqualified("bar not qualified and closed at decision time")
    lo, hi, close = map(number, (bar.low, bar.high, bar.close))
    if not lo <= close <= hi:
        raise Unqualified("invalid bar geometry")
    return lo, hi, close


def poc_migration(current, prior):
    if ((current.venue, current.asset, current.bin_width)
            != (prior.venue, prior.asset, prior.bin_width)
            or prior.end_ms != current.start_ms
            or current.end_ms - current.start_ms != prior.end_ms - prior.start_ms
            or prior.asof_ms > current.asof_ms):
        raise Unqualified("incomparable POC windows")
    return ("UP" if current.poc > prior.poc else
            "DOWN" if current.poc < prior.poc else "FLAT")


def classify(profile, previous, current, decision_ms):
    """Two closed 1h closes for acceptance; wick-and-return for rejection."""
    decision = ms(decision_ms)
    for bar in (previous, current):
        if (bar.venue, bar.asset) != (profile.venue, profile.asset):
            raise Unqualified("market mismatch")
    if (profile.end_ms > previous.start_ms or profile.asof_ms > previous.start_ms
            or previous.end_ms != current.start_ms):
        raise Unqualified("look-ahead or noncontiguous confirmation bars")
    _, _, prior_close = checked_bar(previous, decision)
    lo, hi, close = checked_bar(current, decision)
    if decision - current.end_ms > HOUR:
        raise Unqualified("stale confirmation bar")
    if prior_close >= profile.vah and close >= profile.vah:
        return "ACCEPT_ABOVE"
    if prior_close < profile.val and close < profile.val:
        return "ACCEPT_BELOW"
    inside = profile.val <= close < profile.vah
    below, above = inside and lo < profile.val, inside and hi >= profile.vah
    if below and above:
        return "AMBIGUOUS"
    if below:
        return "REJECT_VAL"
    if above:
        return "REJECT_VAH"
    return "IN_VALUE" if inside else "OUTSIDE_UNCONFIRMED"


def shadow_record(decision_id, baseline_side, decision_ms, profiles, previous, current):
    """Attach research tags only; never modify a baseline score or decision."""
    if not isinstance(decision_id, str) or not decision_id or baseline_side not in ("BUY", "SELL"):
        raise Unqualified("invalid baseline identity")
    cutoff = ms(previous.start_ms)
    day = cutoff // DAY * DAY
    expected = {"rolling_24h": (cutoff - DAY, cutoff),
                "previous_utc_day": (day - DAY, day),
                "rolling_7d": (cutoff - 7 * DAY, cutoff),
                "prior_24h": (cutoff - 2 * DAY, cutoff - DAY)}
    if set(profiles) != set(expected):
        raise Unqualified("all four frozen profiles required")
    profile = profiles["rolling_24h"]
    for key, (start, end) in expected.items():
        item = profiles[key]
        if ((item.venue, item.asset, item.bin_width)
                != (profile.venue, profile.asset, profile.bin_width)
                or (item.start_ms, item.end_ms, item.asof_ms) != (start, end, cutoff)
                or not item.evidence_id):
            raise Unqualified("inconsistent frozen profile")
    patterns = {k: classify(profiles[k], previous, current, decision_ms)
                for k in ("rolling_24h", "previous_utc_day", "rolling_7d")}
    pattern = patterns["rolling_24h"]
    direction = {"ACCEPT_ABOVE": "BUY", "REJECT_VAL": "BUY",
                 "ACCEPT_BELOW": "SELL", "REJECT_VAH": "SELL"}.get(pattern)
    return {"authority": AUTHORITY, "decision_id": decision_id, "decision_ms": decision_ms,
            "baseline_side": baseline_side, "venue": profile.venue, "asset": profile.asset,
            "pattern": pattern, "window_patterns": patterns,
            "poc_migration": poc_migration(profile, profiles["prior_24h"]),
            "alignment": "NEUTRAL" if direction is None else
                         "ALIGNED" if direction == baseline_side else "OPPOSED",
            "profile_asof_ms": profile.asof_ms,
            "levels": {k: {"poc": str(v.poc), "val": str(v.val), "vah": str(v.vah),
                           "coverage_evidence": v.evidence_id}
                       for k, v in profiles.items()}}


def evaluate_holdout(baseline, shadow, start_ms, end_ms, evaluated_ms):
    """Descriptive paired comparison on verified *existing* baseline outcomes.
    Baseline rows: decision_id, decision_ms, closed_ms, side, venue, asset,
    net_bps (after all costs), outcome_verified. No simulated fills or optimization.
    """
    start, end, evaluated = map(ms, (start_ms, end_ms, evaluated_ms))
    if not start < end <= evaluated:
        raise Unqualified("invalid holdout")
    tags = {}
    for row in shadow:
        k = row["decision_id"]
        if k in tags or row["authority"] != AUTHORITY:
            raise Unqualified("duplicate or nonresearch shadow record")
        tags[k] = row
    groups = {k: [] for k in ("BASELINE_ALL", "COVERED_BASELINE", "ALIGNED", "OPPOSED", "NEUTRAL")}
    seen = set()
    missing, unresolved = 0, 0
    for row in baseline:
        k, t = row["decision_id"], ms(row["decision_ms"])
        if not start <= t < end:
            continue
        if k in seen:
            raise Unqualified("duplicate baseline identity")
        seen.add(k)
        if (row.get("outcome_verified") is not True or row.get("closed_ms") is None
                or not t <= ms(row["closed_ms"]) <= evaluated):
            unresolved += 1
            continue
        pnl = number(row["net_bps"], positive=False)
        groups["BASELINE_ALL"].append(pnl)
        tag = tags.get(k)
        if tag is None:
            missing += 1
            continue
        if ((tag["decision_ms"], tag["baseline_side"], tag["venue"], tag["asset"])
                != (t, row["side"], row["venue"], row["asset"])
                or tag["profile_asof_ms"] >= t
                or tag["alignment"] not in ("ALIGNED", "OPPOSED", "NEUTRAL")):
            raise Unqualified("shadow/baseline mismatch")
        groups["COVERED_BASELINE"].append(pnl)
        groups[tag["alignment"]].append(pnl)
    def stats(values):
        n = len(values)
        return {"n": n, "net_bps_sum": str(sum(values, Decimal(0))),
                "mean_net_bps": str(sum(values, Decimal(0)) / n) if n else None,
                "wins": sum(v > 0 for v in values), "losses": sum(v < 0 for v in values),
                "breakevens": sum(v == 0 for v in values)}
    return {"authority": AUTHORITY, "status": "DIAGNOSTIC_ONLY",
            "missing_profile": missing, "unresolved_outcomes": unresolved,
            "holdout_start_ms": start, "holdout_end_ms": end,
            "groups": {k: stats(v) for k, v in groups.items()}}
