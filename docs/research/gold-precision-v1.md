# Genesis Gold Precision Intelligence V1 — isolated discovery

2026-12-15. Chart research only. GOLD is Hyperliquid trade[XYZ] gold perp, not XAUUSD spot. No predictive-performance or actual-fill claims. No scanner, scorecard, Telegram, engine, risk, execution or VPS changes.

## Evidence and limitations
- User supplied two similar numerical examples, possibly revisions; no original IDs or publication times. Do not count as distinct trades. They motivate adverse secondary entries and four exits.
- https://tg.me/missgpipz?before=3481 shows November 11 buy and November 12 sell setups; 12/12 non-primary levels across those examples are divisible by $5. Original post pages (IDs 3465 and 3470) unavailable. Exact UTC timestamps, edits, fills, outcome sequence and complete losing-signal denominator unknown. Nearby TP updates self-reported, not matched to verified setups. No third-party message reproduction or bulk archive/model ingestion without appropriate rights.
- https://www.missgoldenpips.com/ describes market-structure education. Candidate spot bid/ask history: https://www.dukascopy.com/api/data/get/historical-data-export. Confirm analytical use and derived/publication rights first; no quote history downloaded. Gold perp must not be treated as spot.
- No verified historical win rate, outcomes or exact reconstruction.

## Independent hypotheses and experimental defaults
20-bar prior range; two contiguous closed candles for sweep/rejection or break/retest; 14 true-range ATR; $5 grid and distance feature; London/New York local session tags. Conservative NY daily/weekend research exclusion (not a claim of actual perp market hours). Primary limit at confirmation close (rounded cents); adverse second limit at next $5 grid; stop beyond pattern and both entries with 0.5 ATR cushion, risk capped at 4 ATR; targets 0.75/1.25/2/3R rounded outward. These are chosen defaults, not established trader rules.

Only server GOLD/15m OHLC snapshots, never mutable mark-price candles. Closed with 5 s grace; stale cutoff 120 s; malformed, overlapping revised, missing or retroactively inserted bars fail closed. Browser-session revision latch only; no persistent ledger or cross-reload immutability claim. Separate legs record hypothetical entry and subsequent target OHLC range touches. Same-bar entry/stop, entry/target or stop/target ambiguous and terminal; gap-through or missing data is not treated as a confirmed fill. Expiry 32 bars; no assumed break-even, execution, costs, position allocation or P&L. 36 synthetic core tests and 2 static wiring checks executed with the same definitions as the included Node tests; inline browser script syntax: PASS. Browser and full baseline regression pending.

## Next qualification
1. Obtain authorized original timestamps in UTC, stable IDs, edits and cancellations; record all missing evidence and coverage. Do not scrape or use paid access.
2. Acquire approved spot bid/ask ticks, or minute candles with ambiguity preserved. Match publication timestamp, entry, expiry, each leg, TP/stop order, and cancellations. Do not treat reposted wins as extra trades.
3. Chronological training/validation/held-out split. Compare baseline ATR-only and range/retest, $5/$10 grid, sweep, session, ATR and combined feature ablations. Test cost and spread sensitivity; never tune on holdout. Compare spot/perp basis separately. Scorecard-v1 verified evidence before any performance claim.
4. Claude exact-head review: lookahead, revisions, gaps, source isolation, ambiguity, expiry, DST boundaries, switching and async races, mobile 320/360/390/430 and existing higher-timeframe regression. Do not invoke provider until no-overage assurance. No deployment, merge, trading or VPS registration.
