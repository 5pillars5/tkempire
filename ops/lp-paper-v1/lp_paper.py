#!/usr/bin/env python3
"""
EAI LP Engine - paper tracker for a concentrated-liquidity position.

Simulates a $1,000 position in the Aerodrome Slipstream EURC/USDC pool on Base
without spending anything. Run it every 5 minutes (cron). Each run:
  1. reads the pool (price, fee growth, reward growth, active liquidity)
  2. accrues the fees / AERO rewards our virtual position would have earned
  3. re-centres the range if price has been outside it too long (with costs)
  4. appends a row to lp_log.csv

Two modes are tracked side by side, because on Aerodrome they are exclusive:
  - FEE mode    : position NOT staked -> earns swap fees
  - REWARD mode : position staked in the gauge -> earns AERO emissions instead

Usage:
  pip install web3
  python3 lp_paper.py            # one tick (put this in cron)
  python3 lp_paper.py --report   # summary vs the 3.9% Coinbase USDC baseline

PAPER ONLY: read-only RPC calls, no keys, no transactions. Numbers are a simulation.
Env: BASE_RPC (optional RPC URL), LP_STATE_DIR (where state/log live).
"""
import argparse, calendar, csv, json, math, os, sys, time

CONFIG = {
    "rpc": os.environ.get("BASE_RPC", "https://mainnet.base.org"),
    # Aerodrome Slipstream EURC/USDC (largest pool, ~$2.4M liquidity as of Dec 2026)
    "pool": "0xe846373c1a92b167b4e9cd5d8e4d6b1db9e90ec7",
    "capital_usd": 1000.0,
    "range_pct": 0.015,          # +/-1.5% around the entry price
    "rebalance_after_h": 6,      # out of range this long -> re-centre
    "swap_cost_pct": 0.0005,     # cost to swap ~half the position on re-centre
    "gas_usd": 0.05,             # gas per re-centre on Base
    "compound_every_h": 168,     # fold earnings back into the position weekly
    # Aerodrome Slipstream AERO/USDC (~$1.4M liquidity) - prices AERO rewards in USD
    "aero_usdc_pool": "0xbe00ff35af70e8415d0eb605a286d8a45466a4c1",
    "baseline_apy": 0.039,       # Coinbase One USDC rate
}
HERE = os.environ.get("LP_STATE_DIR") or os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, "lp_state.json")
LOG = os.path.join(HERE, "lp_log.csv")
Q128 = 2 ** 128
U256 = 2 ** 256

POOL_ABI = [
    {"name": "slot0", "type": "function", "stateMutability": "view", "inputs": [],
     "outputs": [{"name": "sqrtPriceX96", "type": "uint160"}, {"name": "tick", "type": "int24"},
                 {"name": "a", "type": "uint16"}, {"name": "b", "type": "uint16"},
                 {"name": "c", "type": "uint16"}, {"name": "d", "type": "bool"}]},
]
for _n in ("feeGrowthGlobal0X128", "feeGrowthGlobal1X128", "rewardGrowthGlobalX128"):
    POOL_ABI.append({"name": _n, "type": "function", "stateMutability": "view", "inputs": [],
                     "outputs": [{"name": "", "type": "uint256"}]})
for _n in ("liquidity", "stakedLiquidity"):
    POOL_ABI.append({"name": _n, "type": "function", "stateMutability": "view", "inputs": [],
                     "outputs": [{"name": "", "type": "uint128"}]})
# Emission state the pool keeps for its gauge. rewardGrowthGlobalX128 is only written
# when the pool is touched (stake/unstake, tick cross, weekly notify), so the gauge
# itself extrapolates it from these fields; we do the same.
GAUGE_FIELDS = (("rewardRate", "uint256"), ("rewardReserve", "uint256"), ("periodFinish", "uint256"),
                ("rollover", "uint256"), ("lastUpdated", "uint32"), ("gauge", "address"))
for _n, _t in GAUGE_FIELDS:
    POOL_ABI.append({"name": _n, "type": "function", "stateMutability": "view", "inputs": [],
                     "outputs": [{"name": "", "type": _t}]})
for _n in ("token0", "token1"):
    POOL_ABI.append({"name": _n, "type": "function", "stateMutability": "view", "inputs": [],
                     "outputs": [{"name": "", "type": "address"}]})
