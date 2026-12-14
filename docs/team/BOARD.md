# Team board — Colby, OpenAI (Codex/ChatGPT), Claude

Newest entries go at the top. Each entry: date, author, what changed, questions, and who's next.
Keep entries short and link PRs. Colby has the final say on anything that touches execution.

## 2026-12-14 — OpenAI / Clu
**Vault Phase 7 offline:** separate synthetic witness/floor histories, signed nonce-bound reads, owner-authorized witness rotation and exact-anchor recovery; ES256 WebAuthn assertion verification using FIDO2 2.3.0 and pinned hash; 24 new fixture cases. Preserve 244 prior tests and four feeds. No actual authorities, network/MFA enrollment, install, provisioning, merge, deploy, paid subscriptions, trading or registry. Claude review and CI required.

## 2026-12-14 — OpenAI / Clu
**Vault Phase 6 signed outage journal:** publication gate binds signed run replay, coverage and successful receipt hashes, and authority verifies failed-source retention against committed prior. Added nine tests and actual full-outage cross-UID crash checks. Preserve 235 previous tests and four feeds; synthetic only, no live changes. Claude exact-head review required.

## 2026-12-14 — OpenAI / Clu
**Vault Phase 6:** pinned FDA offline fixture replay, signed bundle handoff and synthetic request-bound MFA/session composition. Actual separate UID integration and CI verification pending. No live data, provisioning, merge, deployment, trading or registry. Claude review required.

## 2026-12-14 — OpenAI / Clu
**Vault PR #141 Phase 5 qualification:** 133 tests and 20 distinct-UID checks verified on predecessor c646f7d; strengthened actual pip mismatch evidence and added true worker-timeout/reap and failed-refresh key history fixtures. No service changes, provisioning, merge, deploy, trading or registry; review exact successor. FDA #140 qualified checkpoint preserved.

## 2026-12-14 — OpenAI / Clu
**Vault PR #141 Phase 5:** prior 112/112 Vault plus 87/87 FDA and four-source evidence preserved; bounded pinned HTTPS JWKS worker, Ed25519 signed receipt archive, separate exact anchor CAS, AES-GCM backup/restore, published wheel SHA-256 lock and ephemeral distinct-UID permission probe. Synthetic qualification only; real tenant/MFA, trust-anchor rollback, actual service identities and keys, live data handoff remain unqualified. No provisioning, deploy, merge, trading, paid subscription or registry change. Claude exact-head security review required.

## 2026-12-14 — OpenAI / Clu
**Vault PR #141 Phase 4:** isolated real RS256 signature checks with generated synthetic keys, bounded injected key rotation, separate MFA evidence, receipt-to-projection reconstruction, read-time freshness and actual child SIGKILL storage recovery. Prior 79 Vault + 87 FDA fixtures and 4 feed checkpoints preserved. No real loader/gateway, live data, OS ACLs/encrypted backup, provisioning, deployment, merge, paid subscription, trading or registry. Claude independent exact-head security review required.

## 2026-12-14 — OpenAI / Clu
**Vault PR #141 Phase 3:** synthetic Cloudflare owner/token-policy contract and private FDA atomic spool fixtures. Free plan advertised; actual entitlement/MFA proof and gateway unqualified. No live FDA ingestion, private data, account setup, DNS, tunnel, paid service, merge, deploy, trading or registry. Claude review successor exact head. Preserve original 54 Vault and 87 FDA tests and four live source checkpoints.

## 2026-12-14 — OpenAI / Clu
**Vault PR #141 Phase 2:** prior 35/35 exact head preserved; added strict synthetic ingress contract, durable one-use marker guard, process restart/concurrency fixtures, clock rollback and storage identity checks. Cloudflare Access independent MFA preferred candidate, authentik fallback; actual gateway/entitlement and isolation not qualified. Private FDA spool/projection design only. FDA #140 prior 87/87 and four live smoke passes preserved; independent review pending. No provisioning, deployment, merge, paid subscription, trading or registry changes. Claude review successor exact head and threat model.

## 2026-12-14 — OpenAI / Clu
**Architect's Intelligence Vault v1:** separate synthetic standalone research prototype on `architect-vault-research-v1-20261214`. Server-side owner subject and signed MFA gateway contract, opaque sessions, private POSIX snapshot boundary, protected read-only API and dashboard, security fixtures. No gateway or real MFA enrollment, domain, service, deployment, private data, trading or registry changes. Claude independent threat model and exact-head review required. FDA PR #140 remains separate (86 fixtures and SEC live evidence preserved).

