"""Genesis Auction Intelligence v1: pure, offline, research-only feature extraction.
No broker clients, engine imports, writes, network calls or execution authority.
All time fields are UTC epoch milliseconds; decimal inputs are strings or integers.
"""
import json
import random
from dataclasses import dataclass
from decimal import Decimal, localcontext
from typing import Iterable

DAY = 86_400_000
HOUR = 3_600_000
TARGET = Decimal("0.70")
MAX_BINS = 20_000
# F1: declared tolerance for collector clock behind venue clock. Within it a trade is kept and the
# skew is recorded; beyond it the window is unqualified (clock integrity cannot be assumed).
MAX_CLOCK_SKEW_MS = 1_000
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
    skewed_trades: int = 0       # trades received before their exchange time (within tolerance)
    max_clock_skew_ms: int = 0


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
                  start_ms: int, end_ms: int, asof_ms: int, bin_width,
                  max_skew_ms: int = MAX_CLOCK_SKEW_MS):
    """Aggregate exact executed base quantity. Never distribute candle volume."""
    start, end, cutoff = map(ms, (start_ms, end_ms, asof_ms))
    if not start < end <= cutoff:
        raise Unqualified("invalid or future window")
    require_coverage(coverage, start, end, cutoff)
    width = number(bin_width)
    skew_limit = ms(max_skew_ms)
    hist, seen = {}, {}
    skewed, worst_skew = 0, 0
    with localcontext() as ctx:
        ctx.prec = 64
        for t in trades:
            if (t.venue, t.asset) != (coverage.venue, coverage.asset):
                continue
            event, received = ms(t.event_ms), ms(t.received_ms)
            if not start <= event < end or received > cutoff:
                continue  # future or late-arriving data cannot alter past decisions
            if type(t.tid) is not int or t.tid < 0:
                raise Unqualified("invalid trade identity")
            if received < event:
                if event - received > skew_limit:
                    raise Unqualified("collector clock skew beyond declared tolerance")
                skewed += 1
                worst_skew = max(worst_skew, event - received)
            px, sz = number(t.price), number(t.size)
            # F2: a tid identifies one trade on its market. The same tid reported again must agree on
            # block time, price and size; any disagreement (even 1 ms of time precision between a
            # live socket and a backfill) is a conflict, never additional volume.
            key = (t.venue, t.asset, t.tid)
            if key in seen:
                if seen[key] != (event, px, sz):
                    raise Unqualified("conflicting duplicate trade")
                continue
            seen[key] = (event, px, sz)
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
                       tuple(sorted((Decimal(k) * width, v) for k, v in hist.items())),
                       skewed, worst_skew)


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
            <= ms(bar.received_ms) <= decision or bar.end_ms - bar.start_ms != HOUR
            or bar.start_ms % HOUR != 0):  # F3: the scanner's closed, UTC-hour-aligned 1h bars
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


def load_ledger_json(text):
    """F4: parse a JSON baseline ledger losslessly. Numbers become Decimal (never binary floats),
    so net_bps keeps exactly the digits the ledger wrote. Returns the parsed object unchanged."""
    if not isinstance(text, str):
        raise Unqualified("ledger must be JSON text")
    try:
        return json.loads(text, parse_float=Decimal, parse_int=int,
                          parse_constant=lambda c: (_ for _ in ()).throw(Unqualified("nonfinite number")))
    except ValueError as exc:
        raise Unqualified("invalid ledger JSON") from exc


def max_drawdown(values):
    """Largest peak-to-trough fall of cumulative net bps, in the order given (chronological)."""
    peak = cum = worst = Decimal(0)
    for v in values:
        cum += v
        peak = max(peak, cum)
        worst = max(worst, peak - cum)
    return worst


