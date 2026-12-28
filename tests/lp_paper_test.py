"""Offline tests for ops/lp-paper-v1/lp_paper.py (no network, no web3 needed)."""
import math, os, sys, unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "ops", "lp-paper-v1"))
import lp_paper as lp  # noqa: E402

EURC_USDC = [{"symbol": "EURC", "decimals": 6}, {"symbol": "USDC", "decimals": 6}]
USDC_EURC = [{"symbol": "USDC", "decimals": 6}, {"symbol": "EURC", "decimals": 6}]


def sqrt_for(p):
    return int(math.sqrt(p) * 2 ** 96)


def snap(ts, p, fg0=0, fg1=0, rg=0, liq=10 ** 15, sliq=10 ** 15, aero_usd=1.0):
    return dict(ts=ts, sqrt=sqrt_for(p), fg0=fg0, fg1=fg1, rg=rg, liq=liq, sliq=sliq, aero_usd=aero_usd)


class LPPaperTest(unittest.TestCase):
    def setUp(self):
        self.cfg = dict(lp.CONFIG)

    def entry_value(self, tokens, p):
        st = lp.new_state(tokens, snap(0, p), self.cfg)
        m = st["fee"]
        a0, a1 = lp.amounts(m["L"], p, m["pa"], m["pb"])
        return lp.usd_value(st, a0, a1, p)

    def test_entry_value_matches_capital_both_token_orders(self):
        self.assertAlmostEqual(self.entry_value(EURC_USDC, 1.17), 1000.0, places=6)
        self.assertAlmostEqual(self.entry_value(USDC_EURC, 1 / 1.17), 1000.0, places=6)

    def test_fee_and_reward_accrual_with_dilution(self):
        st = lp.new_state(EURC_USDC, snap(0, 1.17), self.cfg)
        L, liq = st["fee"]["L"], 10 ** 15
        # 5 USDC of fees and 1 AERO of rewards paid to the real pool's liquidity
        s2 = snap(3600, 1.17, fg1=5_000_000 * lp.Q128 // liq, rg=10 ** 18 * lp.Q128 // liq)
        lp.tick(st, s2, self.cfg)
        expected_share = L / (liq + L)
        self.assertAlmostEqual(st["fee"]["earned_usd"] / (5 * expected_share), 1.0, places=6)
        self.assertAlmostEqual(st["reward"]["aero"] / expected_share, 1.0, places=6)

    def test_no_earnings_out_of_range(self):
        st = lp.new_state(EURC_USDC, snap(0, 1.17), self.cfg)
        lp.tick(st, snap(3600, 1.17 * 1.05, fg1=10 ** 40, rg=10 ** 40), self.cfg)
        self.assertEqual(st["fee"]["earned_usd"], 0.0)
        self.assertEqual(st["reward"]["aero"], 0.0)

    def test_counter_wraparound(self):
        self.assertEqual(lp.growth_delta(5, lp.U256 - 5), 10)

    def test_recentre_after_six_hours_out_of_range(self):
        st = lp.new_state(EURC_USDC, snap(0, 1.17), self.cfg)
        p_out = 1.17 * 1.03
        for h in range(1, 6):
            lp.tick(st, snap(3600 * h, p_out), self.cfg)
        self.assertEqual(st["fee"]["rebalances"], 0)
        for h in range(6, 9):
            lp.tick(st, snap(3600 * h, p_out), self.cfg)
        m = st["fee"]
        self.assertEqual(m["rebalances"], 1)
        self.assertTrue(m["pa"] < p_out < m["pb"])
        self.assertGreater(m["costs_usd"], 0)

    def test_aero_priced_from_slipstream_pool(self):
        self.assertEqual(lp.CONFIG["aero_usdc_pool"].lower(), "0xbe00ff35af70e8415d0eb605a286d8a45466a4c1")

    def test_pending_growth_adds_emissions_since_last_update(self):
        sliq = 10 ** 15
        # 1 AERO/second for 100 s, reserve plenty
        rg = lp.pending_reward_growth(7, 10 ** 18, 10 ** 30, sliq, 1000, 1100)
        self.assertEqual(rg, 7 + 100 * 10 ** 18 * lp.Q128 // sliq)

    def test_pending_growth_capped_at_reserve(self):
        sliq = 10 ** 15
        rg = lp.pending_reward_growth(0, 10 ** 18, 5 * 10 ** 18, sliq, 0, 100)
        self.assertEqual(rg, 5 * 10 ** 18 * lp.Q128 // sliq)

    def test_pending_growth_unchanged_when_nothing_to_add(self):
        for args in ((0, 10 ** 30, 10 ** 15), (10 ** 18, 0, 10 ** 15), (10 ** 18, 10 ** 30, 0)):
            self.assertEqual(lp.pending_reward_growth(42, *args, 0, 100), 42)
        self.assertEqual(lp.pending_reward_growth(42, None, 1, 1, 0, 100), 42)
        self.assertIsNone(lp.pending_reward_growth(None, 1, 1, 1, 0, 100))

    def test_pending_growth_feeds_reward_accrual(self):
        st = lp.new_state(EURC_USDC, snap(0, 1.17), self.cfg)
        L, sliq = st["reward"]["L"], 10 ** 15
        # stored counter never moved, but the gauge paid 1 AERO over the hour
        rg = lp.pending_reward_growth(0, 10 ** 18 // 3600 + 1, 10 ** 18, sliq, 0, 3600)
        lp.tick(st, snap(3600, 1.17, rg=rg, sliq=sliq), self.cfg)
        self.assertAlmostEqual(st["reward"]["aero"] / (L / (sliq + L)), 1.0, places=4)

    def test_gauge_status_lines(self):
        live = dict(gauge="0x" + "1" * 40, rate=10 ** 18, reserve=10 ** 21, period_finish=200, block_ts=100,
                    liq=10 ** 15, sliq=5 * 10 ** 14)
        self.assertIn("AERO/day to stakers", lp.gauge_status(live))
        self.assertIn("50% of active", lp.gauge_status(live))
        self.assertIn("paying 0 AERO", lp.gauge_status(dict(live, rate=0)))
        self.assertIn("paying 0 AERO", lp.gauge_status(dict(live, period_finish=50)))
        self.assertIn("nothing is staked", lp.gauge_status(dict(live, sliq=0)))
        self.assertIn("no gauge", lp.gauge_status(dict(live, gauge="0x" + "0" * 40)))
        self.assertIn("not readable", lp.gauge_status({}))
        self.assertIn("not readable", lp.gauge_status(None))
        for k in ("reserve", "period_finish", "block_ts", "gauge", "sliq"):
            self.assertIn("not readable", lp.gauge_status(dict(live, **{k: None})))

    def test_lower_reward_reading_counts_nothing_and_keeps_saved_counter(self):
        st = lp.new_state(EURC_USDC, snap(0, 1.17, rg=10 ** 30), self.cfg)
        # extrapolated reading earlier, now only the (lower) stored value came back
        lp.tick(st, snap(600, 1.17, rg=10 ** 30 - 5), self.cfg)
        self.assertEqual(st["reward"]["aero"], 0.0)
        self.assertEqual(st["last"]["rg"], 10 ** 30)
        self.assertEqual(lp.reward_delta(5, 15), 0)
        self.assertEqual(lp.reward_delta(5, lp.U256 - 5), 10)  # a true wrap still counts
        self.assertEqual(lp.reward_delta(15, 5), 10)

    def test_cadence_counts_runs_and_longest_gap(self):
        import calendar, tempfile, time as _t
        base = calendar.timegm(_t.strptime("2026-12-18 00:00", "%Y-%m-%d %H:%M"))
        rows = ["utc,price", "2026-12-18 00:00,1", "2026-12-18 00:10,1", "2026-12-18 05:10,1"]
        with tempfile.NamedTemporaryFile("w", suffix=".csv", delete=False) as fh:
            fh.write("\n".join(rows) + "\n")
        runs, gap = lp.cadence(fh.name, base + 6 * 3600, days=0.5)
        os.unlink(fh.name)
        self.assertEqual(runs, 3)
        self.assertAlmostEqual(gap, 5.0)
        self.assertEqual(lp.cadence("/nonexistent.csv", base), (0, None))

    def test_cadence_counts_an_outage_that_began_before_the_window(self):
        import calendar, tempfile, time as _t
        base = calendar.timegm(_t.strptime("2026-12-18 00:00", "%Y-%m-%d %H:%M"))
        with tempfile.NamedTemporaryFile("w", suffix=".csv", delete=False) as fh:
            fh.write("utc,price\n2026-12-01 00:00,1\n2026-12-17 23:50,1\n")
        runs, gap = lp.cadence(fh.name, base, days=7)
        os.unlink(fh.name)
        self.assertEqual(runs, 1)
        self.assertAlmostEqual(gap, (17 * 24 * 60 - 10) / 60)  # Dec 1 -> Dec 17 23:50

    def test_snapshot_reads_behind_head_and_retries_further_back(self):
        calls = []

        class FakeChain(lp.Chain):
            def __init__(self):
                pass

            def _snapshot_at(self, lag):
                calls.append(lag)
                if len(calls) == 1:
                    raise RuntimeError("block not found")
                return {"lag": lag}

        orig_sleep = lp.time.sleep
        lp.time.sleep = lambda s: None
        try:
            self.assertEqual(FakeChain().snapshot(), {"lag": lp.PIN_LAGS[1]})
        finally:
            lp.time.sleep = orig_sleep
        self.assertEqual(calls, list(lp.PIN_LAGS))
        self.assertGreater(lp.PIN_LAGS[0], 0)

    def test_paper_only_no_signing_code(self):
        with open(lp.__file__) as fh:
            src = fh.read()
        for banned in ("private_key", "sign_transaction", "send_raw_transaction", "build_transaction"):
            self.assertNotIn(banned, src)


if __name__ == "__main__":
    unittest.main()