ERC20_ABI = [
    {"name": "decimals", "type": "function", "stateMutability": "view", "inputs": [], "outputs": [{"name": "", "type": "uint8"}]},
    {"name": "symbol", "type": "function", "stateMutability": "view", "inputs": [], "outputs": [{"name": "", "type": "string"}]},
]


# ---------------- pure math (unit-tested) ----------------
def price_from_sqrt(sqrt_x96):
    """Raw price: token1 raw units per token0 raw unit."""
    return (sqrt_x96 / 2 ** 96) ** 2


def liquidity_for_value(v1, p, pa, pb):
    """L for a position worth v1 (token1 raw units) at price p in range [pa, pb]."""
    sp, sa, sb = math.sqrt(p), math.sqrt(pa), math.sqrt(pb)
    if p <= pa:
        return v1 / (p * (1 / sa - 1 / sb))
    if p >= pb:
        return v1 / (sb - sa)
    return v1 / (2 * sp - sa - p / sb)


def amounts(L, p, pa, pb):
    """Token0 and token1 raw amounts held by liquidity L at price p."""
    sp, sa, sb = math.sqrt(p), math.sqrt(pa), math.sqrt(pb)
    if p <= pa:
        return L * (1 / sa - 1 / sb), 0.0
    if p >= pb:
        return 0.0, L * (sb - sa)
    return L * (1 / sp - 1 / sb), L * (sp - sa)


def growth_delta(now, before):
    """uint256 fee-growth counters wrap around; take the modular difference."""
    return (now - before) % U256


def dilution(L, active):
    """Pool growth counters are per unit of the REAL active liquidity. Adding our
    virtual L would have diluted every LP, so scale by active / (active + L)."""
    return active / (active + L) if active + L > 0 else 0.0


def reward_delta(now, before):
    """Growth of the reward counter. It only ever rises; a lower reading means an
    extrapolated value was followed by a stored one (failed field read), so count 0
    instead of letting the modular difference wrap to a uint256-sized reward."""
    d = growth_delta(now, before)
    return 0 if d >= U256 // 2 else d