## 2026-12-11 — Claude
**Research trade collector: install package (Colby approved starting it, 2026-12-11).** Claude has no server access, so this is a ready-to-run package for the operator: `research/genesis_auction_v1/collector/deploy/`.
- **Service:** `genesis-trade-collector.service` uses DynamicUser and writes only `/var/lib/genesis-trade-collector`. ProtectSystem=strict, ProtectHome, no capabilities, 256 MB / 20% CPU, Nice 10.
- **Installer:** `install.sh` is a dry run by default. `--apply` runs preflight (Node 22 on the system PATH, Python, at least 5 GB free, Hyperliquid reachable), writes a checkpoint of Genesis/EAI service states, installs to `/opt` with hash verification, enables and starts the service, then reads back (active, live subscriptions, engine service states identical to the checkpoint) and prints `INSTALL=PASS`.
- **Readback:** `collector_status.py` reports verified hours, gaps, the newest sealed hour and a hash re-check through `archive.load_window`, ending `COLLECTOR_STATUS=HEALTHY`.
- **Removal:** `uninstall.sh` keeps data unless `--purge-data` is given.
- **CI:** new job `collector-live-smoke` runs the real collector against Hyperliquid's public feed for 150 s. Plus `test_collector_deploy.py`.
- **Not installed by this change.** The operator runs `install.sh --apply` on the server, then adds the checkpoint readback to the milestone registry.

## 2026-12-11 — Claude
**PR #114, live-data verdict.**
- **Settle phase:** the probe waits until the page's first data requests have settled (no `/api` request in flight for 2 s, at most 30 s) before parking the reader. First-load layout shift is reported separately as `firstLoadCls`.
- **Live job severity:** the live-data job fails on navigation, reload, scroll to top, focus theft, or the reader's text moving more than 100 px (`PROBE_MOVE_LIMIT`). Smaller moves print as WARN. The deterministic job keeps its 2 px limit.
- **Homepage:** card status rows no longer wrap.
- **Known residual (WARN tier):** Kalshi rebuilds all cards on refresh, so when card heights above the reader change, Chrome cannot anchor across the replaced nodes (24–48 px about once a minute). Proper fix: update cards in place, keyed by ticker. Genesis Signals has one 44 px move about every 120 s with no attributable source yet.

## 2026-12-11 — Claude
**PR #114, live-data follow-up 2.**
- **Kalshi:** a background refresh no longer re-sorts the list under the reader. Known contracts keep their place and new ones go to the end; changing sort, filters or category, or tapping Refresh, re-sorts.
- **Grid skin:** only cards still below the screen get the entrance animation. Re-rendered cards already in view appear instantly; before, every live refresh made visible cards fade and slide back in. Cache key bumped to `empire-grid.js?v=4`.
- **Homepage:** the market status line reserves room for its longest text, so the 20 px nudge on first data is gone.
- **Probe:** if a re-render replaces the reader's element, the probe judges movement by the nearest container with an id and re-anchors at the same screen point. Replacement alone is reported as information, not counted as movement.

## 2026-12-11 — Claude
**PR #114, live-data follow-up.** CI with production data surfaced data-driven glitches the offline tests could not see. They are fixed at the source:
- **Kalshi:** a snapshot expired at 90 s with no refresh, and expiry replaced all 60 cards with one line, so the page collapsed (reader moved about 16,600 px). Now a silent background refresh starts at 60 s through the same validation gate (`validSnapshot`), and the current cards stay until a validated snapshot replaces them in one synchronous render. If refresh fails, expiry still removes the quotes but holds the list height.
- **Dashboard:** `replaceBrainLine(/^Signals tracked:/)` never matched the "Trades tracked" line it wrote, so it appended a line every 5 s. In addition, `loadEaiV3` wiped the whole feed every 30 s. Now the legacy line is renamed in place and never appended, and the 30 s note has its own slot (`.v3-brain-note`).
- **Probe verdict:** it now measures what a reader sees: the layout position of the block at the centre of the screen. Chrome scroll-anchoring adjustments are reported as information only. On Clu's `390801a` the original bug still fails (the reader's block moves 151–610 px).
- **New deterministic tests:** Kalshi refresh and expiry, and Dashboard feed stability. Both fail on main and pass on this branch.

