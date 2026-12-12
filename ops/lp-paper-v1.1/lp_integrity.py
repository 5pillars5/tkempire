"""LP paper v1.1 shadow accounting. No network or transaction authority.

Only bounded, constant-active-liquidity intervals with a supported event path
are credited. Other intervals remain unknown, never zero-yield evidence.
"""
from bisect import bisect_right
from decimal import Decimal, getcontext
from math import floor, ceil, log
import argparse
import json
from pathlib import Path

getcontext().prec = 80
D = Decimal
Q128 = 1 << 128
U256 = 1 << 256
Q96 = 1 << 96
DAY = 86400
MAX_GAP = 900
CAPITAL = D("1000")
BASELINE = D("0.039")
RANGE = D("0.015")
POOL = "0xe846373c1a92b167b4e9cd5d8e4d6b1db9e90ec7"
PRICE_POOL = "0xbe00ff35af70e8415d0eb605a286d8a45466a4c1"
SOURCE = "Aerodrome Slipstream CLGauge._earned / CLPool._updateRewardsGrowthGlobal"
LEGACY_HEAD = "ea0261d4690555eaf3b32d695e50d28659449461"
IDENTITY = ("chain_id", "pool", "gauge", "factory", "gauge_factory", "voter",
            "price_pool", "token0", "token1", "reward_token", "price_token0",
            "price_token1", "dec0", "dec1", "reward_dec", "price_dec0",
            "price_dec1", "symbols", "spacing", "code_hashes")
COUNTERS = ("fg0", "fg1", "rg")
COSTS = {"swap_bps": D("5"), "slippage_bps": D("5"),
         "gas_per_action": D("0.05")}


def price(s):
    return (D(s["sqrt"]) / Q96) ** 2


def prices(s):
    # USDC is the numeraire; not an independent fiat USD oracle.
    human = price(s) * D(10) ** (s["dec0"] - s["dec1"])
    p0, p1 = (human, D(1)) if s["symbols"][1] == "USDC" else (D(1), 1 / human)
    p2 = None if s.get("aero_usdc") is None else D(str(s["aero_usdc"]))
    return (p0, p1, p2)


def validate(s):
    if s["chain_id"] != 8453 or s["pool"] != POOL or s["price_pool"] != PRICE_POOL:
        raise ValueError("wrong_chain_or_pool")
    if sorted(s["symbols"]) != ["EURC", "USDC"] or s["dec0"] != 6 or s["dec1"] != 6:
        raise ValueError("unexpected_pair")
    if s["reward_dec"] != 18 or s["spacing"] <= 0 or s["sqrt"] <= 0:
        raise ValueError("bad_contract_units")
    if not -887272 <= s["tick"] <= 887272 or not 0 <= s["sliq"] <= s["liq"]:
        raise ValueError("bad_pool_state")
    if (not isinstance(s["hash"], str) or len(s["hash"]) != 66 or not s["hash"].startswith("0x")
            or s["block"] < 0 or s["ts"] <= 0 or not 0 <= s["last_updated"] <= s["ts"]):
        raise ValueError("bad_block_time")
    if any(not 0 <= s[k] < U256 for k in COUNTERS + ("rate", "reserve")):
        raise ValueError("bad_counter")
    if s["gauge_rate"] != s["rate"] or s["gauge_finish"] != s["finish"]:
        raise ValueError("gauge_pool_mismatch")
    if not 0 <= s["penalty_bps"] <= 10000 or s["min_stake"] < 0:
        raise ValueError("bad_penalty")
    if s.get("aero_usdc") is not None and (not D(str(s["aero_usdc"])).is_finite() or D(str(s["aero_usdc"])) <= 0):
        raise ValueError("bad_reward_quote")
    for k in IDENTITY:
        if k not in s:
            raise ValueError("missing_identity:" + k)


def identity(s):
    return {k: s[k] for k in IDENTITY}


def pending_emission(s):
    return min(s["reserve"], s["rate"] * (s["ts"] - s["last_updated"]))


