"""Offline shadow qualification. No network, credentials, or web3 dependency."""
import copy
from decimal import Decimal as D
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ops" / "lp-paper-v1.1"))
import lp_integrity as lp
import collect

ZERO_COST = {k: D(0) for k in lp.COSTS}
T0 = 1796000000


def root(tick=740, rate=10**15, stake=10**12):
    sq = int(D(lp.Q96) * (D("1.0001") ** (D(tick) + D("0.5"))).sqrt())
    return dict(schema="lp-evidence-v1.1", chain_id=8453, pool=lp.POOL,
                gauge="gauge", factory="factory", gauge_factory="gf", voter="voter",
                price_pool=lp.PRICE_POOL, token0="eurc", token1="usdc",
                reward_token="aero", price_token0="aero", price_token1="usdc",
                dec0=6, dec1=6, reward_dec=18, price_dec0=18, price_dec1=6,
                symbols=["EURC", "USDC"], code_hashes={"pool": {"runtime": "fixture"}},
                spacing=10, sqrt=sq, tick=tick, block=100, ts=T0,
                hash="0x" + format(100, "064x"), finalized=True, liq=2 * 10**12, sliq=stake,
                fg0=0, fg1=0, rg=0, rate=rate, gauge_rate=rate,
                reserve=10**28, last_updated=T0, finish=T0 + 90 * lp.DAY,
                gauge_finish=T0 + 90 * lp.DAY, alive=True, penalty_bps=0, min_stake=0,
                unstaked_fee=0, swap_fee=100, aero_usdc="1", logs_complete=False, logs=[], errors=[])


