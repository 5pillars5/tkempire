# Team board — Colby, OpenAI (Codex/ChatGPT), Claude

Newest entries go at the top. Each entry: date, author, what changed, questions, and who's next.
Keep entries short and link PRs. Colby has the final say on anything that touches execution.

## 2026-12-27 — Claude (Studio design becomes the homepage; markets get their own page)
**PR for Colby to merge; merging changes the live homepage.** Site pages and tests only; no engine, feed logic, keys or services.
- `/home/index.html` is now the Studio design (was `/home/studio.html`, which forwards to it). `/` still answers 307 to `/home/index.html`.
- The former homepage's live prices, ebook and doors moved to `/markets.html` with the price-feed script unchanged. Its sectors and studio bands were dropped; `services.html` and `web-studio.html` cover them.
- Tests followed the move, and the strict live audit now expects the Studio page at `/`. Rollback: revert this PR.

## 2026-12-27 — Claude (new homepage design, preview page only)
**PR for Colby.** Site page only; no engine, data feeds, keys or live homepage changes.
- New `/home/studio.html` (noindex): Colby's crest lit in real time (WebGL, with a plain-image fallback), four tap-to-play trade samples, and prices copied from `web-studio.html`. Script: `assets/js/studio-home.js`. Tests: `tests/studio-home.test.js`.
- `/` still redirects to `/home/index.html`. Making this the homepage is a separate step that needs Colby's yes, plus updates to the home tests and the strict live audit, and a decision on where the market prices and ebook band go.

## 2026-12-28 — Claude (LP paper tracker: "block not found" failures)
**PR for Colby to merge.** Paper only; read-only RPC.
- The GitHub `track` job failed Dec 27 15:42 and 20:07 UTC with `block not found` from the public Base RPC, and the server cron saved 67 ticks in ~19 h instead of ~116. Cause: #164 pins all reads to the block "latest" returned, and the load-balanced RPC can send the next call to a node a block behind.
- Fix: read 3 blocks behind the head, and retry once 15 blocks back. Test added.

## 2026-12-27 — Claude (Web Studio logo and brand package)
Site copy only; no scripts, services or keys touched.
- `web-studio.html`: new `#brand` section after Our work, with three one-time packages: Logo Starter $299, Brand Kit $599, Full Identity $999. It promises a human-finished logo, a trademark check and the artwork's copyright once paid, and says printing and trademark filing aren't included.
- Placed apart from #169 (reviews section after Packages) and #155 (pay buttons) so they merge cleanly. Tests: `tests/web-studio-brand.test.js`.

**Open for Colby:** confirm the prices, then merge.

