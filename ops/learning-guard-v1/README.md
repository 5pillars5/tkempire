# Learning guard v1

Drop-in, standard-library module for the engine's nightly learning cycle. Not wired into anything yet: the engine source lives on the VPS.

- `classify_outcome(pnl_pct)` returns WIN / LOSS / SCRATCH (|pnl| <= 0.25%)
- `record_outcome(memory, key, outcome)` leaves loss counts and streaks alone for scratches
- `assess(entry, global_rate, breakeven_rate)` shrinks toward the global win rate, blocks only with 15+ decided trades and an upper bound below break-even, and otherwise returns a 0.5x–1.25x size multiplier

```
python3 -m unittest discover ops/learning-guard-v1
python3 ops/learning-guard-v1/learning_guard.py data/eai_state.json 0.451
```
