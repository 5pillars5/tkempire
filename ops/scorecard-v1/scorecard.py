#!/usr/bin/env python3
"""Empire signal scorecard v1.1 — read-only, offline.

Computes a scorecard from a list of closed trades. It never touches the engine,
VPS, exchanges or credentials.

Accepted inputs (auto-detected):
  * EAI state file   -> {"trade_history": [{coin, action, pnl, result, hour, timestamp, ...}]}
  * Genesis history  -> {"closed_trades": [{asset, side, realized_pnl, pnl_unit, result, closed_at, ...}]}
  * Genesis canonical closed-trade ledger (VPS data/genesis/canonical_closed_trades.json)
                     -> {"trades": [{coin, direction, entry_price, exit_price, pnl, result, closed_at, tp_hit?}]}
  * A plain JSON list of any of these row shapes

Checked trades (canonical ledger only). Every row is labelled:
  * PRICE_VERIFIED  pnl recomputes from the row's own entry/exit prices (within 0.02 pct points)
  * TP1_CLAIMED     row says TP1 was hit; pnl is the half-at-TP1 blend, but the TP1
                    price is not recorded, so the number cannot be re-derived
  * UNVERIFIED      anything else (no tp_hit field and pnl does not match the prices)
--verified-only scores PRICE_VERIFIED rows only. That subset excludes every TP1 win,
so read it as a floor next to the full-ledger figures, not as the true win rate.

Principles (v1.1, after independent review):
  * Every trade's PnL counts toward economics. Scratches (|pnl| <= threshold) are
    separated only in the win/loss *counts*; their small gains and losses stay in
    total PnL, expectancy and profit factor.
  * Units are explicit. EAI pnl is percent per trade. Genesis realized_pnl is in
    whatever pnl_unit says; if that unit is unverified, no scratch threshold is
    assumed unless you pass --scratch yourself.
  * The headline test is net expectancy with a confidence interval that resamples
    whole days (crypto trades on the same day are correlated), not the win rate.
  * --cost subtracts a per-trade cost (same units) to stress-test fees and slippage.

Usage:
  python3 scorecard.py data/eai_state.json
  python3 scorecard.py genesis_history.json --scratch 0.25 --cost 0.1 --json
"""
import argparse
import json
import math
import random
import sys
from collections import defaultdict

EAI_SCRATCH = 0.25   # percent; only applied when the unit is known to be percent
BOOT_SAMPLES = 4000
BOOT_SEED = 7


VERIFY_TOLERANCE = 0.02   # percent points


def verification(row):
    """Label a canonical ledger row PRICE_VERIFIED, TP1_CLAIMED or UNVERIFIED."""
    e, x, p = row.get('entry_price'), row.get('exit_price'), row.get('pnl')
    side = str(row.get('direction') or '').upper()
    nums = all(type(v) in (int, float) and math.isfinite(v) for v in (e, x, p))
    if nums and e > 0 and side in ('BUY', 'SELL'):
        raw = (x - e) / e * 100 * (1 if side == 'BUY' else -1)
        if abs(raw - p) <= VERIFY_TOLERANCE:
            return 'PRICE_VERIFIED'
    tp = row.get('tp_hit')   # the ledger stores the TP level reached: 0, 1 or 2 (or a bool)
    if tp is True or (type(tp) is int and tp >= 1):
        return 'TP1_CLAIMED'
    return 'UNVERIFIED'


def normalize(row):
    """Map any accepted row shape to {asset, side, pnl, hour, ts, day, label, unit}."""
    if 'direction' in row and 'entry_price' in row and 'closed_at' in row:  # canonical ledger
        ts = row.get('closed_at') or ''
        hour = int(ts[11:13]) if len(ts) >= 13 and ts[11:13].isdigit() else None
        return {'asset': row.get('coin'), 'side': row.get('direction'),
                'pnl': float(row['pnl']), 'hour': hour, 'ts': ts, 'day': ts[:10],
                'label': row.get('result'), 'unit': 'PERCENT',
                'verification': verification(row)}
    if 'realized_pnl' in row:  # Genesis verified paper history
        ts = row.get('closed_at') or row.get('observed_at') or ''
        hour = int(ts[11:13]) if len(ts) >= 13 and ts[11:13].isdigit() else None
        return {'asset': row.get('asset'), 'side': row.get('side'),
                'pnl': float(row['realized_pnl']), 'hour': hour, 'ts': ts, 'day': ts[:10],
                'label': row.get('result'), 'unit': row.get('pnl_unit') or 'UNKNOWN'}
    ts = row.get('timestamp', '') or ''
    return {'asset': row.get('coin'), 'side': row.get('action'),
            'pnl': float(row['pnl']), 'hour': row.get('hour'), 'ts': ts, 'day': ts[:10],
            'label': row.get('result'), 'unit': 'PERCENT'}


