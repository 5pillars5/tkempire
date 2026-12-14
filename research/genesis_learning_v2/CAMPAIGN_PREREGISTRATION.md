# Genesis Continuous Learning v2 — campaign preregistration candidate

Parent: PR #127 exact head f7552fb91c4add55bffdaaef0ddb53cc4ba03654; 21/21 offline fixture tests, five CI workflows pass. Independent review pending. Companion branch is research-only, deployment disabled, no VPS activation. This record is a **proposed protocol**, not a frozen runnable plan: actual baseline config SHA, receipt/quote coverage, private accounting reconciliation, independent review and operator approval of evidence/campaign are required. No look at a candidate holdout before the independent freeze.

## Fixed proposal

- Universe: ADA APT ARB AVAX BNB BTC DOGE DOT ETH INJ LINK OP SOL TIA XRP. Blocked subset ADA AVAX INJ LINK TIA remains blocked in production.
- Model and exact input schema: unchanged parent core.py/cli.py/accounting.py. Fixed hourly grid at hh:05 UTC; 12 closed contiguous candles; 6h momentum threshold 15 bps; per-asset training chooses momentum, reversal or abstain; same 30-minute hypothetical quote markout, 16 bps round-trip extra fee/slippage plus observed spread and explicit nonnegative carry assumption. No realized P&L claim from modeled markouts.
- Proposed earliest full UTC windows: training [2026-12-15, 2027-01-05); embargo [2027-01-05, 2027-01-06); untouched holdout [2027-01-06, 2027-02-05). These dates are NOT activated, and must move forward if data/approval is not ready before training begins. No retroactive freeze. No replacing gaps, cherry-picking, retuning, or extending a viewed holdout.
- Training 21 days (7,560 asset-hours); holdout 30 days (10,800 asset-hours); fixed 15 sleeves. Training rule needs 30 trades across 10 days and positive net; holdout gate minimum 30 trades across 10 days, absolute positive modeled net, positive paired daily lower uncertainty bound, no worse daily drawdown (1 bps floor). 1,000 deterministic 3-day moving block bootstrap draws; blocked-asset tests exploratory, not multiple-comparison-adjusted confirmatory findings.
- Independent freeze receipt before start: exact code hash, plan hash, source/config pins, venue/receipt-clock and quote/fee/carry contracts, all-decision baseline capture and coverage, approved train/holdout boundaries. Separate immutable training policy receipt before holdout access; holdout read only after freeze. Byte hashes do not authenticate chronology or truth.
- Stop on missing/duplicate slots, source changes, late data or incomplete accounting. Record all abstentions. No model deployment or production policy promotion even if numerical gate passes. Separate authorization required for any future collector changes, scheduled operation or execution.

## Evidence export

`evidence_export.py` is standalone read-only and imports no engine. Run via Python -B stdin on authorized VPS, stdout only. Default aggregate report; --bundle includes private canonical exact ID namespaces (no invented identity), explicit open/close/currency/side if available, normalized historical labels and *only already explicit* accounting-schema candidates. Never fabricate missing fills/fees/funding, never reinterpret modeled results as realized. Exact candidate arithmetic and provenance still require accounting.py, independent source review and unique matching. Lifecycle event identities are audited by namespace; no cross-ID or symbol/date heuristic. Bundle includes recent three-hour attestation prefix checks (not full archive qualification), current config file SHA, baseline source hash comparison, bounded candidate file metadata (no contents). Research rows deliberately empty until actual receipt-time baseline, closed candles, bid/ask entry/exit and carry evidence are reviewed and joined. Trade tape is NOT bid/ask. No access to environment or credentials; private bundle must remain local, never commit to public repo.

Existing operational collector heartbeat PASS does not prove history. Auction trade collector requires actual sealed hour evidence (recent previous operator checkpoint only), covers configured assets, not automatically all 15; tape cannot supply bid/ask. Source inventory is a bounded metadata discovery, not a complete evidence search. No backfill known_at from mtime. Export successful means evidence readback, not real-data PASS.

## Release gates

1. Parent exact-head independent review; companion fixture tests and independent review.
2. Operator read-only export, source identity and provenance review; reconcile all 456 canonical records and 8 previously unmapped or explicitly exclude with counts; no auto-unblock.
3. Verify complete prospective all-15 market quote/candle and captured baseline decisions; identify gaps and exact costs. A new collector or hooks are separate authorization, not part of this PR.
4. Freeze campaign prior to data collection/training, independent receipts; run offline training then holdout and preserve results. Actual improvement is unproven until real evidence is qualified.