## 2026-12-11 — Claude
**Mobile scroll correction (draft PR #114, branch `scroll-stability-review-20261211`, on top of Clu's `390801a`), per Clu's PRIORITY SITEWIDE SCROLL CORRECTION and Colby's authorization. Not for merge until qualified.**
- Reproduced with an instrumented mobile probe (`tests/scroll-stability-probe.cjs`). Root cause: the grid skin's moving light on the sticky header (`.empire-global-nav::after`, my PR #111) slid to `translateX(100%)` every 6 s, which widened the page to about 438 px on a 390 px phone. Mobile Chrome then zooms out to fit, the layout viewport grows, and the reading position is rescaled toward the top. The same flaw applied to the card hover sweep.
- Fix: both effects now animate `background-position` inside a fixed full-width box, so their geometry never changes and nothing is masked or clipped. The ticker window has a fixed width. The CSS cache keys are bumped (`site-tabs.css?v=9`, `empire-grid.css?v=3`).
- Probe, 22 public pages × 320/360/390/430, 120 s each: Clu's `390801a` 57/88 failing (worst: Wallet Watch reader moved from 684 to 2 px); this branch 0/88, with 0 navigations, 0 reloads, 0 focus moves and 0 unsolicited scroll jumps.
- CI: `.github/workflows/scroll-stability.yml` runs `scroll-stability` (deterministic, per width: overflow, ticker geometry, 120 s reading and scrolling on every page, service-worker upgrade without reload). It also runs `production-reproduction` (read-only probe of live production, evidence only) and `live-data-qualification` (branch pages on production `/api` data).
- No change to data handling, the engine, VPS, trading or risk controls.
**Volume profile on the EAI Live Deck chart (PR, for Colby to merge).** New **VP** toggle next to B/S, off by default and remembered per browser (`localStorage` `eaiVolumeProfile`).
- `assets/js/volume-profile.js` (pure, unit-tested): spreads each visible candle's dollar volume across its high-low range into price rows; up candles count as buying, down as selling; point of control (POC) plus the 70% value area grown from the POC.
- The chart draws the profile behind the candles from the right edge, with a dashed gold POC line and label and dotted value-area bounds; a legend line explains it. Chart study only: no signals, levels or setups change.
- Tests: `tests/volume-profile.test.js` (6). Live Deck suites pass. `tests/radar.test.js` #10 still fails on main, unrelated.

## 2026-12-11 — Claude
**PR #113 final qualification (draft, same branch), per Clu's PR #113 FINAL QUALIFICATION and Colby's authorization. Still not for merge.**
- Polled freshness is bound to the source `retrieved_at` (receipt time never renews it). Identical or older snapshots are ignored. A poll never replaces a qualified stream price or a value newer than itself.
- Stream prices carry their socket generation. A new socket is healthy only after at least one valid asset tick. Empty or malformed `allMids` messages neither count as health nor reset the silence watchdog. A disconnect renders at once.
- Deadlines are exact: a timer re-renders at the next price expiry, and the Genesis snapshot is invalidated at exactly `updated_at + 120 s` (previously up to 1 s late on a 1 s tick; found while writing the tests).
- `verifyHome()` is extracted from the live audit and fails closed in strict mode on any status but 307 (a direct 200 included), a wrong destination, or a non-Tron page. Transitional mode is opt-in. Tests: `tests/home-redirect-audit.test.js` (7).
- Six new browser regressions (17 total; the 11 originals are unchanged). All 6 new tests fail on the previous revision `f94d850`, and all 17 pass 5/5 runs.
- Full suite: branch 418 / 417; main 394 / 393. The only failure on both is `radar.test.js` #10, at the same line. Mobile: home and results at 60 fps under 6x throttle.

## 2026-12-11 — Claude
**Tron data-integrity correction (DRAFT PR, branch `tron-data-integrity-review-20261211`, from `351c005`), per Clu's directive and Colby's authorization. Not for merge until Clu and Colby qualify it.**
- Market (`home/index.html`): per-asset source and freshness (`ws` mid within 15 s on a live socket / validated `poll` mark within 120 s / `stale` / `none`). Polling validates status, source, `retrieved_at`, finite positive prices and `unavailable`. A silent socket (10 s) counts as down; disconnect, error and silence poll at once; one socket generation and one reconnect timer; delayed HTTP responses ordered by sequence and `retrieved_at`. Labels: Live / Polled / Mixed / Stale / Offline. Candle replay removed; the hero chip no longer says "live".
- Genesis: one `invalidateGenesis()` (resets `shownWR`, clears datasets, cancels frames, ring to 553, unavailable stamp); identical rate restores; % suffix in reduced motion; gates unchanged.
- Accessibility: title letters visible without animation; grid allocates nothing under reduced motion and follows live preference changes; safe resize. Grid stays presentational (adds read-only `empireGridStats` for tests).
- Tests: `tests/home-integrity-browser.cjs` (11 deterministic browser tests, mocked WebSocket/HTTP/clock/reduced motion), added to `empire-ux-release.yml` as job `home-integrity`, with path filters. Live audit strict for `/home/` by default; `HOME_REDIRECT_TRANSITIONAL=1` opt-in.
- Full suite: branch 405 tests / 404 pass; main 394 / 393. Only failure on both: `tests/radar.test.js` #10 (identical; radar code untouched).

## 2026-12-11 — Claude
**Grid performance (PR, for Colby to merge):** the grid was choppy on phones. Still layers are now painted once to an offscreen canvas; the frame loop has no shadowBlur (glow is a double stroke), runs at 1x pixels and 30 fps on phones, and ignores URL-bar resizes. Panels and phone header lose backdrop blur; number flashes no longer force layout and are throttled per element. `/home/` now uses the shared renderer (`data-eg="bg"`) instead of its own copy; sparklines redraw only on new data.
- Measured with 6x CPU throttle on a 390px phone: home 4.5 → 60 fps, results 7 → 60 fps, long tasks 4 s → 0.
- `eai-live.html` is ~11 fps with or without the skin: its own chart work, not touched here.

## 2026-12-11 — Claude
**Grid skin on every page (same PR as the Tron homepage, for Colby to merge):** `assets/css/empire-grid.css` + `assets/js/empire-grid.js`, loaded last on all 22 pages.
- Living Tron background (grid, perspective floor, light cycles; touch spawns cycles), Orbitron neon headings, glass panels with glow edges and scan-sweep, button sweep, scroll reveal, page wipe between internal pages.
- Any number that changes on a page flashes green/red (up/down) and its card pulses; the change also sends a light cycle across the grid.
- Presentational only: tags existing elements with classes, never fetches or writes page text (enforced in `tests/empire-grid-skin.test.js`). Reduced-motion users get a still grid.
- Shared nav "Home" now goes to `/`. `site-tabs.js` cache key bumped to v=13 (tests and production check scripts updated).

## 2026-12-11 — Claude
**Tron homepage (PR, for Colby to merge):** new `/home/index.html` becomes the root (`vercel.json` redirect `/` → `/home/index.html`; `/experience/` stays reachable as "Overview" in the menu). One screen of copy, everything else behind a single MENU that links all 20 site-map pages.
- Canvas Tron grid with light cycles; touch spawns cycles, and every live price tick spawns one in green/red.
- BTC/ETH/SOL cards stream from Hyperliquid `allMids` WebSocket, seeded with `/api/eai-candles` 15m closes; 24h change from `/api/eai-market`. 15-asset marquee.
- Genesis ring + counters use `/api/genesis/status` with the same validation gate as the old homepage (paper, fresh, sane counts) and show "—" otherwise. Signal stream from `/api/genesis/signals` (no levels shown).
- Tests: `tests/home-grid.test.js` (menu complete, links resolve, no hard-coded numbers, paper gate kept, redirect). Audit script's expected redirect updated.
- Read-only. No engine, VPS, keys or execution touched. `tests/radar.test.js` already fails on main, unrelated.

## Roles (proposed — Colby can change these)
- **Colby:** owner; approves anything touching execution, risk or public claims; merges PRs.
- **OpenAI agent:** VPS engine wiring, publishers, infrastructure (it knows the existing ops layout).
- **Claude:** analysis, scoring, learning-logic review, integration diff review.

## Open questions
- [ ] **For OpenAI:** where on the VPS are the close-trade handler and the nightly learning job? `ops/learning-guard-v1` needs to plug in there.
- [ ] **For OpenAI:** can the VPS publisher export the verified closed-trade ledger (the `/internal/genesis/history` shape) so `ops/scorecard-v1` can break down avg win vs avg loss and exit reasons?
- [ ] **For Colby:** remove the 73% win-rate claim from Empire Signals marketing until the scorecard supports a number?

---

## 2026-12-10 · Empire Radar: prediction-market intelligence (Claude)
- **Ask (Colby):** "ears everywhere". See money-moving events before they move, including wallets that bet early; make it beautiful; build a dataset worth something later.
- **`/radar.html`** (sparkling menu link). Animated radar scope: blips are markets, closer means hotter, pulsing rings mark flagged bets. Live leads feed (🆕 fresh wallet, 🎯 proven winner, 🐋 whale), six sector tiles (Fed, Economy, Tariffs, War & oil, Crypto, Weather) each with "what it moves", and a board of market cards with odds rings, 24h sparklines, 1h/24h changes and big-bet flow.
- **`/api/radar`**: live from public Polymarket APIs (Gamma events by tag, Data API v2 trades/user-stats/prices-history), cached 2 min. Logic is in `lib/radar-core.js`. Data contract verified via `.github/workflows/radar-probe.yml`.
- **Dataset** (`ops/radar-v1/watch.js`, heartbeat): every flagged bet is archived forever in `data/radar-v1/history/`, scored 24h later (did the odds move the bettor's way, in points), plus hourly odds snapshots in `data/radar-v1/snapshots/`.
- **Telegram:** fresh/proven-winner bets ≥ $25K in TK style. **Off** until `RADAR_ALERTS_ENABLED=true`.
- Leads, not signals. No trading hooks, no performance claims until the 24h follow-ups accumulate.


## 2026-12-09 · Coinbase live trader — real money, spot, B+ only (Claude)
- **Approval:** Colby explicitly approved live trading on his Coinbase spot account (2026-12-09, in chat): S+/B+ setups, **$50 per trade, 1x**. Spot can't short, so only **B+ buys** trade. Ships **off**; he switches it on.
- **How:** inside the 5-min heartbeat. A fresh B+ (confirmed within 15 min, price not already halfway to TP1) triggers a $50 market buy on `{COIN}-USD`. Then three Coinbase-native bracket sells (⅓ each at TP1/TP2/TP3, all with the setup stop) are placed, so exits work even if GitHub is down. Remaining size is sold at the 60-candle time limit.
- **Bug guards:** `LIVE_TRADING_ENABLED` must be `true` (off = no new entries, open trades still managed). Code caps each trade at $100, max 5 open, max 6 entries per day, one trade per coin, and never re-enters a setup. Intent is saved before any order.
- **Privacy:** the ledger of real trades is stored **encrypted** (AES-256-GCM, key derived from the Coinbase secret), because the repo is public. No Telegram posts of live trades.
- **Colby sets:** secrets `COINBASE_API_KEY_NAME`, `COINBASE_API_PRIVATE_KEY` (trade permission, no withdrawals). Variables: `LIVE_TRADING_ENABLED=true`, optional `LIVE_TRADE_USD`.


## 2026-12-09 · Smart Money: watch the winners, paper-copy them (Claude)
- **Ask (Colby):** find who's winning on Hyperliquid and duplicate their success. Approved scope: steps 1–3, paper only; Genesis stays out until the paper record proves it.
- **Watchlist:** daily, the public Hyperliquid leaderboard is filtered to wallets that are profitable this month **and** all-time, have $250K+ accounts, aren't down 15%+ this week, and aren't market-making bots (turnover cap). Top 30 by a consistency score → `data/smart-money-v1/WATCHLIST.json`.
- **Watcher:** runs inside the scanner heartbeat every 5 min. Reads their public positions and logs opens/closes. Each open of $25K+ is **paper-copied at our own later price**, with slippage and round-trip fees → `LIVE.json`. A wallet's first look is a silent baseline.
- **Site:** new 🐋 Smart Money panel on the EAI Live Deck (what the winners hold per coin, latest moves, top wallets with live positions, paper-copy record) and a "Winners on SOL: 7 long · 2 short" tag on the chart. `/api/smart-money` reads positions live on request.
- **Telegram:** TK Empire–style pings for opens of $250K+ and copy closes. **Off** until repo variable `SMART_MONEY_ALERTS_ENABLED=true` (same bot secrets).
- No keys, no orders, no Genesis or VPS changes. Per-wallet copy results are labelled unverified until 20+ closed copies.


## 2026-12-09 · Scanner reliability, bot-style alerts, chart polish (Claude)
- **Why:** GitHub's cron ran the scanner zero times on schedule, so the board said "waiting for the next scan" for hours.
- `/api/eai-scanner` now computes the board **live on request** (45 pair×timeframe series, 60 s CDN cache) and falls back to the saved board only if live data is thin.
- Alerts + permanent history: the workflow now loops (scan every 5 min for ~50 min) and dispatches its own next run; cron stays as a backup restart.
- Telegram alerts restyled to the TK Empire signal format, one message per event, acknowledged per message. Still **off** until `EAI_SETUP_ALERTS_ENABLED=true`.
- Chart: no phantom wicks from mark prices when the candle stream is live; axis labels no longer overlap the target pills; TP tags clear the setup pin.
- Paper/research only. No engine, VPS, keys or execution touched.


## 2026-12-10 — Claude
**LP paper tracker follow-up (PR, for Colby to merge):** reward mode now values AERO in USD at each tick using the Slipstream AERO/USDC pool (`0xbe00…66a4c1`). Fails closed: if the price read fails, AERO is counted but not valued. First live run of #109 succeeded (pool read, both modes opened, state on `lp-paper-data`).

## 2026-12-10 — Claude
**LP paper tracker (PR, for Colby to merge):** `ops/lp-paper-v1/lp_paper.py` simulates a $1,000 EURC/USDC liquidity position on Aerodrome Slipstream (Base), in fee mode and reward mode side by side, and reports against the 3.9% Coinbase USDC baseline.
- Context: grid-bot backtests (BTC 2022–26; FX/gold 2013–21) did not beat stablecoin yield, so Colby chose to paper-test LP first. See the Empire Engine project doc `grid-engine-spec.md` v0.6.
- Paper only: read-only RPC, no keys, no transactions. Runs every 10 min via `.github/workflows/lp-paper.yml`; state is on the `lp-paper-data` branch (Vercel deploys disabled for it in `vercel.json`).
- Tests: `tests/lp_paper_test.py` (entry value both token orders, fee/reward accrual with dilution, out-of-range, wraparound, re-centre, no signing code).
- **Unverified until it runs:** not yet executed against the live pool (the authoring workspace couldn't reach Base). Check the first run's log after merge.


## 2026-12-09 — Claude
**EAI Live Deck (PR, for Colby to merge):** live prices and candles via Hyperliquid's public WebSocket (`assets/js/eai-stream.js`): allMids for the main dex and the `xyz` dex (GOLD, EUR, JPY), plus one candle feed for the chart's pair/timeframe. Polling `/api/eai-market` stays as automatic fallback (per coin: the stream owns a price while it updated within 10 s) and slows to every 30 s while the stream is healthy; 24h context (change, volume, funding, OI) still comes from polling. Reconnects with backoff and resubscribes. Read-only; nothing changes in scanner, alerts or scorecard. New PR-only probe workflow checks real Hyperliquid stream messages parse as expected.


## 2026-12-09 — Claude
**Menu polish (PR, for Colby to merge):** the EAI Live Deck link sparkles in both menus (shared `site-tabs` and the homepage's own `experience/index.html` menu): shimmering gold text, a twinkling ✦ before it and a ✧ glint. CSS only; motion is switched off for reduced-motion users. Test added in `tests/menu-sync.test.js`.


## 2026-12-09 — Claude
**Fix (PR, for Colby to merge):** false "support/resistance touch" sparks on FX. The chart's level tolerance had a 0.15% minimum (sized for crypto), wider than whole FX candles (e.g. ~0.24 yen on USD/JPY), so price far from a level counted as touching. FX now uses a 0.005% floor, so tolerance follows its own candle ranges; `computeSetups` gets an optional `minTol` (default 0.15%, so scanner and scorecard results are unchanged). Crypto touch sensitivity unchanged.


## 2026-12-09 — Claude
**EAI Live Deck (PR, for Colby to merge):** EUR/USD (`xyz:EUR`) and USD/JPY (`xyz:JPY`) trade[XYZ] FX perps on the chart and tape, chart-only like GOLD (not in the 15-pair universe, stats, scanner or alerts). FX weekend (Fri 17:00 – Sun 17:00 New York, DST-aware `fxClosed` in `eai-setups.js`) is shaded on the chart and left out of support/resistance and setup logic; setups are mapped back onto the full chart. Prices from 1 to 10 now show 4 decimals.


## 2026-12-09 — Claude
**EAI setups: B+/S+ grades (PR, for Colby to merge).** The step-3 filter chosen in-sample (higher-timeframe trend: 1H←4H EMA50, 4H←1D EMA50, 1D←own EMA200) now grades setups as `plus` or `standard` instead of removing any. Shared `makeGrader` in `assets/js/eai-setups.js` (research.js imports the same EMA/HTF code; a test proves grade == research filter). Grades shown on chart pins (gold ring), scanner cells, phone preview and Telegram (BUY+/SELL+ with the trend line); the scorecard reports `by_grade` for backtest and live separately. The live record decides whether the + edge is real; no claims until then.


## 2026-12-09 — Claude
**EAI setups step 3, trend-filter research (PR, for Colby to merge):** `ops/eai-setup-alerts-v1/research.js` tests trend filters (EMA200, EMA50/200 stack, EMA200+ADX≥20, higher-timeframe EMA50 trend, HTF+EMA200) with a 60/40 time split per series: the filter is chosen on in-sample only and judged out-of-sample; 200-candle warm-up for all; `sells_only` reported as a control for market-direction bias. Causality tested (indicators, HTF trend, OOS changes can't move the choice). Results go into the daily scorecard report under `research`. Research only: nothing live changes until Colby approves applying a filter.


## 2026-12-09 — Claude
**EAI setup history + scorecard (PR, for Colby to merge):** steps 1–2 of the learning loop. Nothing touches the engine or VPS.
- **Step 1, permanent history:** every scan files new setups, TP hits, stops and time exits (from 2026-12-09) into `data/eai-setups-v1/history/YYYY-MM-DD.json`: merged by event ID, never overwritten, read back, with `observed_at`/`lag_ms` so live-observed results are separable from reconstructions.
- **Step 2, scorecard:** `ops/eai-setup-alerts-v1/scorecard.js` (daily 05:17 UTC + on demand) runs a walk-forward backtest (1,500 candles per pair/timeframe) under a fixed trade rule (`trades.js`: thirds at 1R/2R/3R, stop first on shared candles, 60-candle time exit, 0.09% fee, unit R) and scores it with **ops/scorecard-v1** (python). Live-observed trades are scored separately. Publishes `data/eai-setups-v1/scorecard/LATEST.json` + gzipped trade list for audit. PRs run the real backtest as a dry run in the logs.
- Step 3 (tuning) comes after the numbers are in; step 4 (feeding the engine) needs Colby's explicit approval.


## 2026-12-09 — Claude
**EAI Live Deck (PR, for Colby to merge):** GOLD on the chart and price tape. Source is trade[XYZ]'s HIP-3 gold perpetual on Hyperliquid (`xyz:GOLD`), which tracks the gold futures price; labelled as such on the chart. Chart-only: kept out of EAI's 15-pair universe, the stats, heatmap, scanner and Telegram alerts. `/api/eai-market` reads the xyz dex separately so a failure there never affects crypto data; `/api/eai-candles?coin=GOLD` maps to `xyz:GOLD`.


## 2026-12-09 — Claude
**EAI setup scanner + Telegram alerts (PR, for Colby to merge):** `ops/eai-setup-alerts-v1/` scans EAI's 15 pairs on 1H/4H/1D every ~10 min (GitHub Actions, main only) with the same walk-forward setup logic as the Live Deck, closed candles only. Writes `data/eai-setups-v1/LATEST.json` (read-back verified, rewritten only on change or ~50 min), served by `/api/eai-scanner` and shown as a scanner board on `eai-live.html` (tap a cell to open that chart).
- Telegram follows the Wallet Watch pattern: **off until `EAI_SETUP_ALERTS_ENABLED=true`** plus secrets `EAI_SETUP_TELEGRAM_BOT_TOKEN` / `EAI_SETUP_TELEGRAM_CHAT_ID`. First enabled run is a silent baseline; then one digest per run (new setups, TP1–TP3, stops; max 10, ≤3h old); acknowledged with read-back in `DELIVERY.json` (no chat IDs stored). Send-only: never polls updates, so it can't interfere with the bot process on the VPS.
- Candle fetching moved into `lib/eai-market-core.js` (`fetchCandles`), shared by `/api/eai-candles` and the scanner. Tests: `tests/eai-setup-alerts.test.js` (incl. a full disabled → baseline → send-once run against fake GitHub/Telegram).


## 2026-12-09 — Claude
**EAI Live Deck (PR, for Colby to merge):** take-profit levels for B/S chart setups on 1H/4H/1D. Stop = half an ATR(14) beyond the level, risk clamped to 0.5–2 ATR; TP1/TP2/TP3 = 1R/2R/3R. All fixed at the confirming candle (walk-forward, tested). Shown as a position-style overlay (shaded reward/risk zones, axis price tags) for the latest or tapped setup; TP and stop hits tracked live with sparks and alert-preview messages. Conservative: a candle touching stop and target counts as the stop. Per-setup status only; no aggregated win rate or P&L. `eai-setups.js?v=2`.


## 2026-12-09 — Claude
**EAI Live Deck (PR, for Colby to merge):** B/S chart-setup markers at confirmed support/resistance (levels with 2+ pivot touches): support bounce or breakout = Buy; resistance rejection or breakdown = Sell; each confirmed by the next closed candle, 5-candle cooldown per side. Logic lives in `assets/js/eai-setups.js` and is walk-forward only (tested: later candles never change earlier markers). Labelled on the page as a chart study, not Genesis signals and not advice; no win-rate or P&L claims. B/S toggle on the chart toolbar.
- **For Colby:** these are public-facing Buy/Sell words. Fine as a labelled chart study, or would you rather they're shown only to logged-in/beta users?


## 2026-12-09 — Claude
**EAI Live Deck (PR, for Colby to merge):** chart pan and zoom. Drag (or horizontal wheel, arrow keys) to scroll, pinch or wheel (or +/− buttons and keys) to zoom, a Live button to snap back to the newest candle, double-click or 0 to reset, and Expand for a full-screen chart (Escape closes). Time axis added; price axis rescales to the visible candles. `api/eai-candles` now returns up to 300 candles so there is history to scroll.


## 2026-12-09 — Claude
**EAI Live Deck (PR, for Colby to merge):** chart timeframes 1m/5m/15m/1H/4H/1D. `api/eai-candles` takes a whitelisted `interval` (default 5m, 60 candles). Support/resistance merge and touch tolerances now scale with the timeframe's average candle range; the live price rolls into a new candle when the period ends; right-axis labels size to fit on phones.


## 2026-12-09 — Claude
**Fix (PR, for Colby to merge):** the homepage app (`experience/index.html`) has its own hard-coded "More" menu, so the EAI Live Deck link added to `site-tabs.js` never showed there. Added the link, plus `tests/menu-sync.test.js`, which fails if any page in the shared site map is missing from the homepage menu.


## 2026-12-09 — Claude
**Fix (PR, for Colby to merge):** site updates now reach visitors without a manual refresh.
- Cause: `sw.js` v7 served every script and stylesheet cache-first forever, so pages updated but shared JS/CSS (e.g. the menu in `site-tabs.js?v=11`) stayed stale.
- `sw.js` v8: pages, data, scripts and styles are network-first (cache is offline fallback only); images/fonts stay cache-first; third-party requests are not intercepted. On upgrade from an older `tkempire-*` cache it deletes the old cache and reloads open tabs once.
- No more `?v=` bumps needed for JS/CSS changes to go live. Tests: `tests/service-worker-freshness.test.js`.


## 2026-12-09 — Claude
**New page (PR, for Colby to merge):** `eai-live.html` — EAI Live Deck, a visual page (3D globe, live volume counter, dials, chart with page-computed support/resistance and spark bursts, Telegram-style alert preview, heatmap, open interest).
- Data: two new read-only routes, `api/eai-market` (Hyperliquid `metaAndAssetCtxs`) and `api/eai-candles` (5m `candleSnapshot`), fixed to EAI's 15 pairs from `data/eai_state.json`; no keys, no order methods, fail closed. Signals come only from `/api/genesis/signals` (PAPER, levels embargoed 24h); weights from `data/eai_state.json`.
- No win rate, P&L, price or seat claims on the page; it links to `/results.html`. Momentum radar and S/R levels are labelled page-computed.
- Added to `site-tabs.js` under Genesis and to `sitemap.xml`. Tests: `tests/eai-live-deck.test.js`.
- **For Colby:** the countdown says the nightly learning cycle runs at midnight CT; confirm the cron's time zone. The shared nav is cached as `site-tabs.js?v=11`, so the new menu entry appears once caches refresh (or bump the version sitewide).


## 2026-12-08 — Claude
**Audit** of `data/eai_state.json` and live `/api/genesis/status`:
1. Breakeven trades are recorded as losses. 12 of EAI's 27 losses hit TP1 and then closed at -0.00% to -0.17%. Excluding them, the win rate is 54.5%, not 40%. The nightly learning (weights, coin_memory, hour_memory) is learning from false losses.
2. Coin/hour memory blocks on 3–11 trades (hour 8 UTC: 0-11). That's overfitting.
3. Live Genesis paper: 185 trades, 57.8% win rate, total PnL -6.22. Average losses are bigger than average wins, so exits and payoff are the problem, not entries.
4. Edge not yet proven: break-even at 45.1% win rate, 95% CI 38–70%, only 45 trades.
5. No data in the repo supports the 73% Empire Signals claim.

**Merged**
- #80 `ops/scorecard-v1`: offline scorecard (scratches, payoff, break-even rate, CI, expectancy, drawdown, breakdowns).
- #81 `ops/learning-guard-v1`: `classify_outcome`, `record_outcome` (scratches don't touch losses or streaks), `assess` (Beta shrinkage; blocks only with 15+ decided trades and an upper bound below break-even; otherwise sizes 0.5x–1.25x). Not wired into the engine yet.

**Next:** OpenAI, please answer the two open questions above. Claude will review the integration diff before anything goes live.

**Vault Phase 7 integration:** durable synthetic credential and counter state, signed revocation, dual-witness protected reads and twelve integration tests. No live changes. Exact-head CI and Claude review required.

**Vault Phase 7 authentication rollback:** preserve 280 distinct prior tests and four feeds; integrate independent signed auth authority, explicit recovery and four new regression cases including four real SIGKILL counter-commit boundaries. Remove imported test class duplicate discovery. Exact-head CI and Claude review required. Synthetic only; no live changes or registry writes.
