"""Adversarial coverage for Genesis Auction Intelligence v1 (Claude audit, PR #116).
Offline, deterministic, synthetic only: no performance claim can be drawn from these fixtures.

Tests pin behaviour the README requires. The audit's findings F1-F6 were first pinned as
expectedFailure tests; after the fixes (Colby approved 2026-12-11) they are ordinary acceptance tests.
"""
import random
import unittest
from decimal import Decimal

import auction as A
from auction import Bar, Coverage, Trade, Unqualified

DAY, HOUR = A.DAY, A.HOUR
T0 = 1_765_411_200_000            # 2025-12-11T00:00:00Z, a UTC midnight
V, M = "hyperliquid", "BTC"


def cov(start=T0 - 10 * DAY, end=T0, known=None, gaps=(), verified=True, ev="ev-1"):
    return Coverage(V, M, start, end, end if known is None else known, verified, ev, gaps)


def tr(ms, px, sz, tid, rx=None):
    return Trade(V, M, ms, ms + 50 if rx is None else rx, tid, str(px), str(sz))


def trades_in(start, end, n=400, seed=7, base=100_000):
    rnd = random.Random(seed)
    out = []
    for i in range(n):
        t = start + (end - start) * i // n
        out.append(tr(t, base + rnd.randint(-500, 500), Decimal(rnd.randint(1, 900)) / 1000, i))
    return out


class ReconnectGapsAndCoverage(unittest.TestCase):
    def test_gap_partially_overlapping_window_fails(self):
        c = cov(gaps=((T0 - DAY - 60_000, T0 - DAY + 60_000),))
        with self.assertRaises(Unqualified):
            A.build_profile(trades_in(T0 - DAY, T0), c, T0 - DAY, T0, T0, "10")

    def test_gap_touching_window_edge_is_outside_half_open_window(self):
        c = cov(gaps=((T0 - 2 * DAY, T0 - DAY),))  # ends exactly where the window starts
        p = A.build_profile(trades_in(T0 - DAY, T0), c, T0 - DAY, T0, T0, "10")
        self.assertGreater(p.total_volume, 0)

    def test_coverage_ending_before_window_end_fails(self):
        with self.assertRaises(Unqualified):
            A.build_profile(trades_in(T0 - DAY, T0), cov(end=T0 - 1), T0 - DAY, T0, T0, "10")

    def test_attestation_known_after_cutoff_fails(self):
        with self.assertRaises(Unqualified):
            A.build_profile(trades_in(T0 - DAY, T0), cov(known=T0 + 1), T0 - DAY, T0, T0, "10")

    def test_unverified_or_unattributed_coverage_fails(self):
        for c in (cov(verified=False), cov(ev=""), cov(verified=1)):
            with self.assertRaises(Unqualified):
                A.build_profile(trades_in(T0 - DAY, T0), c, T0 - DAY, T0, T0, "10")


class LatencyAndClocks(unittest.TestCase):
    def test_trade_received_exactly_at_cutoff_counts_one_ms_later_does_not(self):
        base = trades_in(T0 - DAY, T0 - HOUR, n=50)
        at = tr(T0 - 1000, 200_000, 5, 10_000, rx=T0)
        late = tr(T0 - 1000, 300_000, 5, 10_001, rx=T0 + 1)
        p = A.build_profile(base + [at, late], cov(), T0 - DAY, T0, T0, "1000")
        prices = {b for b, _ in p.bins}
        self.assertIn(Decimal(200_000), prices)
        self.assertNotIn(Decimal(300_000), prices)

    def test_small_collector_clock_skew_is_tolerated_and_recorded(self):
        # F1: skew within the declared tolerance keeps the trade and is recorded on the profile.
        rows = trades_in(T0 - DAY, T0) + [tr(T0 - 5000, 100_000, 1, 99_999, rx=T0 - 5001)]
        p = A.build_profile(rows, cov(), T0 - DAY, T0, T0, "10")
        self.assertEqual((p.skewed_trades, p.max_clock_skew_ms), (1, 1))
        edge = trades_in(T0 - DAY, T0) + [tr(T0 - 5000, 100_000, 1, 99_999, rx=T0 - 5000 - A.MAX_CLOCK_SKEW_MS)]
        self.assertEqual(A.build_profile(edge, cov(), T0 - DAY, T0, T0, "10").max_clock_skew_ms, A.MAX_CLOCK_SKEW_MS)

    def test_clock_skew_beyond_tolerance_fails(self):
        rows = trades_in(T0 - DAY, T0) + [tr(T0 - 5000, 100_000, 1, 99_999, rx=T0 - 5001 - A.MAX_CLOCK_SKEW_MS)]
        with self.assertRaises(Unqualified):
            A.build_profile(rows, cov(), T0 - DAY, T0, T0, "10")