def load(path):
    with open(path) as f:
        data = json.load(f)
    meta = {}
    if isinstance(data, dict):
        rows = data.get('trade_history') or data.get('closed_trades') or data.get('trades') or []
        for k in ('wins', 'losses', 'signals', 'total_pnl'):
            if k in data:
                meta[k] = data[k]
    else:
        rows = data
    return [normalize(r) for r in rows], meta


def wilson(wins, n, z=1.96):
    """95% interval for a proportion (used for the win rate only)."""
    if n == 0:
        return (0.0, 0.0)
    p = wins / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return (max(0.0, centre - half), min(1.0, centre + half))


def day_bootstrap(trades, samples=BOOT_SAMPLES, seed=BOOT_SEED):
    """95% interval for mean PnL per trade, resampling whole days (cluster bootstrap)."""
    by_day = defaultdict(list)
    for t in trades:
        by_day[t['day'] or t['ts'] or id(t)].append(t['pnl'])
    days = list(by_day.values())
    if len(days) < 2:
        return None
    rng = random.Random(seed)
    means = []
    for _ in range(samples):
        pick = [days[rng.randrange(len(days))] for _ in days]
        n = sum(len(d) for d in pick)
        means.append(sum(sum(d) for d in pick) / n)
    means.sort()
    return (means[int(0.025 * samples)], means[int(0.975 * samples) - 1]), len(days)


def classify(pnl, scratch):
    if pnl > scratch:
        return 'WIN'
    if pnl < -scratch:
        return 'LOSS'
    return 'SCRATCH'


def stats(trades, scratch, boot=True):
    n = len(trades)
    out = {'trades': n}
    if n == 0:
        return out
    cls = [classify(t['pnl'], scratch) for t in trades]
    wins = [t['pnl'] for t, c in zip(trades, cls) if c == 'WIN']
    losses = [t['pnl'] for t, c in zip(trades, cls) if c == 'LOSS']
    scr = [t['pnl'] for t, c in zip(trades, cls) if c == 'SCRATCH']
    decided = len(wins) + len(losses)
    avg_w = sum(wins) / len(wins) if wins else 0.0
    avg_l = sum(losses) / len(losses) if losses else 0.0
    pnls = [t['pnl'] for t in trades]
    gross_pos = sum(p for p in pnls if p > 0)       # every trade, scratches included
    gross_neg = -sum(p for p in pnls if p < 0)
    total = sum(pnls)

    eq = peak = dd = 0.0
    for p in pnls:
        eq += p
        peak = max(peak, eq)
        dd = max(dd, peak - eq)

    payoff = (avg_w / -avg_l) if avg_l else None
    lo, hi = wilson(len(wins), decided)
    out.update({
        'share_win_scratch_loss_pct': [round(100 * len(wins) / n, 1), round(100 * len(scr) / n, 1),
                                       round(100 * len(losses) / n, 1)],
        'wins': len(wins), 'losses': len(losses), 'scratches': len(scr),
        'scratch_pnl_total': round(sum(scr), 3),
        'win_rate_ex_scratch': round(100 * len(wins) / decided, 1) if decided else None,
        'win_rate_ex_scratch_95ci': [round(100 * lo, 1), round(100 * hi, 1)],
        'avg_win': round(avg_w, 3), 'avg_loss': round(avg_l, 3),
        'payoff_ratio': round(payoff, 2) if payoff else None,
        'breakeven_win_rate_ex_scratch_before_costs': round(100 / (1 + payoff), 1) if payoff else None,
        'expectancy_per_trade': round(total / n, 3),
        'profit_factor': round(gross_pos / gross_neg, 2) if gross_neg else None,
        'total_pnl': round(total, 2),
        'max_drawdown_cumulative_units': round(dd, 2),
    })
    if boot:
        b = day_bootstrap(trades)
        if b:
            (elo, ehi), ndays = b
            out['expectancy_95ci_day_bootstrap'] = [round(elo, 3), round(ehi, 3)]
            out['independent_days'] = ndays
    return out


