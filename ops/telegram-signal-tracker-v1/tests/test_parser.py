import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from tracker.parser import parse  # noqa: E402

GOLDEN_PIPS_SETUP = """🥇 XAUUSD GOLD Sell SETUP 🟢📈

📍 Entry Price: 3700
📍 Second Limit: 3705

🎯 Take Profit 1: 3690
🎯 Take Profit 2: 3685
🎯 Take Profit 3: 3680
🎯 Take Profit 4: 3670

🛑 Stop Loss: 3715

📊 Timeframe: 15M
💡 Manage your risk carefully.
⚠️ For Educational Purposes Only."""

TRADER57_SETUP = """Gold SELL NOW 3680/3683

TP 3676
TP 3670
TP 3663

SL 3695

USE PROPER MONEY MANAGEMENT."""

NOT_SIGNALS = [
    "XAUUSD GOLD Sell\n   Limit Active\nTake Profit 1 : (150) Pips Complete",
    "XAUUSD GOLD Sell\n   Limit Active\nTake Profit 3 : (250) Pips Complete",
    "XAUUSD Trade Update – Sell Gold\n\n• TP1: 🛫🛫🛫\n\n• TP2: 🛫🛫🛫\n\n•  350+ pips 👍",
    "XAUUSD SELL\n\n60+ PIPS RUNNING ENJOY GUYS",
    "Will wait again for same 3705 if if market breaks this time we will trigger and wait for 3650 last target",
    "🌅 Good Morning, Traders! 📈 A new day means new opportunities.",
    "Market has low volume use money managment not to take unneccessary risk in month december",
    "",
]


class ParserTest(unittest.TestCase):
    def test_golden_pips_setup(self):
        s = parse(GOLDEN_PIPS_SETUP)
        self.assertIsNotNone(s)
        self.assertEqual((s.side, s.order), ("SELL", "LIMIT"))
        self.assertEqual(s.entries, [3700, 3705])
        self.assertEqual(s.tps, [3690, 3685, 3680, 3670])
        self.assertEqual(s.sl, 3715)

    def test_trader57_setup(self):
        s = parse(TRADER57_SETUP)
        self.assertIsNotNone(s)
        self.assertEqual((s.side, s.order), ("SELL", "MARKET"))
        self.assertEqual(s.entries, [3680, 3683])
        self.assertEqual(s.tps, [3676, 3670, 3663])
        self.assertEqual(s.sl, 3695)

    def test_trader57_one_line(self):
        s = parse("Gold SELL NOW 3680/3683  TP 3676 TP 3670 TP 3663 SL 3695")
        self.assertEqual((s.entries, s.tps, s.sl), ([3680, 3683], [3676, 3670, 3663], 3695))

    def test_buy_signal(self):
        s = parse("GOLD BUY NOW 3650/3647 TP 3655 TP 3660 SL 3640")
        self.assertEqual((s.side, s.tps, s.sl), ("BUY", [3655, 3660], 3640))

    def test_updates_and_chatter_are_ignored(self):
        for text in NOT_SIGNALS:
            self.assertIsNone(parse(text), text)

    def test_inconsistent_levels_rejected(self):
        # Stop on the wrong side of entry for a sell.
        self.assertIsNone(parse("Gold SELL NOW 3680 TP 3670 SL 3660"))
        # Two stops: ambiguous.
        self.assertIsNone(parse("Gold SELL NOW 3680 TP 3670 SL 3690 SL 3695"))
        # Not gold.
        self.assertIsNone(parse("BTC SELL NOW 98000 TP 97000 SL 99000"))
        # Both sides mentioned.
        self.assertIsNone(parse("Gold BUY or SELL NOW 3680 TP 3670 SL 3690"))


if __name__ == "__main__":
    unittest.main()
