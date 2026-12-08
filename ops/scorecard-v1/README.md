# Empire Scorecard v1

Read-only, offline scorecard for closed trades. It touches no engine, VPS, exchange or credential.

```
python3 ops/scorecard-v1/scorecard.py data/eai_state.json
python3 ops/scorecard-v1/scorecard.py genesis_history.json --scratch 0.25 --json
python3 -m unittest discover ops/scorecard-v1
```

It reads EAI `trade_history` rows or Genesis `closed_trades` rows (the `/internal/genesis/history` shape).

What it reports: win rate with scratches separated out, 95% confidence interval, average win and loss, payoff ratio,
break-even win rate, expectancy, profit factor, max drawdown, and breakdowns by side, asset and UTC hour.

Why scratches matter: a trade that hits TP1 and then closes at breakeven is not a loss. Recording it as LOSS
understates the edge and trains the nightly learning cycle (weights, coin memory, hour memory) on false losses.
