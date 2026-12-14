# Genesis Continuous Learning Integrity v2 (research only)

## Evidence and boundary

Operator evidence Dec 13 Central / Dec 14 UTC: scanner 950 zero-candidate audits after final recognized attempt; 10,429 logged evaluations below displayed threshold 58; five assets blocked by canonical memory across 698 scans. Raw canonical ledger 456 rows, 448 mapped in the supplied inventory, 8 unmapped; ledger SHA-256 9b723854c991be5be47adcf663b6412388323ac211b9000322964cd64f6adc71. Blocked assets ADA 2W/4L, AVAX 1W/4L, INJ 0W/5L, LINK 2W/4L, TIA 2W/5L. These are reported labels, not reconciled net fills. Online-learning status last updated Dec 6 02:40 UTC, BASELINE; initial GENESIS_TESTNET_AUTO=1 and EMPIRE_GATED_LEARNING=1, paper/live false. The online-learning code bypasses research scoring under testnet auto, and otherwise enforces same-direction baseline agreement. Effective live state is not inferred from initial process environment alone.

This branch adds a standalone, offline shadow research experiment. No production imports or integration, no automatic collection, no changes to risk, baseline, testnet, scanner, systemd, VPS, API or trading. Do not run it from the engine or on production as an activated service. No policy is emitted for execution. Branch deployment disabled.

## Experiment

Separate the original captured baseline action from independent momentum/reversal hypotheses. Fixed 15-asset hourly grid (decision hh:05 UTC), 12 contiguous closed hourly candles available at decision, direction from six-hour movement >=15 bps (or <=-15). Independent research can evaluate blocked assets and cases baseline abstained; no execution permission. Train chooses at most one of two fixed rules per asset or abstain, based only on positive aggregate modeled net return on training, minimum 30 trades across 10 days. Frozen original baseline source hashes and a separately approved actual runtime config SHA required; captured baseline action is an input, not reconstructed as proof of historical behavior. For all slots including abstentions, fixed 30-minute identical hypothetical bid/ask markout, entry quote after decision, conservative 16 bps roundtrip extra fee/slippage assumption, explicit nonnegative carry cost. These are research hypotheses, not verified production realized PnL. No modeled funding credits.

Preregister proposed plan before train start, UTC midnight boundaries, >=21 training days, >=1-day embargo, >=30 untouched holdout days. No overlapping within-asset position windows. Freeze plan hash and independently attest its timestamp and source pins. Stage train produces policy (research only); independent reviewer freezes its file hash BEFORE opening holdout. Holdout recomputes exact training policy and refuses a changed policy. All assets/slots required, no duplicate rows, missing outcomes cause HOLD not silent removal. Daily equal-sleeve additive bps; paired 3-day moving-block bootstrap 1,000 draws, deterministic, lower 2.5th percentile; daily drawdown proxy, trade expectancy, opportunity coverage. Candidate numerical gate requires positive absolute net, positive paired lower bound, minimum trades/days and drawdown no greater than baseline (1 bps tolerance floor). Blocked-asset results individually remain research-review-only, not unblock authority. Multiple asset comparisons are exploratory; no multiplicity-adjusted confirmatory inference. Fixed assumptions are proposed by author and need preregistration approval; no results from real data in this PR.

## Evidence contract and usage

Run on a separate offline research machine with explicit inputs copied by an authorized operator. Never commit private datasets, IDs, raw fills, or actual config to repository. CLI reads no defaults, no environment or secrets, rejects symlinks, duplicate JSON keys, file changes, missing hashes. Use sha256sum on approved local copies. All timestamps offset-aware ISO; decimal strings for prices/quantities/costs.

Plan keys: schema GENESIS_CONTINUOUS_LEARNING_V2; frozen_at, train_start, train_end, holdout_start, holdout_end; baseline_sources exactly core.PINNED_BASELINE; baseline_config_sha256. Training and holdout each JSON array of rows: asset, decision_at, baseline_known_at, baseline_action (NONE/BUY/SELL), baseline_config_sha256; candles array of 12 {end,known_at,close}; entry and exit {at,known_at,bid,ask}; carry_buy_bps, carry_sell_bps, carry_known_at. Independently attest receipt timestamps, quote coverage, baseline all-decision capture, cost schedule and hashes; SHA matching alone proves byte identity, not truth, provenance or preregistration. No current data meets this contract yet. Train and holdout have distinct approved input hashes.

Accounting stage consumes canonical array (exact ID field explicitly selected), and normalized accounting array with exact trade_id, asset, side, currency, kind REALIZED/PAPER_MODELLED, entry_fills/exit_fills {fill_id,at,quantity,price,fee_quote}, funding_quote (signed cashflow) and funding_evidence_id, closed_at. Canonical row must have explicit opened_at, closed_at, quote_currency, side/direction. Supports fully closed noninterleaved fill rounds; rejects partial/unmatched/ambiguous, reused fill/funding IDs, unit mismatch, missing fees and times. Label from exact net proceeds after fees and signed funding; BE distinct. Report raw inventory and matched net label counts, no raw IDs/amounts. Matched arithmetic is not independently verified provenance. Never infer fills for paper records or mix modeled/realized outcomes. No writeback.

Example (paths and hashes supplied by operator):
```
python3 -B cli.py accounting --ledger ledger.json --ledger-sha256 HASH --accounting fills.json --accounting-sha256 HASH --id-field trade_id
python3 -B cli.py train --plan plan.json --plan-sha256 HASH --training train.json --training-sha256 HASH
# Separately save/review/freeze training result offline, then:
python3 -B cli.py holdout --plan plan.json --plan-sha256 HASH --training train.json --training-sha256 HASH --policy frozen.json --policy-sha256 HASH --holdout holdout.json --holdout-sha256 HASH
```

CI synthetic only: `python3 -B -m unittest discover -s research/genesis_learning_v2 -p 'test_*.py' -v`. Full-grid example is artificial, never evidence of strategy profitability.

## Release gates

Code tests -> Claude exact-head independent review -> authorized normalized evidence export/schema review -> preregistration and separate training freeze -> independent holdout evidence -> review of modeled results and verified realized accounting separately. No production activation, merge, deployment, scanner restart, risk adjustment, trading or VPS milestone. Current real-data verdict DATA_NOT_QUALIFIED.