class IncompleteAndMalformedInput(unittest.TestCase):
    def test_empty_window_fails(self):
        with self.assertRaises(Unqualified):
            A.build_profile(trades_in(T0 - 3 * DAY, T0 - 2 * DAY), cov(), T0 - DAY, T0, T0, "10")

    def test_nonfinite_float_bool_and_negative_inputs_fail(self):
        good = trades_in(T0 - DAY, T0, n=20)
        bad_rows = [Trade(V, M, T0 - 10, T0 - 5, 1, "NaN", "1"),
                    Trade(V, M, T0 - 10, T0 - 5, 1, "100", "-1"),
                    Trade(V, M, T0 - 10, T0 - 5, 1, 100.5, "1"),
                    Trade(V, M, True, T0 - 5, 1, "100", "1"),
                    Trade(V, M, T0 - 10, T0 - 5, -1, "100", "1")]
        for row in bad_rows:
            with self.assertRaises(Unqualified, msg=repr(row)):
                A.build_profile(good + [row], cov(), T0 - DAY, T0, T0, "10")

    def test_float_bin_width_rejected(self):
        with self.assertRaises(Unqualified):
            A.build_profile(trades_in(T0 - DAY, T0), cov(), T0 - DAY, T0, T0, 10.0)

    def test_same_tid_with_different_timestamps_is_a_conflict_not_volume(self):
        # F2: the same tid with a 1 ms different time is a conflict; it can never add volume.
        rows = [tr(T0 - 5000, 100_000, 2, 42), tr(T0 - 4999, 100_000, 2, 42)]
        with self.assertRaises(Unqualified):
            A.build_profile(rows, cov(), T0 - DAY, T0, T0, "10")
        same = [tr(T0 - 5000, 100_000, 2, 42), tr(T0 - 5000, 100_000, 2, 42, rx=T0 - 1000)]
        self.assertEqual(A.build_profile(same, cov(), T0 - DAY, T0, T0, "10").total_volume, Decimal(2))


class ConservationOrderAndBins(unittest.TestCase):
    def test_volume_conserved_and_value_area_holds_at_least_70pct(self):
        for seed in range(25):
            rows = trades_in(T0 - DAY, T0, n=300, seed=seed)
            p = A.build_profile(rows, cov(), T0 - DAY, T0, T0, "7")
            self.assertEqual(sum(v for _, v in p.bins), p.total_volume)
            self.assertEqual(p.total_volume, sum(Decimal(t.size) for t in rows))
            self.assertGreaterEqual(p.value_volume, p.total_volume * Decimal("0.70"))
            inside = sum(v for b, v in p.bins if p.val <= b < p.vah)
            self.assertEqual(inside, p.value_volume)
            self.assertTrue(p.val <= p.poc < p.vah)

    def test_input_order_and_duplicates_do_not_change_the_profile(self):
        rows = trades_in(T0 - DAY, T0, n=250, seed=3)
        ref = A.build_profile(rows, cov(), T0 - DAY, T0, T0, "5")
        for seed in range(10):
            shuffled = rows + rows[: 40]          # exact replays of 40 trades
            random.Random(seed).shuffle(shuffled)
            p = A.build_profile(shuffled, cov(), T0 - DAY, T0, T0, "5")
            self.assertEqual((p.poc, p.val, p.vah, p.total_volume, p.bins),
                             (ref.poc, ref.val, ref.vah, ref.total_volume, ref.bins))

    def test_bin_width_sensitivity_is_bounded(self):
        rows = trades_in(T0 - DAY, T0, n=500, seed=11)
        widths = ("1", "5", "25", "100")
        profiles = [A.build_profile(rows, cov(), T0 - DAY, T0, T0, w) for w in widths]
        for p in profiles:   # every representation still covers >= 70% inside its own bounds
            self.assertGreaterEqual(p.value_volume / p.total_volume, Decimal("0.70"))
        # Coarser bins can only widen or keep the value area span in price terms on this fixture,
        # which is why the README requires a preregistered width per instrument.
        spans = [p.vah - p.val for p in profiles]
        self.assertNotEqual(len({p.poc for p in profiles}), 1, "POC moves with bin width")
        self.assertGreater(max(spans), min(spans))

    def test_memory_bound_rejects_outlier_price_range(self):
        rows = trades_in(T0 - DAY, T0, n=50) + [tr(T0 - 100, 10_000_000, 1, 77_777)]
        with self.assertRaises(Unqualified):
            A.build_profile(rows, cov(), T0 - DAY, T0, T0, "1")

    def test_many_trades_in_one_bin_is_bounded_memory(self):
        rows = [tr(T0 - DAY + i * 10, 100_000, "0.001", i) for i in range(20_000)]
        p = A.build_profile(rows, cov(), T0 - DAY, T0, T0, "10")
        self.assertEqual(len(p.bins), 1)
        self.assertEqual(p.total_volume, Decimal("20.000"))


