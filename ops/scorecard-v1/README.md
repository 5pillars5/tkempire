# Empire Scorecard v1.1

Read-only, offline scorecard for closed trades. It touches no engine, VPS, exchange or credential.

```
python3 ops/scorecard-v1/scorecard.py data/eai_state.json
python3 ops/scorecard-v1/scorecard.py genesis_history.json --scratch 0.25 --cost 0.1 --json
python3 -m unittest discover ops/scorecard-v1
```

Reads EAI `trade_history` rows (pnl in percent) or Genesis `closed_trades` rows (the `/internal/genesis/history` shape, unit taken from `pnl_unit`).

## v1.1 changes (from the independent OpenAI review)
- Scratches leave only the win/loss *counts*. Their PnL stays in total PnL, expectancy and profit factor (profit factor now uses every trade).
- Both denominators are reported: win / scratch / loss share of all trades, and win rate excluding scratches.
- Units are explicit. An unverified Genesis unit gets no scratch threshold unless `--scratch` is passed. Mixed units are refused.
- The headline test is **net expectancy with a 95% interval from a day-clustered bootstrap**, not the win rate.
- `--cost` subtracts a per-trade cost to stress-test fees and slippage.
- Drawdown is labeled as cumulative PnL units, not account equity.
- Flags when aggregate counters and history rows cover different populations.

The break-even win rate excludes scratches and costs; treat it as context, not a pass/fail test.
