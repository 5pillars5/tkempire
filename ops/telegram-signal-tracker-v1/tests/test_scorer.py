import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from tracker.scorer import score, scoreboard, HOUR  # noqa: E402

STEP = 300_000  # 5m
T0 = 1_800_000_000_000 - (1_800_000_000_000 % STEP)


def bars(*hl, o=None):
    """bars((high, low), ...) -> candles starting at T0, close = mid."""
    out = []
    for i, (h, l) in enumerate(hl):
        out.append({"t": T0 + i * STEP, "o": o if (o and i == 0) else (h + l) / 2, "h": h, "l": l, "c": (h + l) / 2})
    return out


SELL_NOW = {"side": "SELL", "order": "MARKET", "entries": [3680, 3683], "tps": [3676, 3670, 3663], "sl": 3695}
SELL_LIMIT = {"side": "SELL", "order": "LIMIT", "entries": [3700, 3705], "tps": [3690, 3685, 3680, 3670], "sl": 3715}


class ScorerTest(unittest.TestCase):
    def test_market_sell_all_targets(self):
        c = bars((3681, 3679), (3680, 3675), (3676, 3668), (3670, 3660), o=3680)
        r = score(SELL_NOW, T0, c, STEP, T0 + 10 * STEP)
        self.assertEqual((r["status"], r["exit"], r["targets_hit"]), ("CLOSED", "ALL_TARGETS", 3))
        # (4 + 10 + 17) / 3 / 15
        self.assertAlmostEqual(r["r"], round((4 + 10 + 17) / 3 / 15, 3))

    def test_market_sell_stopped(self):
        c = bars((3682, 3679), (3696, 3681), o=3680)
        r = score(SELL_NOW, T0, c, STEP, T0 + 10 * STEP)
        self.assertEqual((r["exit"], r["r"], r["tp1_before_stop"]), ("STOP", -1.0, False))

    def test_tp1_then_stop(self):
        c = bars((3681, 3675), (3696, 3677), o=3680)
        r = score(SELL_NOW, T0, c, STEP, T0 + 10 * STEP)
        # 1/3 at +4, 2/3 at -15 -> (4/3 - 10) / 15
        self.assertEqual(r["exit"], "STOP")
        self.assertAlmostEqual(r["r"], round((4 / 3 - 10) / 15, 3))
        self.assertTrue(r["tp1_before_stop"])

    def test_same_candle_stop_and_target_counts_stop(self):
        c = bars((3681, 3679), (3700, 3660), o=3680)
        r = score(SELL_NOW, T0, c, STEP, T0 + 10 * STEP)
        self.assertEqual((r["exit"], r["r"]), ("STOP", -1.0))

    def test_limit_not_filled(self):
        c = [{"t": T0 + i * STEP, "o": 3650, "h": 3660, "l": 3640, "c": 3650} for i in range(int(25 * HOUR / STEP))]
        r = score(SELL_LIMIT, T0, c, STEP, T0 + 26 * HOUR)
        self.assertEqual(r["status"], "NOT_FILLED")

    def test_limit_fill_then_targets(self):
        c = bars((3695, 3690), (3701, 3696), (3699, 3684), (3686, 3669))
        r = score(SELL_LIMIT, T0, c, STEP, T0 + 10 * STEP)
        self.assertEqual((r["entry"], r["exit"], r["targets_hit"]), (3700, "ALL_TARGETS", 4))
        self.assertAlmostEqual(r["r"], round((10 + 15 + 20 + 30) / 4 / 15, 3))

    def test_limit_fill_candle_ignores_targets(self):
        # Fill candle spans entry and TP1; TP1 is not credited on that candle.
        c = bars((3701, 3689), (3700, 3695))
        r = score(SELL_LIMIT, T0, c, STEP, T0 + 3 * STEP)
        self.assertEqual((r["status"], r["targets_hit"]), ("OPEN", 0))

    def test_time_exit(self):
        n = int(73 * HOUR / STEP)
        c = [{"t": T0 + i * STEP, "o": 3680, "h": 3681, "l": 3678, "c": 3679} for i in range(n)]
        r = score(SELL_NOW, T0, c, STEP, T0 + n * STEP)
        self.assertEqual(r["exit"], "TIME")
        self.assertAlmostEqual(r["r"], round(1 / 15, 3))

    def test_late_market_post_not_scored(self):
        buy = {"side": "BUY", "order": "MARKET", "entries": [3775], "tps": [3778, 3781, 3790], "sl": 3765}
        c = bars((3782, 3780), (3783, 3760), o=3781.3)
        r = score(buy, T0, c, STEP, T0 + 5 * STEP)
        self.assertEqual(r["status"], "LATE")
        b = scoreboard([{"channel": "T", "result": r}])["T"]
        self.assertEqual((b["late"], b["closed"]), (1, 0))

    def test_missing_data(self):
        c = bars((3681, 3679))
        self.assertEqual(score(SELL_NOW, T0 + 5 * STEP, c, STEP, T0 + 9 * STEP)["status"], "NO_DATA")

    def test_scoreboard_needs_twenty(self):
        rows = [{"channel": "A", "result": {"status": "CLOSED", "r": 0.5, "exit": "ALL_TARGETS", "tp1_before_stop": True}}] * 5
        rows += [{"channel": "A", "result": {"status": "CLOSED", "r": -1.0, "exit": "STOP", "tp1_before_stop": False}}] * 5
        b = scoreboard(rows)["A"]
        self.assertEqual((b["closed"], b["wins"], b["stops_before_tp1"]), (10, 5, 5))
        self.assertEqual(b["verdict"], "NOT ENOUGH TRADES YET")
        b = scoreboard(rows * 2)["A"]
        self.assertEqual(b["verdict"], "LOSING MONEY")


if __name__ == "__main__":
    unittest.main()
