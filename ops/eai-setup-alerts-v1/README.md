# EAI setup scanner and Telegram alerts

Scans EAI's 15 pairs on **1H, 4H and 1D** for the same B/S chart setups the EAI Live Deck draws
(`assets/js/eai-setups.js`: walk-forward, confirmed levels, ATR stop, TP1–TP3 at 1R/2R/3R).
Independent from Genesis execution: public Hyperliquid candles only, no VPS access, no keys, no orders.

## What runs

- Workflow: `.github/workflows/eai-setup-alerts.yml`, on `main` after tests pass, best-effort every
  10 minutes (:06, :16, … UTC). GitHub schedules can be delayed or skipped.
- Writes the scanner board to `data/eai-setups-v1/LATEST.json` (read back and verified). Rewritten only
  when the board changes or the last write is about 50 minutes old, to keep commits low.
- The page reads it through `/api/eai-scanner`.
- Only **closed** candles count. The forming candle is never used, so an alert can't be taken back.

## Telegram: off until you switch it on

Set these in GitHub → Settings → Secrets and variables → Actions:

1. Secret `EAI_SETUP_TELEGRAM_BOT_TOKEN`: the bot token (for example @tkempirebot's, from BotFather).
2. Secret `EAI_SETUP_TELEGRAM_CHAT_ID`: the numeric chat ID, or a channel handle such as `@yourchannel`.
   The bot must already be able to post there (started by you, or an admin of the channel).
3. Variable `EAI_SETUP_ALERTS_ENABLED` = `true`, last, after the two secrets are in place.

Never paste tokens or chat IDs into source, issues or chat. This only sends messages; it never reads
the bot's updates, so it doesn't interfere with the existing EAI/Genesis bot process on the VPS.

- **First enabled run is silent:** it records every existing event in `DELIVERY.json` and sends nothing,
  so there is no backlog flood.
- Later runs send one digest per run (up to 10 events): new setups, TP1/TP2/TP3 hits and stop hits,
  no older than 3 hours. Older unsent events are acknowledged without sending.
- Each confirmed message is acknowledged in `DELIVERY.json` with read-back. If a send succeeds but the
  acknowledgement write fails, a duplicate is possible (at-least-once delivery).
- `DELIVERY.json` holds event IDs and timestamps only, never tokens or chat IDs. Entries are pruned after 45 days.

## Validation before claiming it works

1. Offline tests: `node --test tests/eai-setup-alerts.test.js`.
2. After merge, check the first scheduled run's log (`EAI_SCANNER=PASS`) and `/api/eai-scanner`.
3. Enable Telegram, confirm the silent baseline run (`TELEGRAM_BASELINE=PASS`), then watch for the
   first real digest (`TELEGRAM_DIGEST=PASS ACK_READBACK=PASS`).

TRADING_AUTHORITY=NONE
TELEGRAM_DELIVERY=OFF_UNTIL_ENABLED
