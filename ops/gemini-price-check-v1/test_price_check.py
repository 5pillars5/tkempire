"""Offline tests: Gemini is never called; candles are stubbed."""
import io
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import price_check as pc  # noqa: E402

H = pc.HOUR_MS
T0 = 1796000000000 // H * H   # an hour boundary in Dec 2026


def iso(ms):
    from datetime import datetime, timezone
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat()


def candles(*rows):
    """rows: (hour_offset, high, low) -> {hour_ms: (o, h, l, c)}"""
    return {T0 + k * H: ((hi + lo) / 2, hi, lo, (hi + lo) / 2) for k, hi, lo in rows}


def trade(entry, exit_, pnl, side="BUY", open_h=0, close_h=2, result=None, tp_hit=None, coin="SOL"):
    t = {"coin": coin, "direction": side, "entry_price": entry, "exit_price": exit_,
         "pnl": pnl, "result": result or ("WIN" if pnl > 0 else "LOSS"),
         "opened_at": iso(T0 + open_h * H + 60000), "closed_at": iso(T0 + close_h * H + 60000)}
    if tp_hit is not None:
        t["tp_hit"] = tp_hit
    return t


class PriceCheckTests(unittest.TestCase):
    def test_confirmed_when_prices_inside_hourly_range(self):
        c = candles((0, 101, 99), (1, 103, 100), (2, 103, 101))
        r = pc.check_trade(trade(100, 102, 2.0), c, 0.5)
        self.assertEqual(r["label"], "CONFIRMED")
        self.assertNotIn("tp1", r)   # pnl recomputes from prices: no TP1 test

    def test_mismatch_when_exit_never_traded(self):
        c = candles((0, 101, 99), (1, 101, 99), (2, 101, 99))
        r = pc.check_trade(trade(100, 110, 10.0), c, 0.5)
        self.assertEqual(r["label"], "PRICE_MISMATCH")
        self.assertFalse(r["exit_ok"])

    def test_tolerance_absorbs_small_venue_basis(self):
        c = candles((0, 100, 99), (2, 100, 99))
        self.assertEqual(pc.check_trade(trade(100.3, 99.5, -0.8), c, 0.5)["label"], "CONFIRMED")
        self.assertEqual(pc.check_trade(trade(100.3, 99.5, -0.8), c, 0.0)["label"], "PRICE_MISMATCH")

    def test_tp1_blend_reached(self):
        # BUY 100 -> exit 100 (raw 0%), pnl 1.5% => implied TP1 +3% = 103.
        c = candles((0, 101, 99), (1, 103.2, 100), (2, 101, 99.5))
        r = pc.check_trade(trade(100, 100, 1.5), c, 0.0)
        self.assertEqual(r["implied_tp1_pct"], 3.0)
        self.assertEqual(r["tp1"], "TP1_REACHED")

    def test_tp1_blend_not_reached(self):
        c = candles((0, 101, 99), (1, 101.5, 100), (2, 101, 99.5))
        self.assertEqual(pc.check_trade(trade(100, 100, 1.5), c, 0.0)["tp1"], "TP1_NOT_REACHED")

    def test_tp1_for_sell_uses_lows(self):
        # SELL 100 -> exit 100, pnl 1% => TP1 at 98.
        c = candles((0, 101, 99), (1, 100, 97.9), (2, 101, 99.5))
        self.assertEqual(pc.check_trade(trade(100, 100, 1.0, side="SELL"), c, 0.0)["tp1"], "TP1_REACHED")

    def test_tp1_checked_for_integer_tp_hit_loss(self):
        c = candles((0, 101, 99), (1, 101, 98), (2, 101, 98))
        r = pc.check_trade(trade(100, 98, -0.5, result="LOSS", tp_hit=1), c, 0.0)
        self.assertIn("tp1", r)

    def test_flat_hour_is_thin_market_not_mismatch(self):
        c = candles((0, 737.77, 737.77), (2, 740, 735))
        self.assertEqual(pc.check_trade(trade(733.82, 738, 0.57), c, 0.5)["label"], "THIN_MARKET")

    def test_not_covered(self):
        self.assertEqual(pc.check_trade(trade(100, 101, 1.0), None, 0.5)["label"], "NOT_COVERED")
        c = candles((0, 101, 99))   # close hour missing
        self.assertEqual(pc.check_trade(trade(100, 101, 1.0), c, 0.5)["label"], "NOT_COVERED")
        self.assertEqual(pc.check_trade(dict(trade(100, 101, 1.0), opened_at="bad"), c, 0.5)["label"],
                         "NOT_COVERED")

    def test_run_skips_unlisted_coins_and_survives_fetch_errors(self):
        c = candles((0, 101, 99), (2, 103, 101))
        calls = []

        def fetch(symbol):
            calls.append(symbol)
            if symbol == "ethusd":
                raise OSError("down")
            return c
        rows = pc.run([trade(100, 102, 2.0), trade(100, 102, 2.0, coin="APT"),
                       trade(100, 102, 2.0, coin="ETH"), trade(100, 102, 2.0)], 0.5, fetch=fetch)
        self.assertEqual(calls, ["solusd", "ethusd"])   # cached, APT never fetched
        self.assertEqual([r["label"] for r in rows],
                         ["CONFIRMED", "NOT_COVERED", "NOT_COVERED", "CONFIRMED"])
        s = pc.summarize(rows)
        self.assertEqual(s["labels"], {"CONFIRMED": 2, "NOT_COVERED": 2})

    def test_fetch_parses_and_validates_candles(self):
        body = json.dumps([[T0 + 5, "100", "101", "99", "100.5", "7"],
                           [T0 + H, 100, 99, 101, 100, 1],        # high < low: dropped
                           [T0 + 2 * H, 100, "nan", 99, 100, 1],  # non-finite: dropped
                           "junk"]).encode()

        class Resp(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False
        seen = {}

        def opener(req, timeout):
            seen["url"], seen["ua"] = req.full_url, req.get_header("User-agent")
            return Resp(body)
        out = pc.fetch_candles("solusd", opener=opener)
        self.assertEqual(out, {T0: (100.0, 101.0, 99.0, 100.5)})
        self.assertEqual(seen["url"], "https://api.gemini.com/v2/candles/solusd/1hr")
        with self.assertRaises(ValueError):
            pc.fetch_candles("sol/../x", opener=opener)

    def test_load_accepts_ledger_and_list(self):
        for data in ({"trades": [trade(1, 1, 0)]}, [trade(1, 1, 0)]):
            f = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
            json.dump(data, f)
            f.close()
            self.assertEqual(len(pc.load(f.name)), 1)
            os.unlink(f.name)


if __name__ == "__main__":
    unittest.main()
