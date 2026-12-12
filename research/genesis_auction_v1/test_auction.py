import unittest
from dataclasses import replace
from decimal import Decimal
from auction import (Trade, Coverage, Bar, Unqualified, DAY, HOUR, build_profile,
                     reference_profiles, classify, poc_migration, shadow_record,
                     evaluate_holdout)


class AuctionTests(unittest.TestCase):
    def setUp(self):
        self.end = 10 * DAY
        self.start = self.end - DAY
        self.cov = Coverage("hyperliquid", "BTC", self.end - 7 * DAY, self.end,
                            self.end, True, "fixture-coverage")
        self.rows = [Trade("hyperliquid", "BTC", self.start + i + 1,
                           self.start + i + 2, i, str(px), str(sz))
                     for i, (px, sz) in enumerate([(90, 10), (100, 50), (110, 30), (120, 10)])]
        self.p = self.profile(self.rows)

    def profile(self, rows, cov=None):
        return build_profile(rows, cov or self.cov, self.start, self.end, self.end, "10")

    def profiles(self):
        rows = self.rows + [Trade("hyperliquid", "BTC", self.start-DAY+1,
                                  self.start-DAY+2, 99, "90", "2")]
        return reference_profiles(rows, self.cov, self.end, "10")

    def bars(self, a="105", b="125", low="100", high="130"):
        return (Bar("hyperliquid", "BTC", self.end, self.end + HOUR,
                    self.end + HOUR, a, a, a, True),
                Bar("hyperliquid", "BTC", self.end + HOUR, self.end + 2 * HOUR,
                    self.end + 2 * HOUR, low, high, b, True))

    def test_exact_volume_and_contiguous_value_area(self):
        self.assertEqual((self.p.val, self.p.poc, self.p.vah),
                         (Decimal(100), Decimal(105), Decimal(120)))
        self.assertEqual(self.p.total_volume, 100)
        self.assertEqual(self.p.value_volume, 80)

    def test_deterministic_tie(self):
        rows = [replace(self.rows[0], price="90", size="5"),
                replace(self.rows[1], price="100", size="5")]
        self.assertEqual(self.profile(rows).poc, Decimal(95))
        self.assertEqual(self.profile(reversed(rows)), self.profile(rows))

    def test_replay_duplicate_is_not_volume(self):
        self.assertEqual(self.profile(self.rows + [self.rows[0]]), self.p)

    def test_conflicting_duplicate_fails(self):
        with self.assertRaises(Unqualified):
            self.profile(self.rows + [replace(self.rows[0], size="99")])

    def test_future_late_other_market_are_excluded(self):
        extras = [replace(self.rows[0], tid=99, event_ms=self.end, received_ms=self.end),
                  replace(self.rows[0], tid=98, received_ms=self.end + 1),
                  replace(self.rows[0], tid=97, asset="ETH")]
        self.assertEqual(self.profile(self.rows + extras), self.p)

    def test_gap_and_unverified_coverage_fail(self):
        for cov in [replace(self.cov, verified=False),
                    replace(self.cov, known_ms=self.end + 1),
                    replace(self.cov, gaps=((self.start + 10, self.start + 20),)),
                    replace(self.cov, start_ms=self.start + 1)]:
            with self.subTest(cov=cov), self.assertRaises(Unqualified):
                self.profile(self.rows, cov)

    def test_empty_invalid_and_unbounded_profile_fail(self):
        for rows in [[], [replace(self.rows[0], size="-1")],
                     [replace(self.rows[0], price="NaN")],
                     self.rows + [replace(self.rows[0], tid=999, price="1000000")]]:
            with self.subTest(rows=rows), self.assertRaises(Unqualified):
                self.profile(rows)

    def test_acceptance_needs_two_closes(self):
        for a, b, lo, hi, expected in [
            ("125", "126", "124", "130", "ACCEPT_ABOVE"),
            ("95", "94", "91", "99", "ACCEPT_BELOW"),
            ("105", "125", "100", "130", "OUTSIDE_UNCONFIRMED"),
            ("105", "105", "95", "110", "REJECT_VAL"),
            ("105", "105", "101", "125", "REJECT_VAH"),
            ("105", "105", "95", "125", "AMBIGUOUS"),
            ("105", "105", "101", "110", "IN_VALUE")]:
            prev, curr = self.bars(a, b, lo, hi)
            self.assertEqual(classify(self.p, prev, curr, curr.end_ms), expected)

    def test_no_unclosed_future_or_overlapping_bars(self):
        prev, curr = self.bars()
        for p, a, b, t in [(self.p, prev, curr, curr.end_ms - 1),
                           (self.p, prev, replace(curr, verified_closed=False), curr.end_ms),
                           (replace(self.p, asof_ms=self.end + 1), prev, curr, curr.end_ms),
                           (self.p, prev, replace(curr, asset="ETH"), curr.end_ms),
                           (self.p, prev, curr, curr.end_ms + HOUR + 1)]:
            with self.assertRaises(Unqualified):
                classify(p, a, b, t)

    def test_reference_windows_and_poc_migration(self):
        profiles = self.profiles()
        self.assertEqual(profiles["rolling_7d"].start_ms, self.end - 7 * DAY)
        self.assertEqual(profiles["previous_utc_day"].end_ms, self.end)
        self.assertEqual(poc_migration(profiles["rolling_24h"], profiles["prior_24h"]), "UP")
        with self.assertRaises(Unqualified):
            poc_migration(self.p, replace(profiles["prior_24h"], bin_width=Decimal(1)))

    def test_shadow_is_observation_only(self):
        prev, curr = self.bars("125", "126", "124", "130")
        row = shadow_record("baseline-1", "BUY", curr.end_ms,
                            self.profiles(), prev, curr)
        self.assertEqual((row["authority"], row["alignment"], row["poc_migration"]),
                         ("RESEARCH_ONLY", "ALIGNED", "UP"))
        for forbidden in ("score", "execute", "order", "size", "allow_trade"):
            self.assertNotIn(forbidden, row)

    def test_shadow_requires_all_frozen_same_market_windows(self):
        prev, curr = self.bars("125", "126", "124", "130")
        p = self.profiles()
        row = shadow_record("id", "BUY", curr.end_ms, p, prev, curr)
        self.assertEqual(set(row["window_patterns"]),
                         {"rolling_24h", "previous_utc_day", "rolling_7d"})
        for bad in [
            {k:v for k,v in p.items() if k != "rolling_7d"},
            dict(p, rolling_7d=replace(p["rolling_7d"], asset="ETH")),
            dict(p, previous_utc_day=replace(p["previous_utc_day"], asof_ms=self.end+1)),
            dict(p, prior_24h=replace(p["prior_24h"], end_ms=self.start+1))]:
            with self.assertRaises(Unqualified):
                shadow_record("id", "BUY", curr.end_ms, bad, prev, curr)

    def test_migration_flat_and_down(self):
        prior = self.profiles()["prior_24h"]
        self.assertEqual(poc_migration(self.p, replace(prior, poc=self.p.poc)), "FLAT")
        self.assertEqual(poc_migration(self.p, replace(prior, poc=Decimal(115))), "DOWN")

    def test_holdout_keeps_missing_and_unresolved_explicit(self):
        prev, curr = self.bars("125", "126", "124", "130")
        t = curr.end_ms
        tag = shadow_record("a", "BUY", t, self.profiles(), prev, curr)
        base = dict(decision_id="a", decision_ms=t, closed_ms=t+1, side="BUY", asset="BTC",
                    venue="hyperliquid", net_bps="4", outcome_verified=True)
        rows = [base, dict(base, decision_id="b", net_bps="-2"),
                dict(base, decision_id="c", outcome_verified=False)]
        report = evaluate_holdout(rows, [tag], t, t+10, t+20)
        self.assertEqual(report["status"], "DIAGNOSTIC_ONLY")
        self.assertEqual(report["groups"]["BASELINE_ALL"]["n"], 2)
        self.assertEqual(report["groups"]["COVERED_BASELINE"]["n"], 1)
        self.assertEqual(report["groups"]["ALIGNED"]["mean_net_bps"], "4")
        self.assertEqual((report["missing_profile"], report["unresolved_outcomes"]), (1, 1))
        with self.assertRaises(Unqualified):
            evaluate_holdout(rows, [dict(tag, asset="ETH")], t, t+10, t+20)


if __name__ == "__main__":
    unittest.main()
