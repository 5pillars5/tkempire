"""Isolated Genesis Continuous Learning Integrity v2, research only.

No production imports, environment reads, service commands, network, orders,
policy publication, or state writes. All strategies are hypothetical.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta
from decimal import Decimal, InvalidOperation, localcontext
import hashlib
import json
import random
import re
from statistics import mean

ASSETS = tuple("ADA APT ARB AVAX BNB BTC DOGE DOT ETH INJ LINK OP SOL TIA XRP".split())
BLOCKED = frozenset(("ADA", "AVAX", "INJ", "LINK", "TIA"))
ACTIONS = ("NONE", "BUY", "SELL")
RULES = ("ABSTAIN", "MOMENTUM", "REVERSAL")
VERSION = "GENESIS_CONTINUOUS_LEARNING_V2"
# Predeclared research defaults. Changing them requires a new experiment.
MIN_TRAIN_DAYS = 21
MIN_HOLDOUT_DAYS = 30
MIN_RULE_TRADES = 30
MIN_RULE_DAYS = 10
MIN_HOLDOUT_TRADES = 30
MIN_HOLDOUT_TRADE_DAYS = 10
HOUR = 3600
OFFSET = 300
HORIZON = 1800
QUOTE_LAG = 60
ROUND_TRIP_COST_BPS = 16
SIGNAL_BPS = 15
MAX_INPUT_ROWS = 200000
BOOTSTRAP_DRAWS = 1000
BLOCK_DAYS = 3
PINNED_BASELINE = {
    "bot.py": "6c3409c36a369aba1d0e6b9492acbcafa7abe8d6b88d06671fc5ab8729f6596d",
    "confidence_engine.py": "cdf4e5d47903fa63ee5e20c0d06f90ad9bdfb419a15a33d7b637afa9af2cfdcd",
    "online_learning_runtime.py": "186d8941ee7da46707f7eefa9627933c8d6fa27d4feab4ba62cb033358360925",
    "canonical_coin_risk_v1.py": "fe0bd411d8d79dbd0baa77aadf530ccee4b401c2c3a3e0c34aa763140e65f3bc",
    "execution_config.py": "15b97ef972fe8b3d914b9a292a2fe6a0435ed89f0e73f4f606b43a03ae1400b1",
}
SHA = re.compile(r"[a-f0-9]{64}")
IDENT = re.compile(r"[A-Za-z0-9_.:-]{1,160}")


class Unqualified(ValueError):
    """Only constant error codes are emitted by the CLI."""


def require(ok, code):
    if not ok:
        raise Unqualified(code)


def sha(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(",", ":"),
                                    allow_nan=False).encode()).hexdigest()


def timestamp(v):
    require(type(v) is str, "TIME_INVALID")
    try:
        d = datetime.fromisoformat(v.replace("Z", "+00:00"))
        require(d.tzinfo is not None, "TIME_ZONE_MISSING")
        return d.astimezone(timezone.utc)
    except (ValueError, OverflowError):
        raise Unqualified("TIME_INVALID") from None


def number(v, *, positive=False, nonnegative=False):
    # JSON decimal strings, never binary floats or bools.
    require(type(v) is str and len(v) <= 48
            and re.fullmatch(r"-?[0-9]+(?:\.[0-9]{1,18})?", v), "NUMBER_INVALID")
    try:
        n = Decimal(v)
    except InvalidOperation:
        raise Unqualified("NUMBER_INVALID") from None
    require(n.is_finite() and abs(n) <= Decimal("1000000000000"), "NUMBER_RANGE")
    require(not positive or n > 0, "NUMBER_NOT_POSITIVE")
    require(not nonnegative or n >= 0, "NUMBER_NEGATIVE")
    return n


def identity(v):
    require(type(v) is str and IDENT.fullmatch(v), "IDENTITY_INVALID")
    return v


def hash_value(v):
    require(type(v) is str and SHA.fullmatch(v), "HASH_INVALID")
    return v


def require_keys(obj, keys, code):
    require(type(obj) is dict and set(obj) == set(keys), code)


def day(t):
    return t.date().isoformat()


def plan_info(plan):
    require_keys(plan, ("schema", "frozen_at", "train_start", "train_end",
                        "holdout_start", "holdout_end", "baseline_sources",
                        "baseline_config_sha256"), "PLAN_FIELDS")
    require(plan["schema"] == VERSION, "PLAN_VERSION")
    require(plan["baseline_sources"] == PINNED_BASELINE, "BASELINE_PIN_MISMATCH")
    hash_value(plan["baseline_config_sha256"])
    frozen, start, end, hstart, hend = (timestamp(plan[k]) for k in
        ("frozen_at", "train_start", "train_end", "holdout_start", "holdout_end"))
    require(frozen <= start < end and end + timedelta(days=1) <= hstart < hend,
            "PLAN_TIME_ORDER")
    require(all(t.hour == t.minute == t.second == t.microsecond == 0
                for t in (start, end, hstart, hend)), "WINDOW_ALIGNMENT")
    require(MIN_TRAIN_DAYS <= (end-start).days <= 180
            and MIN_HOLDOUT_DAYS <= (hend-hstart).days <= 180, "WINDOW_LENGTH")
    return start, end, hstart, hend


def slots(start, end):
    t = start + timedelta(seconds=OFFSET)
    while t < end:
        for asset in ASSETS:
            yield (t, asset)
        t += timedelta(seconds=HOUR)


def quote(row, start, end):
    require_keys(row, ("at", "known_at", "bid", "ask"), "QUOTE_FIELDS")
    at, known = timestamp(row["at"]), timestamp(row["known_at"])
    require(start <= at <= end and at <= known <= at + timedelta(seconds=QUOTE_LAG),
            "QUOTE_TIME")
    bid, ask = number(row["bid"], positive=True), number(row["ask"], positive=True)
    require(bid <= ask and ask / bid <= Decimal("1.10"), "QUOTE_SPREAD")
    return bid, ask, known


def decision(row, config_hash):
    """Validate point-in-time features and score both hypothetical directions.

    The recorded baseline action is not recomputed, altered or published.
    All results use an identical 30-minute quote benchmark, not actual exits.
    """
    require_keys(row, ("asset", "decision_at", "baseline_known_at", "baseline_action",
                       "baseline_config_sha256", "candles", "entry", "exit",
                       "carry_buy_bps", "carry_sell_bps", "carry_known_at"),
                 "DECISION_FIELDS")
    asset, t = row["asset"], timestamp(row["decision_at"])
    require(type(asset) is str and asset in ASSETS, "ASSET_INVALID")
    require(t.minute == 5 and t.second == t.microsecond == 0, "SLOT_ALIGNMENT")
    require(row["baseline_action"] in ACTIONS, "BASELINE_ACTION_INVALID")
    require(row["baseline_config_sha256"] == config_hash, "CONFIG_PIN_MISMATCH")
    # Recorded action must have been available at the decision, not backfilled.
    require(t-timedelta(seconds=QUOTE_LAG) <= timestamp(row["baseline_known_at"]) <= t,
            "BASELINE_LOOKAHEAD")
    candles = row["candles"]
    require(type(candles) is list and len(candles) == 12, "CANDLE_COUNT")
    close = []
    hour = t-timedelta(seconds=OFFSET)
    for i, c in enumerate(candles):
        require_keys(c, ("end", "known_at", "close"), "CANDLE_FIELDS")
        end, known = timestamp(c["end"]), timestamp(c["known_at"])
        require(end == hour-timedelta(hours=11-i), "CANDLE_GAP_OR_ORDER")
        require(end <= known <= t, "CANDLE_LOOKAHEAD")
        close.append(number(c["close"], positive=True))
    momentum = (close[-1]/close[-7]-1)*10000
    direction = "BUY" if momentum >= SIGNAL_BPS else "SELL" if momentum <= -SIGNAL_BPS else "NONE"
    opposite = {"BUY": "SELL", "SELL": "BUY", "NONE": "NONE"}[direction]
    b0, a0, k0 = quote(row["entry"], t+timedelta(seconds=1),
                       t+timedelta(seconds=QUOTE_LAG))
    b1, a1, k1 = quote(row["exit"], t+timedelta(seconds=HORIZON),
                       t+timedelta(seconds=HORIZON+QUOTE_LAG))
    carry_at = timestamp(row["carry_known_at"])
    require(t+timedelta(seconds=HORIZON) <= carry_at <= t+timedelta(seconds=HORIZON+2*QUOTE_LAG),
            "CARRY_TIME")
    carry_buy = number(row["carry_buy_bps"], nonnegative=True)
    carry_sell = number(row["carry_sell_bps"], nonnegative=True)
    require(max(carry_buy, carry_sell) <= 1000, "CARRY_RANGE")
    # Equal entry notional, bid/ask cost plus conservative fixed round-trip
    # fee/slippage assumption, nonnegative carry. No modeled credits.
    net = {"NONE": Decimal(0),
           "BUY": (b1/a0-1)*10000-ROUND_TRIP_COST_BPS-carry_buy,
           "SELL": (1-a1/b0)*10000-ROUND_TRIP_COST_BPS-carry_sell}
    return {"asset": asset, "time": t, "outcome_known_at": max(k0,k1,carry_at),
            "baseline": row["baseline_action"], "rules": {"ABSTAIN": "NONE",
            "MOMENTUM": direction, "REVERSAL": opposite}, "net": net}


def ingest(rows, plan, start, end):
    require(type(rows) is list and len(rows) <= MAX_INPUT_ROWS, "ROWS_INVALID")
    expected = set(slots(start, end))
    found = {}
    for row in rows:
        require(type(row) is dict, "ROW_INVALID")
        asset = row.get("asset")
        require(type(asset) is str, "ASSET_INVALID")
        key = (timestamp(row.get("decision_at")), asset)
        require(key in expected, "UNEXPECTED_SLOT")
        require(key not in found, "DUPLICATE_SLOT")
        record = decision(row, plan["baseline_config_sha256"])
        require(record["outcome_known_at"] < end, "OUTCOME_CROSSES_WINDOW")
        found[key] = record
    require(len(found) == len(expected), "INCOMPLETE_COVERAGE")
    return [found[k] for k in sorted(expected)]


def select_rules(training):
    """Choose at most one predefined hypothesis per asset, training only."""
    chosen = {}
    diagnostics = {}
    for asset in ASSETS:
        rows = [r for r in training if r["asset"] == asset]
        best = Decimal(0)
        selected = "ABSTAIN"
        for rule in ("MOMENTUM", "REVERSAL"):
            trades = [r for r in rows if r["rules"][rule] != "NONE"]
            n = len(trades)
            days = len({day(r["time"]) for r in trades})
            # Selection uses returns per opportunity, including all abstentions.
            total = sum((r["net"][r["rules"][rule]] for r in rows), Decimal(0))
            diagnostics[(asset, rule)] = (n, days, total)
            if n >= MIN_RULE_TRADES and days >= MIN_RULE_DAYS and total > best:
                selected, best = rule, total
        chosen[asset] = selected
    return chosen


def lower_block_bound(values):
    """Deterministic moving-block resampling of paired DAILY portfolio returns."""
    if len(values) < MIN_HOLDOUT_DAYS or len(values) < BLOCK_DAYS:
        return None
    rng = random.Random(20261213)
    n = len(values)
    blocks = [values[i:i+BLOCK_DAYS] for i in range(n-BLOCK_DAYS+1)]
    results = []
    for _ in range(BOOTSTRAP_DRAWS):
        sampled = []
        while len(sampled) < n:
            sampled.extend(rng.choice(blocks))
        results.append(sum(sampled[:n], Decimal(0))/n)
    results.sort()
    return results[int(0.025*(len(results)-1))]


def metrics(values, trades):
    # Daily equal-budget modeled portfolio, additive bps, not compounded equity.
    total, peak, dd = Decimal(0), Decimal(0), Decimal(0)
    for x in values:
        total += x
        peak = max(peak, total)
        dd = max(dd, peak-total)
    return {"trades": len(trades), "trade_days": len({d for d,_ in trades}),
            "net_bps": float(total),
            "expectancy_bps_per_trade": float(mean([v for _,v in trades])) if trades else None,
            "max_daily_drawdown_bps": float(dd)}


def evaluate_holdout(rows, rules):
    # 15 equal sleeves; each slot is a flat or one 30-min hypothetical position.
    # Cross-asset dependence is preserved by aggregation to calendar days.
    daily = defaultdict(lambda: [Decimal(0), Decimal(0)])
    asset_daily = defaultdict(lambda: defaultdict(lambda: [Decimal(0),Decimal(0)]))
    trades = [[], []]
    asset_trades = defaultdict(lambda: [[], []])
    for r in rows:
        a, d = r["asset"], day(r["time"])
        actions = (r["baseline"], r["rules"][rules[a]])
        for i, action in enumerate(actions):
            value = r["net"][action]
            daily[d][i] += value/len(ASSETS)
            asset_daily[a][d][i] += value
            if action != "NONE":
                trades[i].append((d,value))
                asset_trades[a][i].append((d,value))
    dates = sorted(daily)
    arms = [[daily[d][i] for d in dates] for i in range(2)]
    base, shadow = (metrics(arms[i], trades[i]) for i in range(2))
    lower = lower_block_bound([b-a for a,b in zip(*arms)])
    # Uncertainty and absolute profitability required, not simply more activity.
    candidate = (lower is not None and lower > 0 and shadow["net_bps"] > 0
                 and shadow["trades"] >= MIN_HOLDOUT_TRADES
                 and shadow["trade_days"] >= MIN_HOLDOUT_TRADE_DAYS
                 and shadow["max_daily_drawdown_bps"] <= max(1, base["max_daily_drawdown_bps"]))
    rehabilitation = {}
    for a in sorted(BLOCKED):
        ds = asset_daily[a]
        vals = [ds[d][1] for d in dates]
        m = metrics(vals, asset_trades[a][1])
        bound = lower_block_bound(vals)
        rehabilitation[a] = {"rule": rules[a], **m,
            "lower_daily_bps": float(bound) if bound is not None else None,
            "status": "RESEARCH_REVIEW_ONLY" if (
                bound is not None and bound > 0 and m["trades"] >= MIN_HOLDOUT_TRADES
                and m["trade_days"] >= MIN_HOLDOUT_TRADE_DAYS and m["net_bps"] > 0
            ) else "INSUFFICIENT_OR_NEGATIVE_EVIDENCE",
            "production_block_changed": False}
    return {"baseline": base, "shadow": shadow,
            "paired_lower_daily_bps": float(lower) if lower is not None else None,
            "numerical_gate": "PASS_REVIEW_REQUIRED" if candidate else "HOLD",
            "holdout_days": len(dates), "rehabilitation": rehabilitation,
            "result_kind": "MODELLED_MATCHED_HORIZON_NOT_REALIZED_PNL",
            "execution_authority": "NONE"}


def run_experiment(plan, training, holdout):
    start,end,hstart,hend = plan_info(plan)
    train = ingest(training,plan,start,end)
    rules = select_rules(train)
    # CLI uses a separately frozen training-stage policy hash prior to holdout.
    test = ingest(holdout,plan,hstart,hend)
    result = evaluate_holdout(test,rules)
    return {"schema": VERSION, "rules": rules, "report": result,
            "provenance": "INDEPENDENT_SOURCE_AND_FREEZE_REVIEW_REQUIRED",
            "production_authorized": False}