class UtcBoundaries(unittest.TestCase):
    def test_cutoff_exactly_at_midnight_uses_the_full_previous_day(self):
        rows = trades_in(T0 - 8 * DAY, T0, n=2000)
        ps = A.reference_profiles(rows, cov(), T0, "10")
        self.assertEqual((ps["previous_utc_day"].start_ms, ps["previous_utc_day"].end_ms), (T0 - DAY, T0))
        self.assertEqual((ps["rolling_24h"].start_ms, ps["rolling_24h"].end_ms), (T0 - DAY, T0))

    def test_cutoff_one_ms_after_midnight_switches_session(self):
        rows = trades_in(T0 - 8 * DAY, T0 + 1, n=2000)
        ps = A.reference_profiles(rows, cov(end=T0 + 1), T0 + 1, "10")
        self.assertEqual((ps["previous_utc_day"].start_ms, ps["previous_utc_day"].end_ms), (T0 - DAY, T0))


class ConfirmationBars(unittest.TestCase):
    def setUp(self):
        rows = trades_in(T0 - 8 * DAY, T0, n=3000)
        self.ps = A.reference_profiles(rows, cov(), T0, "10")
        self.p = self.ps["rolling_24h"]

    def bar(self, start, lo, hi, close, rx=None):
        return Bar(V, M, start, start + HOUR, start + HOUR + 1000 if rx is None else rx,
                   str(lo), str(hi), str(close), True)

    def test_profile_built_into_the_first_bar_is_look_ahead(self):
        late = A.build_profile(trades_in(T0 - DAY + HOUR, T0 + HOUR, n=500), cov(end=T0 + HOUR),
                               T0 - DAY + HOUR, T0 + HOUR, T0 + HOUR, "10")
        with self.assertRaises(Unqualified):
            A.classify(late, self.bar(T0, 1, 2, 1), self.bar(T0 + HOUR, 1, 2, 1), T0 + 2 * HOUR + 5000)

    def test_bar_received_after_decision_is_rejected(self):
        with self.assertRaises(Unqualified):
            A.classify(self.p, self.bar(T0, 1, 2, 1), self.bar(T0 + HOUR, 1, 2, 1, rx=T0 + 3 * HOUR),
                       T0 + 2 * HOUR + 5000)

    def test_close_exactly_at_vah_is_outside_value(self):
        vah, val = self.p.vah, self.p.val
        prev = self.bar(T0, val, vah + 10, vah)
        cur = self.bar(T0 + HOUR, val, vah + 10, vah)
        self.assertEqual(A.classify(self.p, prev, cur, T0 + 2 * HOUR + 5000), "ACCEPT_ABOVE")

    def test_confirmation_bars_must_be_hour_aligned(self):
        # F3: a bar starting at :30 is not one of the scanner's closed 1h bars.
        off = T0 + 30 * 60_000
        with self.assertRaises(Unqualified):
            A.classify(self.p, self.bar(off, 1, 2, 1), self.bar(off + HOUR, 1, 2, 1), off + 2 * HOUR + 5000)


