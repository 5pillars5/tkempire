import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ["TRACKER_DATA"] = tempfile.mkdtemp()
from tracker import app, messages  # noqa: E402
from tests.test_parser import TRADER57_SETUP, GOLDEN_PIPS_SETUP  # noqa: E402

STEP = 300_000
T0 = 1_800_000_000_000 - (1_800_000_000_000 % STEP)
CH = {"id": -1001, "name": "Trader57"}


class AppTest(unittest.TestCase):
    def test_add_dedupes_and_skips_chatter(self):
        sig = {}
        self.assertIsNotNone(app.add(sig, CH, 5, T0, TRADER57_SETUP, backfill=False))
        self.assertIsNone(app.add(sig, CH, 5, T0, TRADER57_SETUP, backfill=False))
        self.assertIsNone(app.add(sig, CH, 6, T0, "60+ PIPS RUNNING ENJOY GUYS", backfill=False))
        self.assertEqual(len(sig), 1)

    def test_rescore_emits_close_once(self):
        sig = {}
        app.add(sig, CH, 5, T0, TRADER57_SETUP, backfill=False)
        candles = [{"t": T0, "o": 3680, "h": 3681, "l": 3679, "c": 3680},
                   {"t": T0 + STEP, "o": 3680, "h": 3696, "l": 3679, "c": 3690}]
        ev = app.rescore(sig, T0 + 3 * STEP, fetch=lambda a, b: candles)
        self.assertEqual([e[2] for e in ev], ["CLOSED"])
        self.assertEqual(app.rescore(sig, T0 + 4 * STEP, fetch=lambda a, b: candles), [])
        text = messages.closed("Trader57", sig["-1001:5"]["signal"], sig["-1001:5"]["result"])
        self.assertIn("stop hit", text)
        self.assertIn("-1.00R", text)

    def test_rules_upgrade_rescores_old_results_quietly(self):
        sig = {}
        app.add(sig, CH, 7, T0, TRADER57_SETUP, backfill=False)
        sig["-1001:7"]["result"] = {"status": "CLOSED", "r": -0.4, "exit": "STOP", "tp1_before_stop": True}
        candles = [{"t": T0, "o": 3670, "h": 3671, "l": 3669, "c": 3670}]
        ev = app.rescore(sig, T0 + 2 * STEP, fetch=lambda a, b: candles)
        self.assertEqual(sig["-1001:7"]["result"]["status"], "LATE")
        self.assertEqual(ev, [])  # was already final: no duplicate alert
        text = messages.history(sig)
        self.assertIn("LATE POST", text)

    def test_head_to_head_uses_same_window(self):
        from tracker import empire
        sig = {}
        app.add(sig, CH, 8, T0, TRADER57_SETUP, backfill=False)
        sig["-1001:8"]["result"] = {"status": "CLOSED", "r": -1.0, "exit": "STOP", "tp1_before_stop": False}
        import datetime
        iso = lambda ms: datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).isoformat()
        trades = [{"asset": "GOLD", "opened_at": iso(T0 - STEP), "realized_pnl": 9.0, "grade": "plus"},   # before window
                  {"asset": "GOLD", "opened_at": iso(T0 + STEP), "realized_pnl": 1.0, "grade": "plus"},
                  {"asset": "GOLD", "opened_at": iso(T0 + 2 * STEP), "realized_pnl": -0.5, "grade": "standard"}]
        h = empire.head_to_head(app.scoreboard(app.board_rows(sig)), sig, trades)
        self.assertEqual(h["rows"]["Empire rules on gold (all)"]["closed"], 2)
        self.assertEqual(h["rows"]["Empire rules on gold (B+)"]["avg_r"], 1.0)
        self.assertEqual(h["rows"]["Trader57"]["avg_r"], -1.0)
        self.assertIn("Head-to-head", messages.compare(h))

    def test_new_signal_message(self):
        sig = {}
        rec = app.add(sig, {"id": -1002, "name": "Miss Golden Pips"}, 9, T0, GOLDEN_PIPS_SETUP, backfill=False)
        text = messages.new_signal("Miss Golden Pips", rec["signal"])
        self.assertIn("GOLD SELL (limit)", text)
        self.assertIn("Risk $15/oz", text)
        self.assertIn("TP1 pays 0.67x the risk", text)


if __name__ == "__main__":
    unittest.main()