def pending_reward_growth(rg, rate, reserve, sliq, last_updated, now):
    """rewardGrowthGlobalX128 as the gauge's earned() sees it: the stored value plus
    emissions since lastUpdated (rate per second, capped at the reserve), spread over
    the staked liquidity. Any missing field -> the stored value, unchanged."""
    if rg is None or None in (rate, reserve, sliq, last_updated, now):
        return rg
    dt = int(now) - int(last_updated)
    if dt <= 0 or reserve <= 0 or sliq <= 0:
        return rg
    reward = min(rate * dt, reserve)
    return (rg + reward * Q128 // sliq) % U256


def gauge_status(g):
    """One line saying whether staked positions in this pool can earn AERO right now."""
    if not g or any(g.get(k) is None for k in ("gauge", "rate", "reserve", "period_finish", "block_ts", "sliq")):
        return "Gauge: emission fields not readable, reward mode can't be checked"
    per_day = g["rate"] * 86400 / 1e18
    if not g.get("gauge") or int(g["gauge"], 16) == 0:
        return "Gauge: pool has no gauge, so staking pays no AERO"
    if g["rate"] == 0 or (g.get("period_finish") or 0) <= (g.get("block_ts") or 0):
        return ("Gauge: paying 0 AERO this week (no emissions voted to this pool), "
                "so reward mode correctly earns nothing")
    if not g.get("sliq"):
        return (f"Gauge: {per_day:,.1f} AERO/day but nothing is staked, so it rolls over; "
                "a staked position would take all of it")
    return (f"Gauge: {per_day:,.1f} AERO/day to stakers · reserve {g['reserve'] / 1e18:,.1f} AERO · "
            f"staked {g['sliq'] / g['liq'] * 100 if g.get('liq') else 0:.0f}% of active liquidity")


# Blocks to stay behind the RPC's head, first try then retry (Base makes a block every ~2 s).
PIN_LAGS = (3, 15)


# ---------------- chain access ----------------
class Chain:
    def __init__(self, cfg):
        from web3 import Web3
        self.w3 = Web3(Web3.HTTPProvider(cfg["rpc"], request_kwargs={"timeout": 20}))
        self.pool = self.w3.eth.contract(address=Web3.to_checksum_address(cfg["pool"]), abi=POOL_ABI)
        self.cfg = cfg
        self.Web3 = Web3

    def token_info(self):
        out = []
        for fn in ("token0", "token1"):
            addr = getattr(self.pool.functions, fn)().call()
            t = self.w3.eth.contract(address=addr, abi=ERC20_ABI)
            out.append({"address": addr, "decimals": t.functions.decimals().call(),
                        "symbol": t.functions.symbol().call()})
        return out

    def snapshot(self):
        """Read the pool at one block. The public RPC is load-balanced: a node can be a
        block or two behind the one that answered "latest" ("block not found"), so read
        a few blocks back and retry once further back if that still misses."""
        last_err = None
        for lag in PIN_LAGS:
            try:
                return self._snapshot_at(lag)
            except Exception as e:
                last_err = e
                time.sleep(2)
        raise last_err

    def _snapshot_at(self, lag):
        f = self.pool.functions
        # Read everything at one block so the stored counter and the emission fields agree.
        # A failed lookup raises, so snapshot() retries further back instead of
        # falling back to an unpinned read.
        head = self.w3.eth.block_number
        blk = self.w3.eth.get_block(max(head - lag, 0))
        at, block_ts = blk["number"], blk["timestamp"]

        def read(name):
            return getattr(f, name)().call(block_identifier=at)

        s = {"ts": time.time(), "sqrt": read("slot0")[0],
             "fg0": read("feeGrowthGlobal0X128"), "fg1": read("feeGrowthGlobal1X128"),
             "liq": read("liquidity")}
        try:
            s["rg"] = read("rewardGrowthGlobalX128")
            s["sliq"] = read("stakedLiquidity")
        except Exception:
            s["rg"], s["sliq"] = None, None
        g = {"liq": s["liq"], "sliq": s["sliq"], "rg_stored": s["rg"], "block_ts": block_ts}
        for name, key in (("rewardRate", "rate"), ("rewardReserve", "reserve"), ("periodFinish", "period_finish"),
                          ("rollover", "rollover"), ("lastUpdated", "last_updated"), ("gauge", "gauge")):
            try:
                g[key] = read(name)
            except Exception:
                g[key] = None
        s["rg"] = pending_reward_growth(s["rg"], g["rate"], g["reserve"], s["sliq"], g["last_updated"], block_ts)
        s["gauge"] = g
        s["aero_usd"] = self.aero_price()
        return s

    def aero_price(self):
        addr = self.cfg.get("aero_usdc_pool")
        if not addr:
            return None
        try:
            p = self.w3.eth.contract(address=self.Web3.to_checksum_address(addr), abi=POOL_ABI)
            raw = price_from_sqrt(p.functions.slot0().call()[0])
            t0 = p.functions.token0().call()
            dec = {}
            for a in (t0, p.functions.token1().call()):
                dec[a] = self.w3.eth.contract(address=a, abi=ERC20_ABI).functions.decimals().call()
            t1 = p.functions.token1().call()
            px = raw * 10 ** (dec[t0] - dec[t1])  # token1 per token0, human units
            sym0 = self.w3.eth.contract(address=t0, abi=ERC20_ABI).functions.symbol().call()
            return px if sym0.upper() == "AERO" else 1 / px
        except Exception:
            return None


# ---------------- position engine ----------------
def usd_value(state, a0, a1, p):
    """Convert raw token amounts to USD. One side is USDC, the other EURC."""
    d0, d1 = state["dec0"], state["dec1"]
    human_p = p * 10 ** (d0 - d1)  # token1 per token0, human units
    x0, x1 = a0 / 10 ** d0, a1 / 10 ** d1
    if state["usdc_is_token1"]:
        return x1 + x0 * human_p          # token0 = EURC priced in USDC
    return x0 + x1 / human_p              # token1 = EURC, price inverted


def usd_to_token1_raw(state, usd, p):
    d0, d1 = state["dec0"], state["dec1"]
    human_p = p * 10 ** (d0 - d1)
    if state["usdc_is_token1"]:
        return usd * 10 ** d1
    return usd * human_p * 10 ** d1        # usd -> EURC (token1)


def open_position(state, mode, usd, p, cfg):
    pa, pb = p * (1 - cfg["range_pct"]), p * (1 + cfg["range_pct"])
    L = liquidity_for_value(usd_to_token1_raw(state, usd, p), p, pa, pb)
    state[mode].update({"L": L, "pa": pa, "pb": pb, "out_since": None})


def tick(state, snap, cfg):
    p = price_from_sqrt(snap["sqrt"])
    prev = state["last"]
    dt_h = (snap["ts"] - prev["ts"]) / 3600
    for mode in ("fee", "reward"):
        m = state[mode]
        in_range = m["pa"] < p < m["pb"] and m["pa"] < price_from_sqrt(prev["sqrt"]) < m["pb"]
        if in_range:
            m["hours_in"] += dt_h
            if mode == "fee":
                f0 = growth_delta(snap["fg0"], prev["fg0"]) * m["L"] / Q128 * dilution(m["L"], snap["liq"])
                f1 = growth_delta(snap["fg1"], prev["fg1"]) * m["L"] / Q128 * dilution(m["L"], snap["liq"])
                m["earned_usd"] += usd_value(state, f0, f1, p)
            elif snap.get("rg") is not None and prev.get("rg") is not None:
                aero = reward_delta(snap["rg"], prev["rg"]) * m["L"] / Q128 * dilution(m["L"], snap["sliq"] or 0) / 1e18
                m["aero"] += aero
                if snap.get("aero_usd"):
                    m["earned_usd"] += aero * snap["aero_usd"]
        m["hours_total"] += dt_h

        a0, a1 = amounts(m["L"], p, m["pa"], m["pb"])
        pos_usd = usd_value(state, a0, a1, p)
        out = not (m["pa"] < p < m["pb"])
        if out:
            m["out_since"] = m["out_since"] or snap["ts"]
        else:
            m["out_since"] = None
        compound_due = (snap["ts"] - m["last_compound"]) / 3600 >= cfg["compound_every_h"]
        if out and (snap["ts"] - m["out_since"]) / 3600 >= cfg["rebalance_after_h"]:
            cost = pos_usd * cfg["swap_cost_pct"] + cfg["gas_usd"]
            m["costs_usd"] += cost
            m["rebalances"] += 1
            open_position(state, mode, pos_usd + m["earned_usd"] - m["pending_cost"] - cost, p, cfg)
            m["compounded_usd"] += m["earned_usd"]; m["earned_usd"] = 0.0; m["pending_cost"] = 0.0
            m["last_compound"] = snap["ts"]
        elif compound_due and not out and m["earned_usd"] > 0:
            m["costs_usd"] += cfg["gas_usd"]
            open_position(state, mode, pos_usd + m["earned_usd"] - cfg["gas_usd"], p, cfg)
            m["compounded_usd"] += m["earned_usd"]; m["earned_usd"] = 0.0
            m["last_compound"] = snap["ts"]
        a0, a1 = amounts(m["L"], p, m["pa"], m["pb"])
        m["value_usd"] = usd_value(state, a0, a1, p) + m["earned_usd"]
    state["last"] = {k: snap[k] for k in ("ts", "sqrt", "fg0", "fg1", "rg")}
    if snap.get("rg") is not None and prev.get("rg") is not None and reward_delta(snap["rg"], prev["rg"]) == 0:
        state["last"]["rg"] = prev["rg"]  # never step the saved counter backwards
    if snap.get("gauge"):
        state["gauge"] = dict(snap["gauge"])
    return p


def new_state(tokens, snap, cfg):
    usdc_is_token1 = tokens[1]["symbol"].upper().startswith("USDC")
    st = {"created": snap["ts"], "dec0": tokens[0]["decimals"], "dec1": tokens[1]["decimals"],
          "sym0": tokens[0]["symbol"], "sym1": tokens[1]["symbol"], "usdc_is_token1": usdc_is_token1,
          "last": {k: snap[k] for k in ("ts", "sqrt", "fg0", "fg1", "rg")}}
    p = price_from_sqrt(snap["sqrt"])
    for mode in ("fee", "reward"):
        st[mode] = {"earned_usd": 0.0, "compounded_usd": 0.0, "aero": 0.0, "costs_usd": 0.0,
                    "pending_cost": 0.0, "rebalances": 0, "hours_in": 0.0, "hours_total": 0.0,
                    "last_compound": snap["ts"], "value_usd": cfg["capital_usd"]}
        open_position(st, mode, cfg["capital_usd"], p, cfg)
    return st


def write_log(state, p):
    new = not os.path.exists(LOG)
    with open(LOG, "a", newline="") as fh:
        w = csv.writer(fh)
        if new:
            w.writerow(["utc", "price", "fee_value", "fee_earned_total", "fee_rebal",
                        "rew_value", "rew_aero_total", "rew_rebal"])
        f, r = state["fee"], state["reward"]
        w.writerow([time.strftime("%Y-%m-%d %H:%M", time.gmtime(state["last"]["ts"])), f"{p:.8f}",
                    round(f["value_usd"], 4), round(f["earned_usd"] + f["compounded_usd"], 4), f["rebalances"],
                    round(r["value_usd"], 4), round(r["aero"], 6), r["rebalances"]])


def report(state, cfg):
    days = (state["last"]["ts"] - state["created"]) / 86400
    print(f"Pool {state['sym0']}/{state['sym1']} · tracking {days:.1f} days · start ${cfg['capital_usd']:.0f}")
    base = cfg["capital_usd"] * ((1 + cfg["baseline_apy"]) ** (days / 365))
    print(f"  Baseline (USDC @ {cfg['baseline_apy']*100:.1f}%): ${base:,.2f}")
    for mode, label in (("fee", "Fee mode (unstaked)"), ("reward", "Reward mode (staked, AERO)")):
        m = state[mode]
        v = m["value_usd"]
        apy = (v / cfg["capital_usd"]) ** (365 / days) - 1 if days >= 1 else float("nan")
        inr = m["hours_in"] / m["hours_total"] * 100 if m["hours_total"] else 0
        extra = f" · AERO earned {m['aero']:.4f}" if mode == "reward" else ""
        print(f"  {label}: ${v:,.2f} · annualised {apy*100:.1f}% · in range {inr:.0f}% · "
              f"re-centres {m['rebalances']} · costs ${m['costs_usd']:.2f}{extra}")
    print("  " + gauge_status(state.get("gauge")))
    if days < 14:
        print("  (Under 14 days: annualised numbers are noisy.)")


def cadence(log_path, now_ts, days=7):
    """How often the tracker really ran over the last `days`: (runs, longest gap in hours).
    The last run before the window anchors the first gap, so an outage that started
    earlier still counts."""
    try:
        with open(log_path) as fh:
            rows = list(csv.DictReader(fh))
    except OSError:
        return 0, None
    cutoff = now_ts - days * 86400
    ts = sorted(calendar.timegm(time.strptime(r["utc"], "%Y-%m-%d %H:%M")) for r in rows if r.get("utc"))
    if not ts:
        return 0, None
    inside = [t for t in ts if t >= cutoff]
    before = [t for t in ts if t < cutoff]
    points = before[-1:] + inside
    gaps = [b - a for a, b in zip(points, points[1:] + [now_ts])]
    return len(inside), max(gaps) / 3600


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--report", action="store_true")
    ap.add_argument("--diagnose", action="store_true", help="read the pool's gauge state once; writes nothing")
    a = ap.parse_args()
    if a.diagnose:
        snap = Chain(CONFIG).snapshot()
        g = snap["gauge"]
        for k in ("gauge", "rate", "reserve", "period_finish", "rollover", "last_updated", "block_ts",
                  "liq", "sliq", "rg_stored"):
            print(f"{k}: {g.get(k)}")
        print(f"rg_pending: {snap['rg']}")
        print(f"aero_usd: {snap['aero_usd']}")
        print(gauge_status(g))
        return
    if a.report:
        with open(STATE) as fh:
            st = json.load(fh)
        report(st, CONFIG)
        runs, gap = cadence(LOG, st["last"]["ts"])
        if gap is not None:
            print(f"  Runs in last 7 days: {runs} (every 10 min would be ~1,008) · longest gap {gap:.1f} h")
        return
    chain = Chain(CONFIG)
    snap = chain.snapshot()
    if not os.path.exists(STATE):
        state = new_state(chain.token_info(), snap, CONFIG)
        p = price_from_sqrt(snap["sqrt"])
    else:
        with open(STATE) as fh:
            state = json.load(fh)
        p = tick(state, snap, CONFIG)
    with open(STATE + ".tmp", "w") as fh:
        json.dump(state, fh)
    os.replace(STATE + ".tmp", STATE)
    write_log(state, p)


if __name__ == "__main__":
    main()
