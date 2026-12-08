#!/usr/bin/env python3
"""Empire signal scorecard v1 — read-only, offline.

Computes an honest performance scorecard from a list of closed trades.
It never touches the engine, VPS, exchanges or credentials.

Accepted inputs (auto-detected):
  * EAI state file   -> {"trade_history": [{coin, action, pnl, result, hour, timestamp, ...}]}
  * Genesis history  -> {"closed_trades": [{asset, side, realized_pnl, result, closed_at, ...}]}
  * A plain JSON list of either row shape

Key idea: a trade that closes within +/- SCRATCH of zero (fees, breakeven
stops after TP1) is a SCRATCH, not a loss. Counting scratches as losses
understates the edge and, worse, teaches the learning loop the wrong lesson.

Usage:
  python3 scorecard.py data/eai_state.json
  python3 scorecard.py history.json --scratch 0.25 --json
"""
import argparse
import json
import math
import sys
from collections import defaultdict

DEFAULT_SCRATCH = 0.25  # in pnl units (percent for EAI)


def normalize(row):
    """Map either row shape to {asset, side, pnl, hour, ts, label}."""
    if 'realized_pnl' in row:  # Genesis verified paper history
        ts = row.get('closed_at') or row.get('observed_at') or ''
        hour = int(ts[11:13]) if len(ts) >= 13 and ts[11:13].isdigit() else None
        return {'asset': row.get('asset'), 'side': row.get('side'),
                'pnl': float(row['realized_pnl']), 'hour': hour, 'ts': ts,
                'label': row.get('result')}
    return {'asset': row.get('coin'), 'side': row.get('action'),
            'pnl': float(row['pnl']), 'hour': row.get('hour'),
            'ts': row.get('timestamp', ''), 'label': row.get('result')}


def load(path):
    with open(path) as f:
        data = json.load(f)
    if isinstance(data, dict):
        rows = data.get('trade_history') or data.get('closed_trades') or []
    else:
        rows = data
    return [normalize(r) for r in rows]


def wilson(wins, n, z=1.96):
    """95% confidence interval for a win rate."""
    if n == 0:
        return (0.0, 0.0)
    p = wins / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return (max(0.0, centre - half), min(1.0, centre + half))


def classify(pnl, scratch):
    if pnl > scratch:
        return 'WIN'
    if pnl < -scratch:
        return 'LOSS'
    return 'SCRATCH'


def stats(trades, scratch):
    n = len(trades)
    out = {'trades': n}
    if n == 0:
        return out
    cls = [classify(t['pnl'], scratch) for t in trades]
    wins = [t['pnl'] for t, c in zip(trades, cls) if c == 'WIN']
    losses = [t['pnl'] for t, c in zip(trades, cls) if c == 'LOSS']
    scratches = cls.count('SCRATCH')
    labeled_wins = sum(1 for t in trades if t['label'] == 'WIN')
    decided = len(wins) + len(losses)
    avg_w = sum(wins) / len(wins) if wins else 0.0
    avg_l = sum(losses) / len(losses) if losses else 0.0
    gross_w, gross_l = sum(wins), -sum(losses)
    total = sum(t['pnl'] for t in trades)

    # running equity (simple sum of per-trade pnl, in pnl units)
    eq = peak = dd = 0.0
    for t in trades:
        eq += t['pnl']
        peak = max(peak, eq)
        dd = max(dd, peak - eq)

    payoff = (avg_w / -avg_l) if avg_l else None
    lo, hi = wilson(len(wins), decided)
    out.update({
        'labeled_win_rate': round(100 * labeled_wins / n, 1),
        'wins': len(wins), 'losses': len(losses), 'scratches': scratches,
        'win_rate_ex_scratch': round(100 * len(wins) / decided, 1) if decided else None,
        'win_rate_95ci': [round(100 * lo, 1), round(100 * hi, 1)],
        'avg_win': round(avg_w, 3), 'avg_loss': round(avg_l, 3),
        'payoff_ratio': round(payoff, 2) if payoff else None,
        'breakeven_win_rate': round(100 / (1 + payoff), 1) if payoff else None,
        'expectancy_per_trade': round(total / n, 3),
        'profit_factor': round(gross_w / gross_l, 2) if gross_l else None,
        'total_pnl': round(total, 2),
        'max_drawdown': round(dd, 2),
    })
    return out


def breakdown(trades, key, scratch, min_n=3):
    groups = defaultdict(list)
    for t in trades:
        groups[t[key]].append(t)
    rows = []
    for k, g in groups.items():
        if k is None or len(g) < min_n:
            continue
        s = stats(g, scratch)
        rows.append({key: k, 'n': s['trades'], 'win_ex_scratch': s['win_rate_ex_scratch'],
                     'expectancy': s['expectancy_per_trade'], 'total': s['total_pnl']})
    return sorted(rows, key=lambda r: r['total'])


def verdict(s):
    notes = []
    n = s['trades']
    if n < 100:
        notes.append(f'Only {n} closed trades: far too few to trust any win rate (need 100+, ideally 300+).')
    if s.get('payoff_ratio') and s.get('win_rate_ex_scratch') is not None:
        edge = s['win_rate_ex_scratch'] - s['breakeven_win_rate']
        notes.append(f"Win rate {s['win_rate_ex_scratch']}% vs {s['breakeven_win_rate']}% needed to break even "
                     f"at this payoff ratio: edge {edge:+.1f} pts.")
    lo, hi = s['win_rate_95ci']
    if s.get('breakeven_win_rate') and lo <= s['breakeven_win_rate'] <= hi:
        notes.append('The break-even rate is inside the 95% interval: the edge is not yet statistically proven.')
    if s['scratches'] and s['labeled_win_rate'] < (s['win_rate_ex_scratch'] or 0):
        notes.append(f"{s['scratches']} scratch trades are recorded as LOSS; the learning loop is being "
                     "punished for breakeven exits.")
    return notes


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('path')
    ap.add_argument('--scratch', type=float, default=DEFAULT_SCRATCH)
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args(argv)
    trades = load(a.path)
    trades.sort(key=lambda t: t['ts'] or '')
    report = {'overall': stats(trades, a.scratch),
              'by_asset': breakdown(trades, 'asset', a.scratch),
              'by_side': breakdown(trades, 'side', a.scratch),
              'by_hour_utc': breakdown(trades, 'hour', a.scratch)}
    if trades:
        report['verdict'] = verdict(report['overall'])
        report['period'] = [trades[0]['ts'], trades[-1]['ts']]
    if a.json:
        print(json.dumps(report, indent=2))
        return 0
    o = report['overall']
    print(f"EMPIRE SCORECARD  ({a.path})  period {report.get('period')}")
    for k, v in o.items():
        print(f'  {k:24} {v}')
    for sect in ('by_side', 'by_asset', 'by_hour_utc'):
        print(f'\n  {sect} (worst first, n>=3)')
        for r in report[sect]:
            print('   ', r)
    print('\nVERDICT')
    for v in report.get('verdict', []):
        print('  -', v)
    return 0


if __name__ == '__main__':
    sys.exit(main())
