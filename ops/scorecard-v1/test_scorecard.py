import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import scorecard as sc  # noqa: E402


class ScorecardTest(unittest.TestCase):
    def test_scratch_is_not_a_loss(self):
        self.assertEqual(sc.classify(-0.05, 0.25), 'SCRATCH')
        self.assertEqual(sc.classify(-2.0, 0.25), 'LOSS')
        self.assertEqual(sc.classify(3.0, 0.25), 'WIN')

    def test_stats_math(self):
        rows = [{'asset': 'A', 'side': 'BUY', 'pnl': p, 'hour': 1, 'ts': str(i), 'label': 'WIN' if p > 0 else 'LOSS'}
                for i, p in enumerate([3, 3, -2, -0.1, -2])]
        s = sc.stats(rows, 0.25)
        self.assertEqual((s['wins'], s['losses'], s['scratches']), (2, 2, 1))
        self.assertEqual(s['win_rate_ex_scratch'], 50.0)
        self.assertEqual(s['payoff_ratio'], 1.5)
        self.assertEqual(s['breakeven_win_rate'], 40.0)
        self.assertEqual(s['profit_factor'], 1.5)
        self.assertEqual(s['max_drawdown'], 4.1)

    def test_loads_both_shapes(self):
        genesis = {'closed_trades': [{'asset': 'BTC', 'side': 'BUY', 'realized_pnl': 1.0,
                                      'result': 'WIN', 'closed_at': '2026-12-01T13:00:00Z'}]}
        eai = {'trade_history': [{'coin': 'ETH', 'action': 'SELL', 'pnl': -1.0,
                                  'result': 'LOSS', 'hour': 8, 'timestamp': '2026-07-01 08:00'}]}
        for data, asset, hour in ((genesis, 'BTC', 13), (eai, 'ETH', 8)):
            with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False) as f:
                json.dump(data, f)
            t = sc.load(f.name)[0]
            os.unlink(f.name)
            self.assertEqual((t['asset'], t['hour']), (asset, hour))

    def test_wilson_bounds(self):
        lo, hi = sc.wilson(107, 185)
        self.assertTrue(0.50 < lo < 0.51 and 0.64 < hi < 0.65)


if __name__ == '__main__':
    unittest.main()