def effective_reward_growth(s):
    # Matches the gauge view, including reserve cap; no eth_call of a mutator.
    return (s["rg"] + (pending_emission(s) * Q128 // s["sliq"] if s["sliq"] else 0)) % U256


def delta(now, old):
    return (now - old) % U256


def range_for(s):
    p, spacing = price(s), s["spacing"]
    lo = floor(log(float(p * (1 - RANGE))) / log(1.0001) / spacing) * spacing
    hi = ceil(log(float(p * (1 + RANGE))) / log(1.0001) / spacing) * spacing
    lo, hi = max(lo, ceil(-887272 / spacing) * spacing), min(hi, floor(887272 / spacing) * spacing)
    if not lo <= s["tick"] < hi:
        raise ValueError("bad_virtual_range")
    return lo, hi


def amounts(L, s, bounds):
    p = price(s).sqrt()
    a, b = (D("1.0001") ** D(t) for t in bounds)
    a, b = a.sqrt(), b.sqrt()
    x = min(max(p, a), b)
    return (D(L) * (1 / x - 1 / b) / D(10) ** s["dec0"],
            D(L) * (x - a) / D(10) ** s["dec1"])


def mark(q, p):
    if any(x and y is None for x, y in zip(q, p)):
        return None
    return sum((x * y for x, y in zip(q, p) if y is not None), D(0))


def in_range(s, bounds):
    return bounds[0] <= s["tick"] < bounds[1]


def supported_interval(a, b):
    """Strict path subset. Every log is retained; unsupported paths are unknown.

    Same-tick monotone swaps cannot cross a tick boundary. No mint/burn,
    stake/withdraw, notify or factory/voter events are accepted. The whole
    interval has one denominator and one tick. This deliberately sacrifices
    coverage rather than miscredit a virtual NFT. Event completeness is
    conditional on honest RPC and a separately reviewed contract profile.
    """
    dt = b["ts"] - a["ts"]
    if b["block"] <= a["block"] or dt <= 0:
        return "out_of_order"
    if dt > MAX_GAP:
        return "observation_gap"
    if b.get("from_block") != a["block"] or b.get("from_hash") != a["hash"]:
        return "missing_ancestry"
    if not a.get("finalized") or not b.get("finalized"):
        return "unfinalized_evidence"
    if not b.get("logs_complete") or not isinstance(b.get("logs"), list):
        return "missing_logs"
    if identity(a) != identity(b):
        return "identity_changed"
    stable = ("tick", "liq", "sliq", "rate", "finish", "alive", "penalty_bps",
              "min_stake", "unstaked_fee", "swap_fee")
    if any(a[k] != b[k] for k in stable):
        return "state_transition_requires_replay"
    if not a["alive"] or not b["alive"]:
        return "inactive_gauge"
    if a["last_updated"] > b["last_updated"]:
        return "reward_clock_reset"
    # An epoch transition needs separate event replay, even if rates agree.
    if a["ts"] < a["finish"] <= b["ts"]:
        return "epoch_boundary_requires_replay"
    volume = [0, 0]
    seen = set()
    prev_order = None
    last_swap_sqrt = a["sqrt"]
    for e in b["logs"]:
        order = (e["block"], e["index"])
        if not a["block"] < e["block"] <= b["block"] or order in seen or (prev_order and order <= prev_order):
            return "invalid_log_order"
        seen.add(order)
        prev_order = order
        if e["address"] == b["pool"] and e["kind"] == "Swap":
            if e["tick"] != a["tick"] or e["liquidity"] != a["liq"]:
                return "swap_crossing_requires_replay"
            last_swap_sqrt = e["sqrt"]
            volume[0] += max(0, e["amount0"])
            volume[1] += max(0, e["amount1"])
        elif e["address"] == b["pool"] and e["kind"] == "Flash":
            volume[0] += e["paid0"]
            volume[1] += e["paid1"]
        elif (e["address"] == b["pool"] and e["kind"] in ("Collect", "CollectFees")) or (
                e["address"] == b["gauge"] and e["kind"] in ("ClaimRewards", "EarlyWithdrawPenalty", "ClaimFees")):
            pass
        else:
            return "unsupported_event:" + e["kind"]
    if last_swap_sqrt != b["sqrt"]:
        return "price_path_unreconciled"
    # A global fee increase must be backed by logged input. Fee growth is
    # distributed to real unstaked liquidity, not total active liquidity.
    unstaked = a["liq"] - a["sliq"]
    for k, bound in zip(("fg0", "fg1"), volume):
        growth = delta(b[k], a[k])
        if (not unstaked and growth) or (unstaked and growth * unstaked > bound * Q128):
            return "fee_counter_unreconciled"
    if not unstaked and any(volume):
        return "no_real_unstaked_fee_reference"
    if not a["liq"]:
        return "no_active_liquidity_reference"
    left_a = a["reserve"] - pending_emission(a)
    left_b = b["reserve"] - pending_emission(b)
    distributed = min(left_a, a["rate"] * dt)
    if left_b != left_a - distributed:
        return "reward_reserve_unreconciled"
    if not a["sliq"] and distributed:
        return "zero_real_stake_counterfactual_requires_replay"
    expected = distributed * Q128 // a["sliq"] if a["sliq"] else 0
    observed = delta(effective_reward_growth(b), effective_reward_growth(a))
    # Splitting integer floors at update timestamps can change the delta by
    # at most one Q128 integer per block plus the two endpoint adjustments.
    if abs(observed - expected) > b["block"] - a["block"] + 2:
        return "reward_counter_unreconciled"
    return None


def accrual(a, b, L, bounds, mode):
    if not in_range(a, bounds):
        return [D(0)] * 3
    if mode == "fee":
        # For stable total liquidity, the per-unstaked-unit fee rate scales
        # by total/(total+virtual L). This is an estimate (protocol rounding).
        scale = D(a["liq"]) / (a["liq"] + L)
        return [D(delta(b[k], a[k])) * L * scale / Q128 / D(10) ** dec
                for k, dec in zip(("fg0", "fg1"), (a["dec0"], a["dec1"]))] + [D(0)]
    # Stable active staked liquidity: distribute the actual reserve-capped
    # emissions over real plus virtual liquidity. Effective growth is checked
    # independently above; direct division avoids double-counting updates.
    distributed = min(a["reserve"] - pending_emission(a), a["rate"] * (b["ts"] - a["ts"]))
    return [D(0), D(0), D(distributed) * L / (a["sliq"] + L) / D(10) ** a["reward_dec"]]


def cost(notional, actions, cfg):
    return notional * (cfg["swap_bps"] + cfg["slippage_bps"]) / 10000 + cfg["gas_per_action"] * actions


class Position:
    def __init__(self, mode, s, cfg):
        self.mode, self.cfg = mode, cfg
        self.pending = [D(0)] * 3
        self.book = [D(0)] * 3
        self.unpriced = [D(0)] * 3
        self.quantities = [D(0)] * 3
        self.income = self.realized_mtm = self.realized_deferred = D(0)
        self.costs = self.asset_pnl = D(0)
        self.cost_ledger = []
        self.seconds_in = self.seconds_known = 0
        self.rebalances = self.compounds = 0
        self.out_seconds = 0
        self.bounds = range_for(s)
        self.last_operation = self.deposit_ts = s["ts"]
        weights = self.weights(s, self.bounds)
        # Starting in USDC: exchange the EURC allocation, pay entry/stake gas.
        eur = 0 if s["symbols"][0] == "EURC" else 1
        entry = cost(CAPITAL * weights[eur], 3 if mode == "reward" else 2, cfg)
        self.charge(s, "entry", entry)
        self.open(s, CAPITAL - entry, self.bounds)

    def weights(self, s, bounds):
        values = [x * y for x, y in zip(amounts(1, s, bounds), prices(s))]
        total = sum(values)
        return [x / total for x in values]

    def open(self, s, cash, bounds):
        if cash <= 0:
            raise ValueError("nonpositive_position")
        self.bounds = bounds
        unit = mark(amounts(1, s, bounds), prices(s))
        # A real position uses integer liquidity; keep rounding residual as cash.
        self.L = int(cash / unit)
        self.cash = cash - D(self.L) * unit
        self.previous_lp = cash

    def charge(self, s, kind, amount):
        self.costs += amount
        self.cost_ledger.append({"block": s["block"], "kind": kind, "usdc": amount})

    def credit(self, q, p):
        for i, x in enumerate(q):
            self.quantities[i] += x
            self.pending[i] += x
            if p[i] is None:
                self.unpriced[i] += x
            else:
                value = x * p[i]
                self.book[i] += value
                self.income += value

    def pending_parts(self, p):
        total = mark(self.pending, p)
        if total is None:
            return None, None, None
        deferred = mark(self.unpriced, p)
        mtm = total - deferred - sum(self.book)
        return total, deferred, mtm

    def claim_penalty(self, s, p):
        if self.mode != "reward" or s["ts"] >= self.deposit_ts + s["min_stake"]:
            return D(0)
        if self.pending[2] and p[2] is None:
            return None
        return self.pending[2] * (p[2] or D(0)) * s["penalty_bps"] / 10000

    def operation(self, s, lp, kind):
        p = prices(s)
        pending, deferred, mtm = self.pending_parts(p)
        penalty = self.claim_penalty(s, p)
        if pending is None or penalty is None:
            return False
        bounds = range_for(s)
        total = lp + pending
        # Sell AERO to USDC; align EURC allocation using actual inventory.
        eur = 0 if s["symbols"][0] == "EURC" else 1
        current_eur = (amounts(self.L, s, self.bounds)[eur] + self.pending[eur]) * p[eur]
        target_eur = (total - penalty) * self.weights(s, bounds)[eur]
        conversion = self.pending[2] * (p[2] or D(0)) - penalty
        notional = abs(target_eur - current_eur) + conversion
        charge = cost(notional, 5 if self.mode == "reward" else 3, self.cfg) + penalty
        if total <= charge:
            return False
        self.charge(s, kind, charge)
        self.realized_deferred += deferred
        self.realized_mtm += mtm
        self.pending, self.book, self.unpriced = [D(0)] * 3, [D(0)] * 3, [D(0)] * 3
        self.open(s, total - charge, bounds)
        self.last_operation = self.deposit_ts = s["ts"]
        self.out_seconds = 0
        if kind == "recenter":
            self.rebalances += 1
        else:
            self.compounds += 1
        return True

    def advance(self, a, b, reason):
        p = prices(b)
        lp = mark(amounts(self.L, b, self.bounds), p) + self.cash
        self.asset_pnl += lp - self.previous_lp
        self.previous_lp = lp
        dt = b["ts"] - a["ts"]
        if reason:
            self.out_seconds = 0
            return
        self.seconds_known += dt
        if in_range(a, self.bounds):
            self.seconds_in += dt
            self.out_seconds = 0
            self.credit(accrual(a, b, self.L, self.bounds, self.mode), p)
        else:
            self.out_seconds += dt
        if self.out_seconds >= 6 * 3600:
            self.operation(b, lp, "recenter")
        elif in_range(b, self.bounds) and b["ts"] - self.last_operation >= 7 * DAY and any(self.pending):
            self.operation(b, lp, "compound")

    def report(self, s):
        p = prices(s)
        pending, deferred, mtm = self.pending_parts(p)
        nav = None if pending is None else self.previous_lp + pending
        penalty = self.claim_penalty(s, p)
        exit_cost = None
        if nav is not None and penalty is not None:
            eur = 0 if s["symbols"][0] == "EURC" else 1
            sell = (amounts(self.L, s, self.bounds)[eur] + self.pending[eur]) * p[eur]
            sell += self.pending[2] * (p[2] or D(0)) - penalty
            exit_cost = cost(sell, 4 if self.mode == "reward" else 2, self.cfg) + penalty
        book_bridge = None if nav is None else (CAPITAL + self.asset_pnl + self.income
                     + self.realized_mtm + mtm + self.realized_deferred + deferred - self.costs)
        if nav is not None and abs(nav - book_bridge) > D("0.00000001"):
            raise ValueError("accounting_bridge")
        return {"mode": self.mode, "position_usdc": self.previous_lp, "asset_pnl_usdc": self.asset_pnl,
                "booked_income_usdc": self.income, "earned_tokens": self.quantities,
                "pending_tokens": self.pending, "unpriced_pending_tokens": self.unpriced,
                "token_mark_change_usdc": None if mtm is None else self.realized_mtm + mtm,
                "deferred_valuation_usdc": None if deferred is None else self.realized_deferred + deferred,
                "costs_paid_usdc": self.costs, "estimated_exit_cost_usdc": exit_cost,
                "nav_usdc": nav, "net_liquidation_usdc": None if exit_cost is None else nav - exit_cost,
                "accounting_bridge_usdc": book_bridge, "seconds_known": self.seconds_known,
                "seconds_in": self.seconds_in, "rebalances": self.rebalances, "compounds": self.compounds,
                "cost_ledger": list(self.cost_ledger), "bounds": self.bounds}


def annual(value, days):
    return None if value is None or days < 1 or value <= 0 else (value / CAPITAL) ** (D(365) / days) - 1


def weekly_worst(points):
    # Rolling sampled 7-day returns; comparison point no more than one
    # MAX_GAP older than the boundary. No missing marks are accepted.
    ts = [x[0] for x in points]
    worst = D(0)
    for t, val in points:
        if t - ts[0] < 7 * DAY:
            continue
        i = bisect_right(ts, t - 7 * DAY) - 1
        old_t, old_val = points[i]
        if val is None or old_val is None or old_val <= 0 or t - 7 * DAY - old_t > MAX_GAP:
            return None
        worst = min(worst, val / old_val - 1)
    return worst


def replay(snapshots, profile=None, cfg=None):
    """Pure replay of archived evidence. No mutation of snapshots or legacy state.

    A matching reviewed profile is an input to research eligibility only,
    never authority to transact. No supplied profile => qualification HOLD.
    """
    cfg = dict(COSTS if cfg is None else cfg)
    if any(not D(v).is_finite() or D(v) < 0 for v in cfg.values()):
        raise ValueError("bad_cost_assumptions")
    snapshots = list(snapshots)
    if not snapshots:
        raise ValueError("no_evidence")
    for s in snapshots:
        validate(s)
    first = snapshots[0]
    if not first["alive"]:
        raise ValueError("cannot_open_inactive_gauge")
    profile_match = bool(profile and first.get("finalized") and profile.get("identity") == identity(first)
                         and profile.get("reviewed_source") and profile.get("cost_assumptions") ==
                         {k: str(v) for k, v in cfg.items()})
    modes = {name: Position(name, first, cfg) for name in ("fee", "reward")}
    gaps = []
    points = {name: [(first["ts"], m.report(first)["net_liquidation_usdc"])] for name, m in modes.items()}
    p0 = prices(first)
    hold_qty = amounts(modes["fee"].L, first, modes["fee"].bounds)
    hold_value = mark(hold_qty, p0)
    hold_qty = [x * CAPITAL / hold_value for x in hold_qty]
    previous = first
    for s in snapshots[1:]:
        if s["block"] <= previous["block"] or s["ts"] <= previous["ts"]:
            raise ValueError("duplicate_or_out_of_order_snapshot")
        if identity(s) != identity(first):
            raise ValueError("contract_identity_changed_start_new_campaign")
        reason = supported_interval(previous, s)
        if reason:
            gaps.append({"from": previous["block"], "to": s["block"], "seconds": s["ts"] - previous["ts"], "reason": reason})
        for name, m in modes.items():
            m.advance(previous, s, reason)
            points[name].append((s["ts"], m.report(s)["net_liquidation_usdc"]))
        previous = s
    elapsed = previous["ts"] - first["ts"]
    days = D(elapsed) / DAY
    result = {"schema": "lp-paper-integrity-v1.1", "paper_only": True, "live_authority": False,
              "legacy_head_preserved": LEGACY_HEAD, "start_block": first["block"], "end_block": previous["block"],
              "start_ts": first["ts"], "end_ts": previous["ts"], "days": days, "gaps": gaps,
              "observations": len(snapshots), "profile_matches": profile_match,
              "baseline_apy_assumption": BASELINE, "baseline_usdc": CAPITAL * (1 + BASELINE) ** (days / 365),
              "buy_hold_usdc": mark(hold_qty, prices(previous)), "cost_assumptions": cfg,
              "qualification": "HOLD", "modes": {}}
    for name, m in modes.items():
        r = m.report(previous)
        r["annualized_net_total_return"] = annual(r["net_liquidation_usdc"], days)
        r["in_range_lower_bound"] = D(m.seconds_in) / elapsed if elapsed else D(0)
        r["coverage"] = D(m.seconds_known) / elapsed if elapsed else D(0)
        r["worst_sampled_rolling_week"] = weekly_worst(points[name])
        blockers = []
        if elapsed < 30 * DAY:
            blockers.append("MINIMUM_30_DAYS")
        if gaps or m.seconds_known != elapsed:
            blockers.append("INCOMPLETE_INTERVAL_EVIDENCE")
        if not profile_match:
            blockers.append("CONTRACT_AND_COST_PROFILE_NOT_REVIEWED")
        if any(v is None for _, v in points[name]):
            blockers.append("MISSING_VALUATION")
        if r["annualized_net_total_return"] is None or r["annualized_net_total_return"] < 2 * BASELINE:
            blockers.append("BELOW_2X_BASELINE")
        if r["in_range_lower_bound"] < D("0.8"):
            blockers.append("BELOW_80_PERCENT_IN_RANGE")
        if r["worst_sampled_rolling_week"] is None or r["worst_sampled_rolling_week"] < D("-0.01"):
            blockers.append("WEEKLY_LOSS_OR_UNKNOWN")
        r["blockers"] = blockers
        r["research_gate"] = "HOLD" if blockers else "ELIGIBLE_FOR_INDEPENDENT_REVIEW"
        result["modes"][name] = r
    # The public qualification remains locked irrespective of research math.
    # Separate authorization and independent review are required.
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--evidence-dir", required=True, type=Path)
    ap.add_argument("--profile", type=Path)
    args = ap.parse_args()
    snaps = [json.loads(p.read_text()) for p in sorted(args.evidence_dir.glob("block-*.json"))]
    profile = json.loads(args.profile.read_text()) if args.profile else None
    print(json.dumps(replay(snaps, profile), default=str, indent=2))


if __name__ == "__main__":
    main()
