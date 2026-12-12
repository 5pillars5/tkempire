# Genesis Auction Intelligence v1: qualification audit (Claude)

> **Update 2026-12-11 (Colby approved fixes and collector code):** F1-F6 are fixed and their tests are now ordinary acceptance tests (54 tests pass, no expected failures). The research trade collector and point-in-time loader exist as code (`collector/`, `archive.py`) and are tested offline and end to end; nothing is installed or running. Blocker 1 (trade archive) clears only once the collector actually runs and accumulates attested hours, which needs its own approval. Blockers 2 and 3 (baseline and outcome ledgers) are unchanged. **The verdict below therefore stands.**

**Verdict: DATA_NOT_QUALIFIED.** The algorithm passes its fixtures and the extended adversarial suite, but neither input the README requires exists in a qualifiable form. No outcome comparison was run. No result, expectancy or alignment figure is reported, because none could be computed without inferring or inventing data.

- Audited revision: `0c7f306d71dbe036d37c68c025410d0d5ec02e05` (PR #116, draft)
- Audit date: 2026-12-11 (America/Chicago)
- Scope: read-only review, offline tests, and repository and public-endpoint evidence. No VPS access, credentials, private ledgers, engine imports or production changes were used.

## 1. Code audit of `auction.py`

The implementation matches the README on these points:
- Exact decimal arithmetic.
- Base-size volume, not candle distribution.
- Trade identity and replay de-duplication.
- Conflicting duplicates rejected.
- Coverage attestation required, and it must be known by the cutoff.
- Gap rejection.
- Late-arriving trades excluded.
- Half-open value area: lower-price POC tie break, lower-neighbour expansion tie break, at least 70%.
- Four frozen windows tied to the first confirmation bar.
- Acceptance needs two closes; rejection is wick-and-return; both-sided is ambiguous.
- POC migration only on comparable non-overlapping windows.
- Shadow records cannot change baseline decisions.
- The holdout keeps unresolved and missing-profile rows explicit.

Findings. Each is pinned by an `expectedFailure` test in `test_adversarial.py`.

| ID | Severity | Finding | Why it matters |
|---|---|---|---|
| F1 | Medium | One trade whose receive time is 1 ms before exchange time makes the whole profile `Unqualified`. | Normal NTP skew between collector and venue would abstain on most windows. The README asks to record skew; a declared tolerance, or excluding and counting skewed rows, is needed. |
| F2 | Medium | Identity includes `event_ms`, so the same `tid` reported with timestamps 1 ms apart is counted twice. | A live socket plus an archive backfill can disagree on time precision and silently inflate volume. The same `tid` with a different time should be a conflict. |
| F3 | Low | Confirmation bars are not required to be hour-aligned (a bar starting at :30 is accepted). | Misaligned bars would not match the 1h scanner cadence that defines the freeze time. |
| F4 | Low | `evaluate_holdout` rejects JSON numbers (`net_bps` as float). | Any real JSON ledger fails, unless the loader parses numbers losslessly (`parse_float=Decimal`). This must be a documented loader step, not a silent cast. |
| F5 | Medium | The holdout report has counts, sums and means only. | Clu's priorities (drawdown, out-of-sample uncertainty) and README step 4 (time-block bootstrap) are not reportable yet. |
| F6 | Medium | No preregistered, frozen per-instrument bin width selected from training data. | Nothing in code prevents picking the bin width after seeing holdout results. The sensitivity test shows that the POC and the value-area span move with bin width. |

No defect was found that would leak future data into a frozen profile or alter a baseline decision.

## 2. Tests

```
python3 -m unittest discover -s research/genesis_auction_v1 -p 'test_*.py' -v
Ran 41 tests  OK (expected failures=6)
```

- **Clu's fixtures:** 14/14 pass. CI `research-fixtures` passed on `0c7f306`.
- **`test_adversarial.py`:** 27 tests. 21 pass and 6 are expected failures (F1–F6); each of the six fails for exactly its stated reason, verified by running it without the marker.
- **Coverage of the 21 passing tests:**
  - reconnect gaps, including half-open edges;
  - unverified coverage, coverage that ends early, and attestations known late;
  - latency at the exact cutoff millisecond;
  - empty windows;
  - NaN, negative, float and boolean inputs;
  - volume conservation and the 70% value area over 25 seeds;
  - input-order and replay invariance;
  - bin-width sensitivity;
  - outlier price range and 20,000 trades in one bin (memory bounds);
  - UTC midnight boundaries;
  - look-ahead profiles, bars received after the decision, and a close exactly at VAH;
  - holdout window and unresolved-outcome accounting.

## 3. Trade-level data completeness

**There is no trade-level archive in this system.**
- No code in the repository subscribes to Hyperliquid `trades`. The site stream and the stream probe subscribe only to `allMids` and `candle` (`assets/js/eai-stream.js`, `ops/eai-stream-probe/probe.js`). `ops/eai-setup-alerts-v1/trades.js` holds simulated chart-setup trades, not market trades.
- There is no collector output with `tid`, receipt time or completeness manifest in `data/` or `ops/`. The candle API is not sufficient, as the README already states.
- The VPS collectors were not inspected: this audit has no VPS access and the directive does not authorize it. Whether anything on the VPS records trades is **unknown**, not assumed.

**Public history exists but cannot satisfy the point-in-time rules.**
- Hyperliquid publishes fills to requester-pays S3 (`hl-mainnet-node-data`: `node_trades` from 2025-03-22, `node_fills` from 2025-05-25, `node_fills_by_block` from 2025-07-27). Hyperliquid states that archive data may be missing or late.
- Using it needs AWS credentials and transfer payment, which are not available or authorized here.
- Node fills are per-account: each trade appears once per side, so it must be de-duplicated by `tid`, and wallet addresses must be dropped.
- **Decisive:** a retroactive archive has no collector `received_ms` and no coverage attestation `known_ms` from before each decision. Under the prototype's own rules (`received_ms <= cutoff`, `known_ms <= cutoff`), historical replay from a later download is **not** point-in-time. It could only qualify under a separately preregistered archive-availability policy, which would be a methodology change for Clu and Colby to decide, not something to assume here.

## 4. Baseline decision and outcome ledgers

The read-only public audit of production (CI `public-readonly-audit`, 2026-12-11 20:44 UTC) shows:

| Endpoint | Result |
|---|---|
| `/api/genesis/trade-history` | HTTP 503 `publication_disabled` |
| `/api/genesis/closed-trades` | HTTP 503 `publication_disabled` |
| `/api/genesis/status` | Aggregate only: 185 paper trades, 107 wins, 78 losses. No per-trade rows or decision IDs. |
| `/api/genesis/signals` | A rolling window of the 50 latest signals, with no completeness manifest. Closed rows carry P&L in `PAPER_UNITS` / `SIMULATED_USDC`, not net bps after fees, slippage and funding. |

- `data/public_signal_archive.json` is a legacy June–July 2026 set of 139 records, labelled "not independently audited", with only date, asset, side and outcome. It is not usable.
- The verified closed-paper ledger is private on the VPS (`HISTORY_RELEASE.md`). Its contract records P&L as `LEDGER_UNIT_UNVERIFIED`, with no fees and no quantity.
- **So no source provides matched decision IDs with verified realized net returns in bps after costs.** Paper trades have no real fills; any cost figure would be a model, not a verified realized cost.

## 5. Blockers to qualification (all must clear)

1. **Trade archive.** There is no forward collector capturing Hyperliquid `trades`, with `tid`, exchange time, receipt time, reconnect and gap log, and signed coverage attestations. Historical S3 data cannot serve as point-in-time evidence without a separately approved availability policy.
2. **Baseline ledger.** There is no accessible, immutable Genesis decision ledger with stable decision IDs covering every baseline decision (including rejected and unresolved ones), and the decision times of the 1h confirmation bars.
3. **Outcome ledger.** There are no verified realized net returns in bps after fees, slippage and funding. The P&L unit is explicitly unverified, and paper trades have no real costs.
4. **Holdout capability.** Code needs F5 (drawdown, time-block bootstrap) and F6 (frozen bin widths) before any holdout run.
5. **Code robustness.** F1 and F2 should be resolved before collecting real data, or real-world skew and duplicates will cause abstentions or inflated volume.

## 6. Preregistration template (to fill and freeze before any holdout; no values chosen here)

- Instruments, and for each one a bin width with its training-interval source and the date frozen.
- Selection interval and chronological holdout interval, as UTC ms, with no overlap and no random splits.
- Cost model per instrument: fees, slippage and funding, labelled as modelled or verified.
- Minimum sample per group (aligned, opposed, neutral) and minimum regime coverage, declared in advance.
- Coverage rule: abstain on any unattested or gapped window, and report the abstention count.
- Metrics: net expectancy in bps after costs (the headline), false-signal rate, coverage, max drawdown in cumulative bps, and a 95% time-block bootstrap interval with the block length declared.
- Stop rule: report whatever the holdout shows. No refitting after the holdout is opened.

## 7. Recommended next steps (each needs Colby's approval)

1. **Forward trade collector:** read-only, research-only, writing `tid`, exchange time, receipt time, and reconnect and gap logs, plus hourly coverage attestations. This is the only route to point-in-time-qualified evidence.
2. **Verified baseline export:** an immutable export of the Genesis decision and outcome ledger with stable decision IDs and a declared P&L unit, through the already-designed guarded history release.
3. **Code fixes for F1–F6:** Clu's to implement; the expected-failure tests become the acceptance tests.
4. **Holdout:** after roughly 60–90 days of collected data, freeze the preregistration and only then run the holdout.

Nothing in this audit changes production, the VPS, thresholds, weights or execution.
