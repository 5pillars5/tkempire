#!/usr/bin/env python3
"""Learning guard v1: drop-in fixes for the EAI/Genesis nightly learning cycle.

Pure functions, standard library only, no I/O except the optional replay CLI.
Nothing here places, blocks or sizes a trade by itself: the engine decides
whether to call it.

Fix 1: scratches are not losses.
    A trade that closes within +/- scratch of zero (e.g. breakeven stop after TP1)
    is recorded as SCRATCH. It must not raise loss counts, break win streaks,
    or push indicator weights down.

Fix 2: no blocking on tiny samples.
    Coin/hour memory uses a Beta posterior shrunk toward the engine's global
    win rate. A key is only blocked once it has at least MIN_TRADES decided
    trades AND even an optimistic estimate of its win rate (upper credible
    bound) is below the break-even win rate. Otherwise it is only resized.

Integration sketch (inside the engine's close-trade handler):

    from learning_guard import classify_outcome, record_outcome, assess
    outcome = classify_outcome(pnl_pct)
    record_outcome(state['coin_memory'], coin, outcome)
    record_outcome(state['hour_memory'], str(hour), outcome)
    if outcome != 'SCRATCH':
        adjust_weights(outcome)          # existing code, now skipped for scratches

and at signal time:

    a = assess(state['coin_memory'].get(coin), global_win_rate, breakeven_win_rate)
    if a['block']: skip
    else: size *= a['size_multiplier']
"""
import json
import math
import sys

SCRATCH_PCT = 0.25      # |pnl %| at or under this is a scratch
MIN_TRADES = 15         # decided trades needed before a key can be blocked
PRIOR_STRENGTH = 10     # how many "virtual" global-average trades each key starts with
Z_UPPER = 1.2816        # one-sided 90% bound


def classify_outcome(pnl_pct, scratch=SCRATCH_PCT):
    if pnl_pct > scratch:
        return 'WIN'
    if pnl_pct < -scratch:
        return 'LOSS'
    return 'SCRATCH'


def record_outcome(memory, key, outcome):
    """Update a {key: {wins, losses, scratches, streak}} table in place."""
    m = memory.setdefault(key, {'wins': 0, 'losses': 0, 'streak': 0})
    m.setdefault('scratches', 0)
    if outcome == 'SCRATCH':
        m['scratches'] += 1          # streak and win/loss counts untouched
    elif outcome == 'WIN':
        m['wins'] += 1
        m['streak'] = m.get('streak', 0) + 1 if m.get('streak', 0) > 0 else 1
    elif outcome == 'LOSS':
        m['losses'] += 1
        m['streak'] = m.get('streak', 0) - 1 if m.get('streak', 0) < 0 else -1
    else:
        raise ValueError(f'unknown outcome {outcome!r}')
    return m


def posterior(wins, losses, global_rate, strength=PRIOR_STRENGTH):
    """Beta posterior mean and one-sided upper bound (normal approximation)."""
    a = global_rate * strength + wins
    b = (1 - global_rate) * strength + losses
    n = a + b
    mean = a / n
    sd = math.sqrt(a * b / (n * n * (n + 1)))
    return mean, min(1.0, mean + Z_UPPER * sd)


def assess(entry, global_rate, breakeven_rate, min_trades=MIN_TRADES):
    """Return {shrunk_rate, upper, decided, block, size_multiplier} for one key."""
    entry = entry or {}
    w, l = entry.get('wins', 0), entry.get('losses', 0)
    mean, upper = posterior(w, l, global_rate)
    decided = w + l
    block = decided >= min_trades and upper < breakeven_rate
    mult = 0.0 if block else max(0.5, min(1.25, mean / global_rate)) if global_rate else 1.0
    return {'shrunk_rate': round(mean, 3), 'upper': round(upper, 3), 'decided': decided,
            'block': block, 'size_multiplier': round(mult, 2)}


def replay(state_path, breakeven_rate):
    """Show how the guard treats an existing eai_state.json memory."""
    with open(state_path) as f:
        state = json.load(f)
    hist = state.get('trade_history', [])
    outcomes = [classify_outcome(t['pnl']) for t in hist]
    w, l = outcomes.count('WIN'), outcomes.count('LOSS')
    global_rate = w / (w + l) if w + l else 0.5
    print(f'global win rate (ex scratch) {global_rate:.3f}, break-even {breakeven_rate:.3f}, '
          f'scratches reclassified {outcomes.count("SCRATCH")}')
    for table in ('coin_memory', 'hour_memory'):
        print(f'\n{table}: key  raw W-L  -> shrunk  upper  block  size')
        for k, v in sorted(state.get(table, {}).items(), key=lambda kv: kv[1]['wins'] - kv[1]['losses']):
            a = assess(v, global_rate, breakeven_rate)
            print(f"  {k:>5}  {v['wins']}-{v['losses']:<3} -> {a['shrunk_rate']:.3f}  {a['upper']:.3f}  "
                  f"{str(a['block']):5}  x{a['size_multiplier']}")


if __name__ == '__main__':
    path = sys.argv[1] if len(sys.argv) > 1 else 'data/eai_state.json'
    be = float(sys.argv[2]) if len(sys.argv) > 2 else 0.451
    replay(path, be)
