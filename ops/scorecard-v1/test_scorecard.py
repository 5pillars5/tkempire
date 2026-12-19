import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import scorecard as sc  # noqa: E402


def rows(pnls, day=None):
    return [{'asset': 'A', 'side': 'BUY', 'pnl': p, 'hour': 1, 'ts': f'2026-07-{(day or i) % 28 + 1:02d} 00:{i:02d}',
             'day': f'2026-07-{(day or i) % 28 + 1:02d}', 'label': None, 'unit': 'PERCENT'}
            for i, p in enumerate(pnls)]


def write(data):
    f = tempfile.NamedTemporaryFile('w', suffix='.json', delete=False)
    json.dump(data, f)
    f.close()
    return f.name


class ScorecardTest(unittest.TestCase):
    def test_classify(self):
        self.assertEqual(sc.classify(-0.05, 0.25), 'SCRATCH')
        self.assertEqual(sc.classify(-2.0, 0.25), 'LOSS')
        self.assertEqual(sc.classify(3.0, 0.25), 'WIN')

    def test_scratches_count_in_economics(self):
        s = sc.stats(rows([3, 3, -2, -0.1, -2]), 0.25)
        self.assertEqual((s['wins'], s['losses'], s['scratches']), (2, 2, 1))
        self.assertEqual(s['share_win_scratch_loss_pct'], [40.0, 20.0, 40.0])
        self.assertEqual(s['scratch_pnl_total'], -0.1)
        # profit factor includes the scratch loss: 6 / 4.1
        self.assertEqual(s['profit_factor'], round(6 / 4.1, 2))
        self.assertEqual(s['total_pnl'], 1.9)
        self.assertEqual(s['expectancy_per_trade'], 0.38)
        self.assertEqual(s['payoff_ratio'], 1.5)
        self.assertEqual(s['breakeven_win_rate_ex_scratch_before_costs'], 40.0)

    def test_drawdown(self):
        s = sc.stats(rows([3, -2, -2, 1]), 0.25, boot=False)
        self.assertEqual(s['max_drawdown_cumulative_units'], 4.0)

    def test_bootstrap_is_deterministic_and_clustered(self):
        t = rows([1, -1, 2, -0.5, 1.5, -1, 0.5, 1] * 3)
        a, b = sc.day_bootstrap(t), sc.day_bootstrap(t)
        self.assertEqual(a, b)
        self.assertLessEqual(a[1], 28)
        lo, hi = a[0]
        self.assertTrue(lo < sum(x['pnl'] for x in t) / len(t) < hi)

    def test_single_day_has_no_interval(self):
        self.assertIsNone(sc.day_bootstrap(rows([1, 2, 3], day=5)))

    def test_genesis_unverified_unit_gets_no_scratch(self):
        path = write({'closed_trades': [
            {'asset': 'BTC', 'side': 'BUY', 'realized_pnl': 0.1, 'pnl_unit': 'LEDGER_UNIT_UNVERIFIED',
             'result': 'WIN', 'closed_at': '2026-12-01T13:00:00Z'},
            {'asset': 'BTC', 'side': 'SELL', 'realized_pnl': -0.1, 'pnl_unit': 'LEDGER_UNIT_UNVERIFIED',
             'result': 'LOSS', 'closed_at': '2026-12-02T13:00:00Z'}]})
        try:
            trades, _ = sc.load(path)
            self.assertEqual(trades[0]['unit'], 'LEDGER_UNIT_UNVERIFIED')
            self.assertEqual(trades[0]['hour'], 13)
            out = sc.main([path, '--json'])
            self.assertEqual(out, 0)
        finally:
            os.unlink(path)

    def test_refuses_mixed_units(self):
        path = write([{'coin': 'ETH', 'action': 'BUY', 'pnl': 1, 'result': 'WIN', 'timestamp': '2026-07-01 08:00'},
                      {'asset': 'BTC', 'side': 'BUY', 'realized_pnl': 1, 'pnl_unit': 'USD',
                       'result': 'WIN', 'closed_at': '2026-12-01T13:00:00Z'}])
        try:
            self.assertEqual(sc.main([path]), 2)
        finally:
            os.unlink(path)

    def test_cost_stress_reduces_expectancy(self):
        path = write({'trade_history': [
            {'coin': 'ETH', 'action': 'BUY', 'pnl': p, 'result': 'X', 'hour': 1, 'timestamp': f'2026-07-0{i + 1} 01:00'}
            for i, p in enumerate([1.0, 1.0, -0.5])]})
        try:
            trades, _ = sc.load(path)
            base = sc.stats(trades, 0.25, boot=False)['expectancy_per_trade']
            for t in trades:
                t['pnl'] -= 0.2
            self.assertAlmostEqual(sc.stats(trades, 0.25, boot=False)['expectancy_per_trade'], base - 0.2, places=3)
        finally:
            os.unlink(path)

    def test_wilson_bounds(self):
        lo, hi = sc.wilson(107, 185)
        self.assertTrue(0.50 < lo < 0.51 and 0.64 < hi < 0.65)

    def canonical(self, entry, exit_, pnl, side='BUY', tp_hit=None, day='2026-12-01'):
        row = {'coin': 'SOL', 'direction': side, 'entry_price': entry, 'exit_price': exit_,
               'pnl': pnl, 'result': 'WIN' if pnl > 0 else 'LOSS',
               'closed_at': day + 'T12:00:00+00:00'}
        if tp_hit is not None:
            row['tp_hit'] = tp_hit
        return row

    def test_canonical_rows_are_labelled(self):
        self.assertEqual(sc.verification(self.canonical(100, 102, 2.0)), 'PRICE_VERIFIED')
        self.assertEqual(sc.verification(self.canonical(100, 98, 2.0, side='SELL')), 'PRICE_VERIFIED')
        self.assertEqual(sc.verification(self.canonical(100, 101, 1.5, tp_hit=True)), 'TP1_CLAIMED')
        self.assertEqual(sc.verification(self.canonical(100, 99, 1.3)), 'UNVERIFIED')
        self.assertEqual(sc.verification(self.canonical(100, 99, 1.3, tp_hit=False)), 'UNVERIFIED')
        self.assertEqual(sc.verification(self.canonical(0, 99, 1.3)), 'UNVERIFIED')
        # The live ledger stores tp_hit as the TP level reached.
        self.assertEqual(sc.verification(self.canonical(100, 101, 1.5, tp_hit=1)), 'TP1_CLAIMED')
        self.assertEqual(sc.verification(self.canonical(100, 101, 1.5, tp_hit=2)), 'TP1_CLAIMED')
        self.assertEqual(sc.verification(self.canonical(100, 99, 1.3, tp_hit=0)), 'UNVERIFIED')

    def test_verified_only_scores_price_verified_rows(self):
        rows = [self.canonical(100, 102, 2.0, day='2026-12-01'),
                self.canonical(100, 99, -1.0, day='2026-12-02'),
                self.canonical(100, 101, 1.5, tp_hit=True, day='2026-12-03'),
                self.canonical(100, 99, 3.0, day='2026-12-04')]
        path = write({'trades': rows})
        import io, contextlib
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(sc.main([path, '--json', '--verified-only']), 0)
        report = json.loads(out.getvalue())
        self.assertEqual(report['verification'],
                         {'PRICE_VERIFIED': 2, 'TP1_CLAIMED': 1, 'UNVERIFIED': 1})
        self.assertEqual(report['overall']['trades'], 2)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            sc.main([path, '--json'])
        self.assertEqual(json.loads(out.getvalue())['overall']['trades'], 4)

    def test_verified_only_refuses_other_shapes(self):
        path = write({'trade_history': [{'coin': 'SOL', 'action': 'BUY', 'pnl': 1.0,
                                         'result': 'WIN', 'timestamp': '2026-12-01T00:00:00Z'}]})
        import io, contextlib
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(sc.main([path, '--verified-only']), 2)

if __name__ == '__main__':
    unittest.main()