class HoldoutAccounting(unittest.TestCase):
    def row(self, k, t, net, verified=True, side="BUY"):
        return {"decision_id": k, "decision_ms": t, "closed_ms": t + HOUR, "side": side,
                "venue": V, "asset": M, "net_bps": net, "outcome_verified": verified}

    def test_rows_outside_holdout_are_ignored_and_unresolved_are_counted(self):
        base = [self.row("a", T0 - 1, "5"), self.row("b", T0 + 10, "5"),
                self.row("c", T0 + 20, "5", verified=False)]
        r = A.evaluate_holdout(base, [], T0, T0 + DAY, T0 + 2 * DAY)
        self.assertEqual(r["groups"]["BASELINE_ALL"]["n"], 1)
        self.assertEqual(r["unresolved_outcomes"], 1)
        self.assertEqual(r["missing_profile"], 1)

    def test_outcome_closing_after_evaluation_time_is_unresolved(self):
        late = self.row("x", T0 + 10, "5")
        late["closed_ms"] = T0 + 3 * DAY
        r = A.evaluate_holdout([late], [], T0, T0 + DAY, T0 + 2 * DAY)
        self.assertEqual(r["unresolved_outcomes"], 1)

    def test_json_ledger_numbers_are_loaded_exactly(self):
        # F4: the loader parses numbers as Decimal; floats are still refused if passed directly.
        import json as _json
        text = _json.dumps([self.row("a", T0 + 10, 12.5), self.row("b", T0 + 20, -0.1)])
        rows = A.load_ledger_json(text)
        self.assertEqual(rows[0]["net_bps"], Decimal("12.5"))
        r = A.evaluate_holdout(rows, [], T0, T0 + DAY, T0 + 2 * DAY)
        self.assertEqual(r["groups"]["BASELINE_ALL"]["net_bps_sum"], "12.4")
        with self.assertRaises(Unqualified):
            A.evaluate_holdout([self.row("a", T0 + 10, 12.5)], [], T0, T0 + DAY, T0 + 2 * DAY)
        for bad in ('[{"net_bps": NaN}]', '{bad', 12):
            with self.assertRaises(Unqualified):
                A.load_ledger_json(bad)

    def test_holdout_reports_chronological_drawdown_and_block_bootstrap(self):
        # F5: drawdown in cumulative net bps, in decision-time order regardless of row order.
        seq = ["10", "-30", "5", "-10", "20"]
        rows = [self.row(str(i), T0 + i * 7 * HOUR, v) for i, v in enumerate(seq)]
        r = A.evaluate_holdout(list(reversed(rows)), [], T0, T0 + 3 * DAY, T0 + 4 * DAY)
        g = r["groups"]["BASELINE_ALL"]
        self.assertEqual(g["max_drawdown_bps"], "35")
        lo, hi = map(Decimal, g["bootstrap_ci_95"])
        self.assertTrue(lo <= Decimal(g["mean_net_bps"]) <= hi)
        again = A.evaluate_holdout(rows, [], T0, T0 + 3 * DAY, T0 + 4 * DAY)["groups"]["BASELINE_ALL"]
        self.assertEqual(again["bootstrap_ci_95"], g["bootstrap_ci_95"], "deterministic for a seed")
        one_day = A.evaluate_holdout([self.row("a", T0 + 10, "5")], [], T0, T0 + DAY, T0 + 2 * DAY)
        self.assertIsNone(one_day["groups"]["BASELINE_ALL"]["bootstrap_ci_95"], "no interval from one block")
        with self.assertRaises(Unqualified):
            A.block_bootstrap_mean([(T0, Decimal(1))], iterations=10)


class Preregistration(unittest.TestCase):
    def test_bin_width_is_selected_from_training_prices_only(self):
        # F6: median daily price range / target bins, from whole training days only.
        train = trades_in(T0 - 10 * DAY, T0 - 2 * DAY, n=4000, seed=5)   # ranges ~1000
        wild = [tr(T0 - DAY + i, 100_000 + (i % 2) * 90_000, 1, 50_000 + i) for i in range(100)]
        cands = ["1", "5", "10", "20", "50", "100"]
        w = A.select_bin_width(train + wild, cov(), T0 - 10 * DAY, T0 - 2 * DAY, T0, cands, target_bins=50)
        self.assertEqual(w, Decimal("20"))
        self.assertEqual(w, A.select_bin_width(train, cov(), T0 - 10 * DAY, T0 - 2 * DAY, T0, cands, 50),
                         "data after the training interval cannot change the width")
        with self.assertRaises(Unqualified):
            A.select_bin_width(train, cov(), T0 - 10 * DAY, T0 - 10 * DAY + HOUR, T0, cands)
        with self.assertRaises(Unqualified):   # selection cannot predate the end of training
            A.select_bin_width(train, cov(), T0 - 10 * DAY, T0 - 2 * DAY, T0 - 3 * DAY, cands)

    def test_frozen_widths_refuse_decisions_before_the_freeze(self):
        f = A.FrozenBinWidths(((V, M, "20"),), T0 - 10 * DAY, T0 - 2 * DAY, T0 - DAY, "median_daily_range/50")
        self.assertEqual(f.width_for(V, M, T0), Decimal("20"))
        with self.assertRaises(Unqualified):
            f.width_for(V, M, T0 - DAY - 1)
        with self.assertRaises(Unqualified):
            f.width_for(V, "ETH", T0)
        bad = A.FrozenBinWidths(((V, M, "20"),), T0 - 10 * DAY, T0, T0 - DAY, "x")  # frozen before training ended
        with self.assertRaises(Unqualified):
            bad.width_for(V, M, T0 + DAY)


if __name__ == "__main__":
    unittest.main()