def step(a, dt=600, **kw):
    b = copy.deepcopy(a)
    b.update(block=a["block"] + max(1, dt // 2), ts=a["ts"] + dt,
             from_block=a["block"], from_hash=a["hash"], logs_complete=True, logs=[], errors=[])
    b["hash"] = "0x" + format(b["block"], "064x")
    b.update(kw)
    return b


def swap(b, amount1=10**6):
    return dict(address=b["pool"], kind="Swap", block=b["block"], index=0,
                tick=b["tick"], liquidity=b["liq"], sqrt=b["sqrt"], amount0=-1, amount1=amount1)


class IntegrityTest(unittest.TestCase):
    def test_unchanged_storage_accrues_pending_rewards(self):
        a = root()
        b = step(a)
        self.assertEqual(a["rg"], b["rg"])
        self.assertGreater(lp.effective_reward_growth(b), lp.effective_reward_growth(a))
        self.assertIsNone(lp.supported_interval(a, b))
        r = lp.replay([a, b], cfg=ZERO_COST)
        reward = r["modes"]["reward"]
        self.assertGreater(reward["earned_tokens"][2], 0)
        self.assertEqual(reward["asset_pnl_usdc"], 0)
        L = lp.Position("reward", a, ZERO_COST).L
        expected = D(a["rate"] * 600) * L / (a["sliq"] + L) / 10**18
        self.assertEqual(reward["earned_tokens"][2], expected)

    def test_storage_flush_no_double_count(self):
        a = root()
        b = step(a)
        c = step(b)
        spent = a["rate"] * 1200
        c.update(rg=spent * lp.Q128 // a["sliq"], last_updated=c["ts"], reserve=a["reserve"] - spent)
        self.assertIsNone(lp.supported_interval(b, c))
        L = lp.Position("reward", a, ZERO_COST).L
        r = lp.replay([a, b, c], cfg=ZERO_COST)["modes"]["reward"]
        self.assertAlmostEqual(r["earned_tokens"][2], D(spent) * L / (a["sliq"] + L) / 10**18, places=25)

    def test_reserve_cap_and_true_zero(self):
        a = root()
        a["reserve"] = a["rate"] * 100
        b = step(a)
        c = step(b)
        self.assertEqual(lp.pending_emission(b), a["reserve"])
        self.assertEqual(lp.accrual(b, c, 100, lp.range_for(a), "reward")[2], 0)
        self.assertIsNone(lp.supported_interval(b, c))
        z = root(rate=0)
        self.assertEqual(lp.replay([z, step(z)], cfg=ZERO_COST)["modes"]["reward"]["earned_tokens"][2], 0)

    def test_price_appreciation_is_not_yield(self):
        a = root(rate=0)
        b = step(a, sqrt=a["sqrt"] * 1000001 // 1000000)
        b["logs"] = [swap(b)]
        r = lp.replay([a, b], cfg=ZERO_COST)
        self.assertEqual(r["gaps"], [])
        for mode in r["modes"].values():
            self.assertGreater(mode["asset_pnl_usdc"], 0)
            self.assertEqual(mode["booked_income_usdc"], 0)
            self.assertAlmostEqual(mode["nav_usdc"], mode["accounting_bridge_usdc"], places=18)

    def test_fee_reward_exclusive(self):
        a = root()
        b = step(a, fg1=10**6 * lp.Q128 // (a["liq"] - a["sliq"]))
        b["logs"] = [swap(b)]
        r = lp.replay([a, b], cfg=ZERO_COST)["modes"]
        self.assertGreater(r["fee"]["earned_tokens"][1], 0)
        self.assertEqual(r["fee"]["earned_tokens"][2], 0)
        self.assertEqual(r["reward"]["earned_tokens"][1], 0)

    def test_reward_quote_missing_then_recovers(self):
        a = root()
        b = step(a, aero_usdc=None)
        c = step(b, aero_usdc="2")
        r1 = lp.replay([a, b], cfg=ZERO_COST)["modes"]["reward"]
        self.assertIsNone(r1["nav_usdc"])
        self.assertGreater(r1["unpriced_pending_tokens"][2], 0)
        r2 = lp.replay([a, b, c], cfg=ZERO_COST)["modes"]["reward"]
        self.assertEqual(r2["deferred_valuation_usdc"], r1["earned_tokens"][2] * 2)
        self.assertIn("MISSING_VALUATION", r2["blockers"])
        self.assertAlmostEqual(r2["nav_usdc"], r2["accounting_bridge_usdc"], places=18)

    def test_reward_mark_changes_separate_from_income(self):
        a = root()
        b = step(a)
        c = step(b, aero_usdc="3")
        r1 = lp.replay([a, b], cfg=ZERO_COST)["modes"]["reward"]
        r2 = lp.replay([a, b, c], cfg=ZERO_COST)["modes"]["reward"]
        self.assertAlmostEqual(r2["token_mark_change_usdc"], r1["earned_tokens"][2] * 2, places=22)

    def test_gaps_missing_logs_unfinalized(self):
        a = root()
        for b, reason in [(step(a, 16 * 3600), "observation_gap"),
                          (step(a, logs_complete=False), "missing_logs"),
                          (step(a, finalized=False), "unfinalized_evidence"),
                          (step(a, from_hash="wrong"), "missing_ancestry")]:
            r = lp.replay([a, b], cfg=ZERO_COST)
            self.assertEqual(r["gaps"][0]["reason"], reason)
            self.assertEqual(r["modes"]["reward"]["seconds_in"], 0)
            self.assertIn("INCOMPLETE_INTERVAL_EVIDENCE", r["modes"]["reward"]["blockers"])

    def test_crossing_even_with_matching_endpoints(self):
        a = root()
        b = step(a)
        e = swap(b)
        e["tick"] += 200
        b["logs"] = [e]
        self.assertEqual(lp.supported_interval(a, b), "swap_crossing_requires_replay")

    def test_event_unknown_epoch_stake_and_no_reference(self):
        a = root()
        b = step(a)
        b["logs"] = [dict(address=a["gauge"], kind="Deposit", block=b["block"], index=0)]
        self.assertIn("unsupported_event", lp.supported_interval(a, b))
        self.assertEqual(lp.supported_interval(a, step(a, sliq=a["sliq"] + 1)), "state_transition_requires_replay")
        a["finish"] = a["gauge_finish"] = a["ts"] + 300
        self.assertEqual(lp.supported_interval(a, step(a)), "epoch_boundary_requires_replay")
        z = root(stake=0)
        self.assertEqual(lp.supported_interval(z, step(z)), "zero_real_stake_counterfactual_requires_replay")

    def test_counter_wrap_and_reset(self):
        a = root()
        a["rg"] = lp.U256 - 5
        b = step(a)
        self.assertIsNone(lp.supported_interval(a, b))
        bad = step(a, rg=1000)
        self.assertEqual(lp.supported_interval(a, bad), "reward_counter_unreconciled")
        z = root(rate=0)
        z["fg0"] = 100
        self.assertEqual(lp.supported_interval(z, step(z, fg0=0)), "fee_counter_unreconciled")

    def test_duplicate_and_identity_change_rejected(self):
        a = root()
        with self.assertRaisesRegex(ValueError, "duplicate_or_out_of_order"):
            lp.replay([a, a])
        with self.assertRaisesRegex(ValueError, "contract_identity_changed"):
            lp.replay([a, step(a, reward_token="different")])

    def test_costs_entry_exit_and_penalty(self):
        a = root()
        a["penalty_bps"], a["min_stake"] = 500, 3600
        b = step(a)
        r = lp.replay([a, b])["modes"]["reward"]
        self.assertGreater(r["costs_paid_usdc"], 0)
        self.assertGreater(r["estimated_exit_cost_usdc"], r["earned_tokens"][2] * D(".05"))
        self.assertLess(r["net_liquidation_usdc"], r["nav_usdc"])
        self.assertAlmostEqual(r["nav_usdc"], r["accounting_bridge_usdc"], places=18)

    def test_recentre_requires_six_known_hours(self):
        a = root(rate=0)
        m = lp.Position("fee", a, lp.COSTS)
        outside = root(tick=a["tick"] + 500, rate=0)
        b = step(a, tick=outside["tick"], sqrt=outside["sqrt"])
        m.advance(a, b, "crossing")
        self.assertEqual(m.rebalances, 0)
        for i in range(36):
            c = step(b)
            self.assertIsNone(lp.supported_interval(b, c))
            m.advance(b, c, None)
            b = c
            if i < 35:
                self.assertEqual(m.rebalances, 0)
        self.assertEqual(m.rebalances, 1)
        self.assertTrue(lp.in_range(b, m.bounds))
        self.assertEqual(m.cost_ledger[-1]["kind"], "recenter")
        m.report(b)

    def test_compounding_cost_and_quantities_no_double_count(self):
        a = root()
        m = lp.Position("reward", a, lp.COSTS)
        m.credit([D(0), D(0), D(10)], lp.prices(a))
        b = step(a, dt=7 * lp.DAY, aero_usdc="2")
        self.assertTrue(m.operation(b, m.previous_lp, "compound"))
        r = m.report(b)
        self.assertEqual(r["earned_tokens"][2], 10)
        self.assertEqual(r["pending_tokens"][2], 0)
        self.assertEqual(r["token_mark_change_usdc"], 10)
        self.assertGreater(r["costs_paid_usdc"], 0)
        self.assertAlmostEqual(r["nav_usdc"], r["accounting_bridge_usdc"], places=18)

    def test_baseline_and_30_day_boundary(self):
        a = root()
        # Exactly thirty days of synthetic supported 15-minute intervals.
        snaps = [a]
        for i in range(30 * lp.DAY // lp.MAX_GAP):
            snaps.append(step(snaps[-1], lp.MAX_GAP))
        profile = dict(identity=lp.identity(a), reviewed_source="synthetic test fixture",
                       cost_assumptions={k: str(v) for k, v in ZERO_COST.items()})
        short = lp.replay(snaps[:2], profile, ZERO_COST)
        self.assertIn("MINIMUM_30_DAYS", short["modes"]["reward"]["blockers"])
        self.assertEqual(short["baseline_usdc"], lp.CAPITAL * (1 + lp.BASELINE) ** (short["days"] / 365))
        full = lp.replay(snaps, profile, ZERO_COST)
        self.assertEqual(full["days"], 30)
        self.assertNotIn("MINIMUM_30_DAYS", full["modes"]["reward"]["blockers"])
        self.assertEqual(full["modes"]["reward"]["research_gate"], "ELIGIBLE_FOR_INDEPENDENT_REVIEW")
        self.assertEqual(full["qualification"], "HOLD")
        self.assertFalse(full["live_authority"])

    def test_no_profile_no_gate(self):
        a = root()
        r = lp.replay([a, step(a)])
        self.assertIn("CONTRACT_AND_COST_PROFILE_NOT_REVIEWED", r["modes"]["fee"]["blockers"])
        self.assertEqual(r["legacy_head_preserved"], lp.LEGACY_HEAD)

    def test_immutable_archive_and_legacy_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            collect.immutable_write(path, "block-0001.json", {"a": 1})
            collect.immutable_write(path, "block-0001.json", {"a": 1})
            with self.assertRaisesRegex(ValueError, "immutable_evidence_conflict"):
                collect.immutable_write(path, "block-0001.json", {"a": 2})
            self.assertEqual(json.loads((path / "block-0001.json").read_text()), {"a": 1})
            (path / "lp_state.json").write_text("legacy")
            with self.assertRaisesRegex(ValueError, "legacy_files_present"):
                collect.safe_directory(path)
            self.assertEqual((path / "lp_state.json").read_text(), "legacy")

    def test_no_transaction_or_signing_surface(self):
        for name in ("lp_integrity.py", "collect.py"):
            src = (Path(lp.__file__).parent / name).read_text()
            for banned in ("private_key", "sign_transaction", "send_raw_transaction",
                           "build_transaction", "send_transaction", ".transact("):
                self.assertNotIn(banned, src)


if __name__ == "__main__":
    unittest.main()