def block_bootstrap_mean(dated, block_ms=DAY, iterations=2_000, seed=20261211):
    """F5: time-block bootstrap of the per-trade mean. Blocks are fixed calendar blocks (default one
    UTC day) so trades on the same day are resampled together. Deterministic for a given seed.
    Returns (low, high) of the 95% interval, or None with fewer than two blocks."""
    if ms(block_ms) <= 0 or type(iterations) is not int or iterations < 100:
        raise Unqualified("invalid bootstrap parameters")
    blocks = {}
    for t, v in dated:
        blocks.setdefault(t // block_ms, []).append(v)
    keys = sorted(blocks)
    if len(keys) < 2:
        return None
    rnd, means = random.Random(seed), []
    for _ in range(iterations):
        total, n = Decimal(0), 0
        for _ in keys:
            vals = blocks[keys[rnd.randrange(len(keys))]]
            total += sum(vals, Decimal(0))
            n += len(vals)
        means.append(total / n)
    means.sort()
    return means[int(0.025 * (iterations - 1))], means[int(0.975 * (iterations - 1))]


@dataclass(frozen=True)
class FrozenBinWidths:
    """F6: per-instrument bin widths chosen from the training interval only and frozen before the
    holdout. width_for() refuses any decision that is not after both the training end and the freeze."""
    widths: tuple          # ((venue, asset, width_str), ...)
    train_start_ms: int
    train_end_ms: int
    frozen_at_ms: int
    rule: str

    def width_for(self, venue, asset, decision_ms):
        t = ms(decision_ms)
        if not ms(self.train_start_ms) < ms(self.train_end_ms) <= ms(self.frozen_at_ms) <= t:
            raise Unqualified("bin width not frozen before this decision")
        for v, a, w in self.widths:
            if (v, a) == (venue, asset):
                return number(w)
        raise Unqualified("no preregistered bin width for this market")


def select_bin_width(trades, coverage, train_start_ms, train_end_ms, asof_ms, candidates, target_bins=50):
    """F6: preregistered, outcome-blind rule. For each whole UTC day of the training interval take the
    traded price range (max - min); width = the smallest candidate >= median daily range / target_bins.
    Uses prices only (never baseline outcomes) and only trades inside the training interval that
    were received by asof_ms, the moment the selection is made and frozen (asof_ms >= train end)."""
    start, end, asof = ms(train_start_ms), ms(train_end_ms), ms(asof_ms)
    if not start < end <= asof or end - start < DAY or type(target_bins) is not int or target_bins < 5:
        raise Unqualified("invalid training interval or target")
    require_coverage(coverage, start, end, asof)
    cands = sorted(number(c) for c in candidates)
    if not cands:
        raise Unqualified("no candidate widths")
    days = {}
    for t in trades:
        if (t.venue, t.asset) != (coverage.venue, coverage.asset):
            continue
        e = ms(t.event_ms)
        if not start <= e < end or ms(t.received_ms) > asof:
            continue
        px = number(t.price)
        lo, hi = days.get(e // DAY, (px, px))
        days[e // DAY] = (min(lo, px), max(hi, px))
    full = [hi - lo for d, (lo, hi) in days.items() if d * DAY >= start and (d + 1) * DAY <= end]
    if not full:
        raise Unqualified("no complete training day")
    full.sort()
    mid = len(full) // 2
    median = full[mid] if len(full) % 2 else (full[mid - 1] + full[mid]) / 2
    want = median / target_bins
    for c in cands:
        if c >= want:
            return c
    return cands[-1]


def evaluate_holdout(baseline, shadow, start_ms, end_ms, evaluated_ms,
                     block_ms=DAY, iterations=2_000, seed=20261211):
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
        pnl = (t, pnl)   # keep decision time for chronological drawdown and time-block bootstrap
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
    def stats(dated):
        dated = sorted(dated, key=lambda x: x[0])
        values = [v for _, v in dated]
        n = len(values)
        ci = block_bootstrap_mean(dated, block_ms, iterations, seed) if n else None
        return {"n": n, "net_bps_sum": str(sum(values, Decimal(0))),
                "mean_net_bps": str(sum(values, Decimal(0)) / n) if n else None,
                "wins": sum(v > 0 for v in values), "losses": sum(v < 0 for v in values),
                "breakevens": sum(v == 0 for v in values),
                "max_drawdown_bps": str(max_drawdown(values)),
                "bootstrap_ci_95": None if ci is None else [str(ci[0]), str(ci[1])],
                "bootstrap": {"block_ms": block_ms, "iterations": iterations, "seed": seed}}
    return {"authority": AUTHORITY, "status": "DIAGNOSTIC_ONLY",
            "missing_profile": missing, "unresolved_outcomes": unresolved,
            "holdout_start_ms": start, "holdout_end_ms": end,
            "groups": {k: stats(v) for k, v in groups.items()}}
