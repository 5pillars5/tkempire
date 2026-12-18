# Private Telegram signal tracker (v1)

Reads the gold signal channels Colby follows, using his own Telegram account
(read-only), sends him a clean alert for each new setup, and scores every
setup on real gold prices. **Private:** runs on his server, nothing is
published, and nothing from the channels goes to the public site.

## What counts
- A post counts only if it has a side, an entry, at least one take profit and
  a stop loss (`tracker/parser.py`). Progress posts ("60+ pips running",
  "TP1 complete") are ignored: results come from prices, not claims.
- Scoring (`tracker/scorer.py`): equal split across the targets, stop stays at
  the posted stop, stop counts first when a candle touches both, limits must
  fill within 24h, trades close after 72h. Results in R (profit / risk).
- Prices: Hyperliquid `xyz:GOLD` perpetual, 5m candles. It tracks XAU/USD spot
  but is not a broker quote.
- LATE: a "NOW" signal whose first available price is already past TP1 (posted
  after the move, or price sources disagree) is flagged and not scored.
- A channel gets a verdict only after 20 closed trades.

## Install (on eip-dev-agent, as root)
    bash install.sh                       # code, Python deps, service file
    empire-signal-tracker setup           # Telegram login, pick channels, alerts
    systemctl enable --now empire-signal-tracker
    empire-signal-tracker report          # scoreboard any time
    empire-signal-tracker history         # every scored trade
    empire-signal-tracker compare         # channels vs Empire rules on gold, same dates

Secrets (Telegram API id/hash, login session, optional bot token) live only in
`/var/lib/empire-signal-tracker` (0700). Never paste them into a chat.

## Tests
    python3 -m unittest tests.test_parser tests.test_scorer tests.test_app

## Head-to-head with Empire
`ops/eai-setup-alerts-v1/gold-setups.js` runs Empire's own setup rules (same logic
and trade rule as the crypto scorecard) on xyz:GOLD every 6 hours and publishes the
trades to the `eai-gold-data` branch. The tracker lines them up against the
channels over the same dates. Empire rows are a paper backtest, not live trades.