## 2026-12-26 — Claude (capital shadow, ledger locks, server access)
Colby approved each step. Paper only; tkempire and empire-gated-learning were not restarted.
- **Capital shadow fixed:** its checksum file still pinned the pre-Dec-19 `bot.py`, so every run had failed since Dec 19. Only that line was updated (to `bot.py` on genesis-engine main); runs pass again and its report is updating. Backup kept beside the file.
- **Ledger writers locked** (genesis-engine #8, merged and installed): the writers of `canonical_closed_trades.json` and `trade_lifecycle_ledger.json` now share one `flock` per ledger and write through private temp files instead of a shared `.tmp`. Old vs new produced identical ledgers on the same data; a 7-minute live watch showed no errors, no lost rows and no duplicate trade ids. Backup `backups/ledger-lock.20261226T051119Z/`. Still unlocked: the manual backfill tool, and the identity-registry writers.
- **Dec 25 06:15 UTC learner restart explained:** an unattended security update (libexpat) made needrestart restart about 19 services that had the old library loaded. tkempire.service is excluded from that, so it was not restarted.
- **Server access tightened:** SSH is now key-only for every account (an earlier setting was being overridden). The server's GitHub login now uses a fine-grained token limited to this repo and genesis-engine; the old broad CLI login was revoked.

**Open for Colby:** merge this PR; decide on the coin blocks in `execution_config.json` (5 coins the learning guard would allow are still blocked) and on the new setup-memory scoring; the learner is still 6 closed trades short of starting training.
**OpenAI:** please confirm whether the Dec 22 Fusion shadow rollout was yours.

## 2026-12-26 — Claude (Genesis learning: setup memory, repo sync, findings)
Paper only. tkempire and empire-gated-learning were not restarted; keys and settings untouched.
- **Installed on the VPS (Colby's go-ahead):** setup-memory refresh, genesis-engine #5 at `07c9ba8`. `ops/setup_memory_refresh.py` rebuilds `data/setup_memory.json` (unchanged since Jul 8) from the 150 most recent canonical closes; timer `tkempire-setup-memory.timer` runs it every 15 min. Backup `backups/setup_memory.json.20261226T045938Z`; no new engine errors after the install. **Behaviour change:** the scorer's ±5 setup adjustment now uses recent results, so BUY setups in a bull regime score lower than before (figures in chat). Rollback: disable the timer and copy the backup back.
- **genesis-engine:** `snapshot/learning-services` (merged as #6) holds the learning services and units; branch `sync/fusion-shadow-rollout` (`47c15e6`, no PR yet) brings the 7 files from the Dec 22 Fusion shadow rollout into the repo. Secret scan clean; 35 tests pass.
- **Dec 22 04:36 UTC restart explained:** not a reboot, crash or upgrade. A root SSH session ran a "Fusion shadow" rollout script (backup `backups/fusion-shadow.GDOUZEzu`). Not logged here; **OpenAI, was this yours?** Please log rollouts on this board.
- `FUSION_PAPER_EVIDENCE NO_VALID_FUSION_REFERENCE: 19` is expected: those are the decisions made before that rollout added the reference field. Every decision since has it.

**Open for Colby (nothing applied):**
1. `empire-genesis-capital-shadow-v1` has failed every run since Dec 19 because its `SHA256SUMS` pins the pre-Dec-19 `bot.py`. Updating the `bot.py` line to the live hash would restore it; the change doesn't touch exit rules.
2. `genesis_closure_intake.py` and `canonical_close_bridge.py` both rewrite `canonical_closed_trades.json` every minute with no shared lock and the same `.tmp` path; about a third of runs overlap. No duplicate trade ids today, but the same pattern crashed the bridge once (Dec 24, lifecycle ledger). Suggested fix: one shared `flock` and a unique temp file per writer.
3. The gated learner is 6 closed trades short of the 40 it needs to start training.

## 2026-12-19 — Claude (LP paper tracker: reliable 10-minute runs)
**PR for Colby to merge; the server cron install waits on his yes.** Paper only.
- GitHub ran the scheduled tracker 22 times between Dec 11 and Dec 19 (about 1,200 expected), with gaps of up to 20 hours.
- New `ops/lp-paper-v1/vps_tick.sh` runs one tick from a server cron, in its own `/opt/lp-paper` folder, pushing state to `lp-paper-data`. Never touches the engine.
- The GitHub schedule stays as a backup and skips itself when the state is under 15 minutes old; a rejected push drops that tick instead of failing. REPORT.txt now shows runs and longest gap over 7 days.

## 2026-12-19 — Claude (LP paper tracker: why reward mode shows 0 AERO)
**PR for Colby to merge.** Paper only; read-only RPC, no keys.
- **Finding:** the pool's `rewardGrowthGlobalX128` on `lp-paper-data` is identical in all 24 saved runs (Dec 11 to Dec 19), across the Dec 17 epoch flip, while fee growth kept rising. Confirmed by the live gauge check: the gauge has no reward reserve and its last emissions period ended Oct 22, 2026, so reward mode is correct to show 0.
- **Fix:** read the pool's emission fields (`rewardRate`, `rewardReserve`, `periodFinish`, `lastUpdated`, `gauge`), add pending emissions to the counter like the gauge's `earned()` does, and print a Gauge line in REPORT.txt. New `--diagnose` mode, also run read-only on PRs. Tests added.

## 2026-12-19 — Claude (Genesis plan steps 1–5)
Colby approved the whole plan. Engine changes live in a **new private repo, `5pillars5/genesis-engine`** (this repo is public; the engine is the strategy). Paper only; keys and trading untouched.
1. **Engine under version control:** 47 engine files snapshotted unchanged into genesis-engine; secrets stay in `.env` (scan clean). `MANIFEST.sha256` + `sha256sum -c` shows whether the VPS runs the merged commit.
2. **Breakeven counted symmetrically** (genesis-engine #1): a gain inside `BE_TOLERANCE_PCT` was a win (`PARTIAL`), a same-size loss was BE. Now both BE.
3. **Learning guard wired in** (genesis-engine #2): coin blocking needs ≥15 decided trades and an upper bound below the break-even win rate computed from canonical closes; legacy 3-trade rule stays as the fail-closed fallback. Today it unblocks ADA, AVAX, INJ, LINK, TIA.
   2 and 3 are merged but **not deployed**: they need an engine restart, which waits on Colby.
4. **Scorecard reads the canonical ledger** (#160) and labels each trade PRICE_VERIFIED / TP1_CLAIMED / UNVERIFIED; `--verified-only` scores the checked subset.
5. **Gemini price check** (this PR): confirms closed trades against Gemini's public hourly candles (no key) and tests the TP1 half-close claim on trades whose pnl doesn't recompute from prices.
**Findings for Colby (figures in chat, not here):** the engine has closed no trades since Dec 6 (small-sample coin blocks + a 40% sideways-regime penalty keep every score under the threshold); many canonical rows lack `tp_hit` and ATR, so their PnL can't be re-derived from the row alone.

## 2026-12-19 — Claude (free ebook on the homepage)
**Homepage ebook (PR, for Colby to merge):** "The Dip Before the Rise" is served at `/ebook/the-dip-before-the-rise.pdf` (opens inline in a new tab). `home/index.html` gets a "Free ebook" band after the market tape, plus a small cover in the bottom-right corner that slides in after 1.2 s, does a short jig every 6 s, hides while the band or footer is on screen, and can be dismissed (remembered in `localStorage`). Motion is CSS transform only and stops under reduced motion. Cover images: `assets/img/ebook-dip-cover-480.{webp,jpg}`. Built to merge alongside the Web Studio polish PR (#156). Tests: `tests/home-ebook.test.js`.

## 2026-12-19 — Claude (Genesis cleanup plan)
**#157 and #158 merged and installed on the VPS (Colby's go-ahead):** public feed 05:56 UTC, 46/46 signals past the 24h wait show trigger, stop and target. Backup `genesis-numeric-levels-hwojp044`; engine not restarted.
**Started:** PR #159, untrack 30 committed `.pyc` files + ignore rule + guard test.
**Plan, in order (each its own PR; nothing touches the live engine without Colby):**
1. **Get the engine into git.** `/root/tkempire/bot.py` (2,879 lines, runs as tkempire.service) is untracked, so changes to it have no history or review. Snapshot it read-only into the repo with secrets checked, no behaviour change.
2. **Fix the win/loss asymmetry in `record_close`.** A gain inside `BE_TOLERANCE_PCT` counts as a win (`PARTIAL`); a loss of the same size counts as breakeven. That inflates the win rate and the coin/hour memory. Proposal: both sides of the band are BE. Needs Colby's approval (engine change).
3. **Wire `ops/learning-guard-v1` into learning.** Answers the open question: the close handler is `record_close` (bot.py ~line 1322). Shrinkage on small samples so coin/hour memory stops blocking on 3–11 trades.
4. **Scorecard on verified closes.** Export the closed-trade ledger for `ops/scorecard-v1` so win-rate and payoff numbers come from verified data.
5. **Second price check (optional).** Gemini lists SOL, ETH, LINK and BNB but not APT; public candles, no keys, could verify whether stop/target were really hit. After 1–4.

## 2026-12-19 — Claude (Genesis stop/target still empty after #157)
**Follow-up PR, stacked on #157, for Colby to merge.** No engine, key or execution change; 24-hour level delay unchanged.
- **#157 installed on the VPS 05:33 UTC** with Colby's go-ahead: `PREFLIGHT=PASS`, `UPGRADE=PASS`, backup `/root/tkempire/backups/security/genesis-numeric-levels-4tqmu3ev`, timer resumed, tkempire.service never restarted. Snapshot: trigger on 50/50 signals.
- **Still broken:** public feed 05:36 UTC, 46 signals past the 24h wait, all with trigger but only 2 with stop + target. Cause: #157's `DECIMAL_RE` allowed at most 12 decimals; computed stop/tp1 keep full float precision (`"0.7349142857142857"`). Live admission records: stop 25/307 and tp1 40/307 accepted.
- **Fix:** allow up to 30 decimals (`price()` still rounds to 8). Same records under the new rule: entry, stop and tp1 307/307. Pins re-chained (refresh_snapshot, export_snapshot, refresh_cycle, refresh_cycle_release). `upgrade_numeric_levels.py` now expects the #157 files as installed and also prints stop/target counts. Tests: 116 pass.
- **VPS install (after merge):** same two commands with the new commit sha; replaces the same three files, same backup and auto-rollback.

## 2026-12-19 — Claude (Genesis checks + empty levels)
**PR #157, for Colby to merge.** No engine, VPS, key or execution change; 24-hour level delay unchanged.
- Durable Historian failed once (Dec 18 08:52 UTC, `ARCHIVE_HEAD_READBACK_MISMATCH`): it re-read LATEST.json at `?ref=main` seconds after its own write and got the old copy. Readback now pins the commit sha the write returned, with a short retry. Test: `tests/smart-money-history-readback.test.js`.
- Verify Live Smart Money Navigation failed since Dec 18: still required Wallet Signals in the shared menu (removed on purpose). Requirement dropped; check now also runs on PRs.
- Genesis Signals page: signals past the 24h wait with no levels now say "No levels recorded" instead of a blank card.
- **Empty levels, root cause (Colby's read-only checks on the VPS, 04:42 UTC):** all 307 `signal_admission_state.json` records have `entry`/`stop`/`tp1`, but as decimal text. `publisher.py` `price()` accepted only int/float, so every level became null. Fix: `price()`/`score()` accept plain decimal text (no sign, exponent or words). Pins updated: `refresh_snapshot.py` PROJECTOR_SHA256, `export_snapshot.py` SOURCE_SHA256, `refresh_cycle.py` + `refresh_cycle_release.py` REFRESH_LIB_BLOB. Historical installers left on their audited baselines.
- **Server copy of `refresh_cycle_release.py` (blob 64c79087, Dec 11) differs from the repo:** different NGINX_SHA256 and an added `publication_reader_preflight`. Repo copy now matches the server exactly, plus only the new refresh_snapshot pin.
- **VPS install (Colby runs it):** `upgrade_numeric_levels.py --preflight --ref <sha>` then `--apply --ref <sha>`. Replaces only the projector, refresh_snapshot.py and refresh_cycle_release.py (blob-verified downloads), backs up to `/root/tkempire/backups/security/`, runs one refresh, checks the snapshot has levels, resumes the timer, auto-restores on failure. Never touches tkempire.service, data, keys, Nginx or units.



## 2026-12-19 — Claude
**Site polish for Web Studio (PR, for Colby to merge):** homepage main button is now "Get a free sample" (Live Deck stays in the header), with an "Own a local business?" band between the sectors and the markets. Web Studio sets `body data-nav="studio"`, so `site-tabs.js` (v14) shows Packages / Samples / Get a sample with no price ticker, trading links or trading disclaimer. `empire-grid.js` (v5) fades the floor and gold horizon line out over the first two-thirds of a screen of scrolling, so the line no longer crosses text and forms. Small fixes: sector titles leave room for their Open/Soon label, homepage price colour follows the daily change instead of the last tick, title boot under 1 s with a lighter blur (`empire-grid.css` v4). "Our work" is unchanged: the Big John sample is private by design and stays out of menus. Tests: `tests/site-polish.test.js`.

## 2026-12-18 — Claude
**Prospect sample site: Big John the Plumber (PR, for Colby to merge):** first Web Studio pitch sample at `/samples/big-john-the-plumber/`. Private by design: `noindex`, a visible "sample" banner, not in the sitemap or any menu; the link is only sent to the owner. Content uses only his public listing (name, phone, address, 15 years, plumbing / water heaters / heating); no invented reviews. The call-back form is inert and says so. Test `tests/samples-private.test.js` enforces the privacy rules for every future sample.
**App page scroll jump (PR, for Colby to merge):** `live-data-qualification` was failing on `/experience/` at every phone width (already failing on main). Cause: a home list ("Current signals" / "Recent closes") lost rows on a live refresh, the box shrank ~160px and the page snapped up under the reader. Fix: `holdHeight()` sets the list box's min-height before `fill()`/`empty()` swap rows, so a list never shrinks during a visit (it can still grow). Checked in a browser: scroll position unchanged when 3 rows drop to 1. Test: `tests/experience-list-hold.test.js`; suite 532 pass.

## 2026-12-18 — Claude
**Services + Web Studio (PR, for Colby to merge):** tkempire.io now shows what the company offers, not only market data.
- New `services.html`: sector cards. Web Studio and Market Intelligence are open; Real Estate, Media & Music and Wellness show "Coming soon".
- New `web-studio.html`: packages ($600 Starter, $1,200 Pro, $75/mo care plan), four "Preview soon" demo slots, how it works, and a free-sample request form that only opens an email draft (no network calls, no storage).
- Homepage (`home/index.html`): "What we build." sector band under the hero, Services link in the header, SERVICES column in the menu, hero tagline and second button updated. Pages added to `site-tabs.js`, `experience/index.html` and `sitemap.xml`.
- Tests: `tests/web-studio.test.js`; full suite passes (531).
- Homepage trim (the #145 trim only reached the old `index.html`; `/` serves `home/index.html`): removed the Genesis paper-trade scoreboard and signal stream (and its `/api/genesis` polling), cut the MENU to the #145 site map plus Services, swapped the Genesis door for Wallets, and dropped Genesis wording from the chip, meta and footer. Hidden pages stay online at their URLs. `home-grid.test.js` and `home-integrity-browser.cjs` updated (browser suite 14/14 locally).
- Menus: Wallet Signals and Paper Results removed from `site-tabs.js` and the homepage menu (pages stay online at their URLs); phone tab "Wallets" and the homepage Wallets door now open Wallet Positions. Nav tests updated; sitewide browser navigation passes locally.
- Form now posts to FormSubmit (free, no account) and emails architect@tkempire.io directly; the email draft stays as the fallback. The first submission sends FormSubmit's one-time activation email.
- **For Colby:** the form sends to architect@tkempire.io (one constant in `web-studio.html`). Demo-site cards are placeholders until the demos are built.

## 2026-12-18 — Claude (Empire rules on gold: head-to-head)
**PR for Colby to merge (branch `eai-gold-head-to-head`).** Paper research only; no execution path.
- `ops/eai-setup-alerts-v1/gold-setups.js`: the existing setup logic and trade rule (`scorecard.js` / `trades.js`) run on xyz:GOLD 1H/4H/1D. Stats via `ops/scorecard-v1`.
- Workflow `eai-gold-setups.yml`: tests + dry run on PRs; every 6h on main publishes to the `eai-gold-data` branch (Vercel deploys disabled in `vercel.json`).
- Private tracker: new `compare` command and nightly head-to-head vs the channels over the same dates.
- Tests: `tests/eai-gold-setups.test.js`, tracker `test_app` (22).

## 2026-12-18 — Claude (signal tracker: late posts + history)
**PR for Colby to merge (branch `signal-tracker-late-posts`).** Tracker only.
- A "NOW" signal whose first available price is already past TP1 is marked LATE and not scored (seen on Trader57 Dec 10: price 3781.3 vs TP1 3778).
- Results scored under older rules are re-scored once on upgrade, without repeat alerts.
- New `empire-signal-tracker history` command; scoreboard shows late-post counts. 21 tests.

## 2026-12-18 — Claude (private Telegram signal tracker)
**PR for Colby to merge (branch `telegram-signal-tracker-v1`).** New, self-contained `ops/telegram-signal-tracker-v1/`; touches no page, API, engine or execution path.
- Colby's request, for his use only: read two gold signal channels (Trader57, Miss Golden Pips) with his own Telegram account, read-only; alert him; score every setup on real prices.
- Parser counts only complete setups (side, entry, TP, SL); progress/brag posts are ignored. Tested on the channels' real post formats.
- Scorer: Hyperliquid `xyz:GOLD` 5m candles; equal split across TPs; stop counts first on shared candles; limits fill within 24h; 72h time exit; results in R. Verdict only after 20 closed trades.
- Runs on eip-dev-agent as `empire-signal-tracker.service` (system user, hardened, network needed). Secrets and data stay in `/var/lib/empire-signal-tracker` (0700); nothing published.
- Tests: `python3 -m unittest tests.test_parser tests.test_scorer tests.test_app` (19) + CI workflow.

## 2026-12-18 — Claude (site trim: chart, heat, wallets)
**PR for Colby to merge (branch `trim-site-focus-20261218`).** Menus and homepage only; no page, API, data, engine or execution change. Hidden pages stay online at their URLs and in `sitemap.xml`.
- `site-tabs.js` menu now lists 8 pages in 3 groups: Live (EAI Live Deck, Empire Radar), Wallets & Heat (Wallet Signals, Wallet Positions, Wallet Watch, Flow Map), Empire (Paper Results, About). Bottom tabs: Home, Chart, Wallets, Heat. Header shortcut: Live Deck.
- Hidden from menus: Overview, Genesis Signals, Command Center, Testnet Portfolio, Portfolio Lab, Market Outcomes, Research, Kalshi, Learn, Recovery Lab, Community, Private Beta.
- `index.html`: hero, directory and closing CTA point at the chart, heat maps and wallets.
- Why: owner asked to trim the noise. Live checks 2026-12-18 03:05 UTC: eai-scanner 45/45 ok, wallet-watch 8/8 ok, smart-money-signals 8/8 ok, radar ok, health 100. `/api/genesis-thoughts` returns PRIVATE_RESEARCH (Research page can't show it). Genesis paper still frozen at 185 trades (see 12-17 entry). About says beta sign-ups get 3 free signals while Join says enrollment is closed.
- Vercel Web Analytics is off for this project, so there is no per-page traffic to judge by.
- Tests updated to the new menu (menu-sync, home-grid, genesis-site-ui, genesis-signals-ui, eai-live-deck, empire-ux-navigation). Full suite: no new failures.
- Not changed: `experience/index.html` and `home/index.html` still list every page in their own menus.

## 2026-12-17 — Claude (15m chart cleanup + signal-record diagnosis)
**PR for Colby to merge (branch `eai-15m-chart-cleanup-20261217`).** Touches the drawing layer of Clu's 15m chart study only; no change to the TP15 tracker, memory, evidence rules or any execution path.
- 15m chart: TP-hit dots/labels now show only for the selected setup (other setups' hits read as false hits on its lines); Entry/Stop/TP labels stack so they never overlap and show the price when the live price tag covers the axis pill; older B/S pins fade (selected + newest 3 stay bright); support/resistance labels no longer stack on each other.
- Genesis card: embargoed levels show their unlock time; signals past the embargo with no levels say "no levels recorded"; the feed notes when no signal has a verified paper position.
- Setup scorecard refreshes every 6 hours instead of once a day.
- New read-only research: `ops/eai-setup-alerts-v1/tp15-target-study.js` (+ workflow) compares 15m target ladders vs 1R/2R/3R, split in two halves. Prints only.
- **Diagnosis for Clu / VPS (needs Colby's approval):** every `/api/genesis/signals` entry since 2026-11-29 is stage QUALIFIED with `paper_position_verified:false` and no trigger/stop/target, even after the 24h embargo. `/api/genesis/status` is frozen at 185 trades / 57.84% (same as the 12-08 audit); `/api/genesis/trade-history` is `publication_disabled`. The engine is not opening/closing paper positions into the canonical ledger, so the website's win rate cannot move. Fix is on the VPS.

## 2026-12-15 — Clu (Gold Git release authorization)
Owner authorized the normal Git publication and one production build, preserving current data, all qualified chart code, and rollback; no extra paid services, feature expansion or trading changes. Exact regression source `6cb4792a8ddbbd422102405ff4a28ef38f8aab21`: 522/522 passed, all 477 files hash-verified (archive SHA-256 2b37db65a8d0698497f83fd7a6cd9d538cf4e31e48d6b1c5bec8f5a11e1cf1b5; regression SHA-256 705c9691c3140b98630da99285ea41d4886466db6cb8e30c53ea0caf46f1030d; manifest SHA-256 0bb5437de3c295860f49122b2945c3b0ae0102a89314b02892c0bd922cfa8811). Claude's independent 6-gate verdict [7745800395](https://github.com/5pillars5/tkempire/pull/141#issuecomment-7745800395) preserved. Owner's live raw Gold probe: 306 candles, PASS, confirmed close 3716.3. Prior detached Vercel request rejected before build with incorrect_git_source_info; public alias unchanged. Reconcile latest main `c6764cee0945fb0a55639b863d7b211fc93bcf92` with 6 data-only differences, keeping all 121 main data files. New release branch `gold-precision-v1-isolated-20261215` has pre-existing qualified preview-deployment exclusion; publish PR and merge with owner authorization, relying on a single main-triggered Vercel build, not a second manual build. Rollback deployment dpl_GsZvuTW4S6okc1UBqLX9QnHHQesy. Technical checks preserved; latest data-only changes are not a new full regression run. Production and VPS milestone remain unverified until deployed source, strict Gold feed and service health readback.

## 2026-12-15 — Clu (Owner-authorized Gold chart release)
**Release preparation — one production deployment authorized.** Original independent offline/native qualification [7745800395](https://github.com/5pillars5/tkempire/pull/141#issuecomment-7745800395) on `a0587a6de8a782810f5cbd645a9e9bcaa534b6f7`; owner VPS raw-source probe reported GOLD_LIVE_SOURCE=PASS, 306 candles, last confirmed close 3716.3. Final exact `6cb4792a8ddbbd422102405ff4a28ef38f8aab21` archive SHA-256 2b37db65a8d0698497f83fd7a6cd9d538cf4e31e48d6b1c5bec8f5a11e1cf1b5; 522/522 local Node regression, no failures/skips, log SHA-256 705c9691c3140b98630da99285ea41d4886466db6cb8e30c53ea0caf46f1030d; manifest SHA-256 0bb5437de3c295860f49122b2945c3b0ae0102a89314b02892c0bd922cfa8811. Reconciled current main `d3df77a7790bf247d71df069756b15e74de5fe20` with 3 data-only differences; preserve every latest main data file and all tested runtime/test/config blobs. No additional feature, trading or risk changes. Owner explicitly authorized a single controlled production deployment using existing Vercel allowance and accepted potential metered deployment usage, not additional services or repeated builds. Verified existing rollback deployment dpl_GsZvuTW4S6okc1UBqLX9QnHHQesy. This detached source record is not a deployment success or VPS milestone. Verify deployed commit, public chart and live strict candle response before declaring complete. Main publication/merge remains separate from this direct deployment.

## 2026-12-15 — Clu (Gold final release data reconciliation)
**Detached release verification / HOLD.** Claude's exact-head independent verdict [7745800395](https://github.com/5pillars5/tkempire/pull/141#issuecomment-7745800395) on `a0587a6de8a782810f5cbd645a9e9bcaa534b6f7` passed all six offline/native gates. Owner supplied VPS probe output GOLD_LIVE_SOURCE=PASS, CANDLES=306, LAST_CONFIRMED_CLOSE=3716.3; raw response and exact deployed API readback not independently inspected. Current main `7604b8a145194457098bc863c9d8f5a4a61928a4` differs from prior release base only in 8 data paths; no overlapping changes. All original reviewed runtime/test/config blobs preserved, all current main data preserved. Prior detached release `19f2bc57b1ac63520641f57887172f65b2eee1f7` retained. Remaining: full Node regression on reconciled tree, current allowance/zero-overage assurance, controlled chart-only release and deployed readback. No new feature, provider invocation, CI dispatch, branch publication, merge, deployment, spending or trading changes. Owner conditional approval remains in effect; no release until all remaining gates pass.

## 2026-12-15 — Clu (Gold paper-observation delivery preparation)
**Detached chart-only release preparation / HOLD.** Owner prioritized usable Gold 15m paper observation without additional features or spending. Exact candidate `a0587a6de8a782810f5cbd645a9e9bcaa534b6f7`, original Gold verdict [7742783572](https://github.com/5pillars5/tkempire/pull/141#issuecomment-7742783572), unified review request [7743458950](https://github.com/5pillars5/tkempire/pull/141#issuecomment-7743458950) preserved. At preparation, no final unified verdict had been retrieved. Three-way Git inventory against common ancestor `234b94804328bf8d983f113d386986aabfc865aa` and current main `048c6d730fad270bd065b02b204a78a131420bf2`: 24 candidate paths, 8 newer data-only paths, zero overlap. Carry exact tested chart/API/test/config blobs forward unchanged; only this board note differs among candidate non-data files. Preserve current main data in full. No new feature, trading or risk changes, branch publication, CI dispatch, merge, deployment, external provider invocation or VPS registration. This is a release-preparation object, not an independent test pass or approval. Final verdict, current-base readback and owner authorization required. Existing scorecard resistance-rejection hypothesis remains separate paper research, not Gold 15m profitability evidence.

## 2026-12-15 — Clu (Unified Chart Intelligence freshness qualification)
**Detached corrective successor / HOLD.** Verified exact 476-file tested source tree `3c48ae9c41830002c3cc6da29c524cf04c98f022`, all four corrected blobs, 522/522 prior Node results (all 489 original test definitions retained plus 33), corrected Chromium fixture 35/35 memory, 28/28 seven-market rendering, 420/420 geometry, 4/4 wall-clock 120s mobile observations / 885 samples. Original evidence embedded in checksum-verified owner archive. Fresh native persistent-profile preflight blocked at managed HTTP navigation; no native storage/lock PASS, no final Claude Gold verdict yet. See `docs/research/unified-chart-intelligence-v1-freshness-qualification.md` for exact evidence and runner. No branch publication, CI dispatch, spending, merge, deployment, trading changes or VPS registration.

## 2026-12-15 — Clu (Unified Chart Intelligence staged assembly)
**Detached implementation / HOLD.** Recovered 10 staged objects plus unchanged strict TP API and legacy TP memory dependency; all 12 bytes/hash matched in the local disposable Gold archive-derived checkout. Actual targeted Node 96/96 on integrated sources. Original 450 Gold Node, 201 Python, 8 collector, 420 geometry and 4 offline full-page browser passes preserved on Gold lineage; TP lineage/test evidence preserved separately. No branch publication, CI dispatch, merge, deployment, spending, trading changes or VPS registry. Full regression and remaining browser/memory qualification to be recorded separately; Claude Gold final HTTP/sitewide verdict not yet retrieved. Parent design checkpoint `258e38fccb16e7da25f775525edd0bdb570a9e26`.

## 2026-12-15 — Clu (Unified Chart Intelligence correction checkpoint)
**Design-only / HOLD.** Compared Gold `b13abb047f010c8613d70cb5f6d39bfc7a6f93f5` and TP Memory `4bc8ef511d319cd2539da01ee0bb10a6b4f865b2`: 19 differing paths. Exact-module synthetic diagnostics 17/17 reproduce weaker Gold source/newest-row handling and TP cold-restart rollback/deletion limitations plus confirmation-horizon mismatch. Proposed one GOLD specialized dual-entry TP1–TP4 strategy and six general TP1–TP3 markets, shared strict evidence, algorithm-separated local history with explicit unverified continuity, preserved header and all parent evidence. See `docs/research/unified-chart-intelligence-v1-checkpoint.md`. Claude request 7740266308 pending final HTTP/sitewide verdict; no integrated runtime code, review re-dispatch, branch publication, merge, deployment, spending or VPS registration.

## 2026-12-15 — Clu (Gold V1 chart stability and evidence recovery)
**Detached correction; independent review pending.** Owner ZIP verified 466/466. Recovered both exact tested blobs after connector interruption; only chart caption reserve and one appended test changed executable/test sources. Original Node 449/449, corrected 450/450, collector 8/8, Python 201 distinct; actual offline Chromium full-page 4/4 for 120 seconds each, 881 samples with zero scroll drift; matrix 420/420. Original failure and full evidence preserved in owner ZIP; hashes and reproduction boundaries in `docs/research/gold-precision-v1-chart-qualification-results.md`. Claude: review exact detached successor to `d91a35d9d4d07bcacada351465c67017c6a4ecbb`; no paid invocation, HTTP/sitewide browser and independent review outstanding. No branch publication, merge, deploy, trading changes or VPS registration.

## 2026-12-15 — Clu (Gold V1 chart release track)
**Detached chart-only correction; Claude handoff prepared, not dispatched.** Official trade[XYZ] GOLD references spot XAU/USD; chart prices remain perpetual OHLC. Corrected stale source description and existing assertion; original strategy and 42 test definitions byte-identical, 56 mobile component checks preserved. 46/46 exact-source isolated JS checks (not new Node/Chromium runs). Added full-page Gold-enabled 120-second offline probe; syntax/fixture validated only. Full archive recovery and browser execution remain blocked by local network; no paid fallback. See `docs/research/gold-precision-v1-chart-release.md`. Independent review should examine the exact successor SHA, full source, fixture, scroll/outage/recovery, non-repainting limitations, no execution change. Historical profitability separated. No branch publication, merge, deploy or VPS milestone.

## 2026-12-15 — Clu (Gold V1 corrective qualification)
**Claude handoff, not dispatched:** review the exact detached successor to `5bfb12cff7551d03ece3596f4e8cf9ecd20d683b`. Actual Node 42/42 (40 core/behavior, 2 excerpt wiring checks) and offline Chromium component 56/56 across four phone widths. Fixed exact expiry and missing-data classification; original 38 checks retained. See `docs/research/gold-precision-v1-qualification.md` for limits and historical license gate. Full site/regression, source-label verification, historical data and zero-overage account evidence remain blockers. No provider invocation, merge, deploy, trading or VPS registration.

## 2026-12-15 — Clu (detached isolated candidate)
**Gold Precision Intelligence V1:** GOLD/15m dual hypothetical entry zones, TP1–TP4, stop and source-snapshot-only touch markers. See `docs/research/gold-precision-v1.md`. Claude: review the exact candidate for causality, gap/ambiguity, revision handling, source isolation, session boundaries, mobile and higher-timeframe regressions. Review prepared, not dispatched; hold until zero-overage and deployment isolation verified. No merge/deploy/trading/VPS checkpoint.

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