def breakdown(trades, key, scratch, min_n=3):
    groups = defaultdict(list)
    for t in trades:
        groups[t[key]].append(t)
    rows = []
    for k, g in groups.items():
        if k is None or len(g) < min_n:
            continue
        s = stats(g, scratch, boot=False)
        rows.append({key: k, 'n': s['trades'], 'win_ex_scratch': s['win_rate_ex_scratch'],
                     'expectancy': s['expectancy_per_trade'], 'total': s['total_pnl']})
    return sorted(rows, key=lambda r: r['total'])


def verdict(s, meta, unit, scratch_note):
    notes = []
    n = s['trades']
    if unit != 'PERCENT':
        notes.append(f'PnL unit is {unit}: totals, thresholds and drawdown are in that unit, not verified dollars or percent.')
    if scratch_note:
        notes.append(scratch_note)
    if n < 300:
        notes.append(f'Only {n} closed trades; 300 is a minimum evidence target, not a pass.')
    ci = s.get('expectancy_95ci_day_bootstrap')
    if ci:
        if ci[0] > 0:
            notes.append(f'Expectancy 95% CI {ci} is above zero across {s["independent_days"]} trading days.')
        else:
            notes.append(f'Expectancy 95% CI {ci} includes zero or below: profitability is NOT established '
                         f'({s["independent_days"]} independent days).')
    if s['scratches']:
        notes.append(f"{s['scratches']} scratches total {s['scratch_pnl_total']}: excluded from win/loss counts, "
                     'included in all PnL figures.')
    if meta.get('wins') is not None and meta.get('losses') is not None:
        if meta['wins'] + meta['losses'] != n:
            notes.append(f"Aggregate counters ({meta['wins']}W/{meta['losses']}L) cover a different population "
                         f'than the {n} history rows; reconcile before rebuilding memory.')
    return notes


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('path')
    ap.add_argument('--scratch', type=float, default=None,
                    help='scratch threshold in the PnL unit (default 0.25 for percent, 0 otherwise)')
    ap.add_argument('--cost', type=float, default=0.0, help='per-trade cost to subtract, same unit')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--verified-only', action='store_true',
                    help='canonical ledger: score PRICE_VERIFIED rows only (excludes TP1 wins)')
    a = ap.parse_args(argv)

    trades, meta = load(a.path)
    checks = {}
    for t in trades:
        if 'verification' in t:
            checks[t['verification']] = checks.get(t['verification'], 0) + 1
    if a.verified_only:
        if not checks:
            print('--verified-only needs the canonical ledger shape', file=sys.stderr)
            return 2
        trades = [t for t in trades if t.get('verification') == 'PRICE_VERIFIED']
        meta = {}   # aggregate counters describe the full population, not this subset
    units = sorted({t['unit'] for t in trades}) or ['UNKNOWN']
    if len(units) > 1:
        print(f'Refusing to mix PnL units: {units}', file=sys.stderr)
        return 2
    unit = units[0]
    scratch_note = None
    if a.scratch is not None:
        scratch = a.scratch
    elif unit == 'PERCENT':
        scratch = EAI_SCRATCH
    else:
        scratch = 0.0
        scratch_note = 'No scratch threshold applied because the PnL unit is not verified; pass --scratch to set one.'
    for t in trades:
        t['pnl'] -= a.cost
    trades.sort(key=lambda t: t['ts'] or '')

    report = {'unit': unit, 'scratch_threshold': scratch, 'cost_per_trade': a.cost,
              'verification': checks or None, 'verified_only': a.verified_only,
              'overall': stats(trades, scratch),
              'by_side': breakdown(trades, 'side', scratch),
              'by_asset': breakdown(trades, 'asset', scratch),
              'by_hour': breakdown(trades, 'hour', scratch)}
    if trades:
        report['period'] = [trades[0]['ts'], trades[-1]['ts']]
        report['verdict'] = verdict(report['overall'], meta, unit, scratch_note)
    if a.json:
        print(json.dumps(report, indent=2))
        return 0
    print(f"EMPIRE SCORECARD v1.1  {a.path}")
    print(f"  unit {unit} | scratch ±{scratch} | cost/trade {a.cost} | period {report.get('period')}")
    if checks:
        scope = 'PRICE_VERIFIED rows only' if a.verified_only else 'all rows'
        print(f"  checked trades: {checks} | scored: {scope}")
    for k, v in report['overall'].items():
        print(f'  {k:44} {v}')
    for sect in ('by_side', 'by_asset', 'by_hour'):
        print(f'\n  {sect} (worst first, n>=3; small groups are noise)')
        for r in report[sect]:
            print('   ', r)
    print('\nVERDICT')
    for v in report.get('verdict', []):
        print('  -', v)
    return 0


if __name__ == '__main__':
    sys.exit(main())
