# Empire LP paper v1.1 — isolated accounting integrity (DRAFT)

This directory is **shadow research only**. It does not replace v1, change
Genesis, start a service, modify the scheduled tracker or write to the
lp-paper-data branch. There are no keys, signing, transaction calls, deployment
steps or automatic collection jobs. The existing $1,000 per mode, +/-1.5%
range (rounded outward to actual spacing), 6-hour out-of-range re-center,
weekly compounding, and 3.9% USDC scenario baseline are retained.

## Frozen legacy evidence

The original data head at audit was
[ea0261d4690555eaf3b32d695e50d28659449461](https://github.com/5pillars5/tkempire/tree/ea0261d4690555eaf3b32d695e50d28659449461).
All four December 11–12 UTC snapshots, logs, report and original creation
timestamp remain on their original branch. Zero recorded AERO does not mean
verified zero emissions. Reward position $1,000.2946599838606 was underlying
appreciation, fee position $1,000.3945925901259 included $0.09993260626525703
recorded fees. There were 30.8003 hours and two gaps of 979.69 and 861.64
minutes. Legacy observations receive no verified-day credit absent a validated
reconstruction; no guessed backfill or destructive migration.

## Model and limitations

The collector reads finalized Base blocks and pins every contract call to the
same block. It records block hash, raw fee/reward counters, pool and gauge
rate/reserve/epoch/last update, real active and staked liquidity, gauge alive
status, penalty configuration, token identities/units, raw price sqrt and raw
event logs. It checks canonical log block hashes. It records code fingerprints
including canonical minimal-proxy implementation hashes when recognized.
Failed observations get separate failure records, not zero values. AERO quote
failure does not erase quantities. Append-only files use atomic no-replace
publication; replay is pure and deterministic. The collector is an explicit CLI,
not scheduled, and is not executed by CI.

Reference protocol source:
- [Gauge earned and pending growth](https://github.com/aerodrome-finance/slipstream/blob/main/contracts/gauge/CLGauge.sol#L116-L148)
- [Pool reward updates and reserve cap](https://github.com/aerodrome-finance/slipstream/blob/main/contracts/core/CLPool.sol#L913-L965)
- [Pool fee calculation](https://github.com/aerodrome-finance/slipstream/blob/main/contracts/core/CLPool.sol#L967-L1019)

The pending growth expression uses the contract's reserve cap (not an invented
APY), and the supported stable-stake interval allocates actual distributed
emissions to virtual L/(real staked L + virtual L). Pending and stored growth
are reconciled together to avoid double counting. Fee growth uses total active
liquidity dilution within the supported stable path; it is a counterfactual
estimate and not an on-chain NFT claim. Token holdings are marked in USDC, not
an independent USD oracle. AERO is marked using the configured AERO/USDC pool
spot price; it is not an executable quote.

**Conservative path subset:** the initial implementation credits only bounded
intervals (<=15 minutes) with complete pool/gauge/factory/voter event logs,
consistent ancestry, stable tick/liquidity/epoch/policy, same-tick swaps,
reconciled counters, and supported events. Tick changes, mint/burn, gauge
deposit/withdraw, epoch transitions, unknown logs, no-stake counterfactual
emissions and missing intervals are explicitly UNKNOWN. No assumed time in
range, synthetic fills, or retroactive re-centers across them. This can make
qualification impractical until full event replay is implemented. It is a
deliberate fail-closed limitation, not a claim of exact historical virtual-NFT
accrual for all paths. Uninitialized virtual boundaries and all intra-swap tick
crossings require independently qualified full replay. Code fingerprints and
ABI checks do not by themselves prove the deployed source matches the reference,
nor do RPC logs prove completeness against a dishonest provider.

Ledger separates principal appreciation, known accrual-time booked income,
unpriced quantities, deferred valuation, token price changes, realized
conversions, charged costs and prospective liquidation cost. Every known
valuation reconciles to capital plus appreciation/income/valuation less costs.
Each mode has its own position and token ledger. Fee and AERO modes are
exclusive. Entry starts in USDC. Costs are assumptions, not actual receipts:
5 bps swap + 5 bps slippage on modeled exchanged notional and $0.05 per modeled
action. Entry, re-center, compounding, AERO conversion, early claim penalty and
exit are included; actual gas, slippage, routing, fees, staking rules, and
USDC peg must be reviewed before qualification. The 3.9% rate is an assumption,
not a verified current Coinbase entitlement. An equivalent starting-token
buy-and-hold benchmark is also reported.

## Explicit offline test and read-only use (not authorized for deployment)

    python3 tests/lp_paper_integrity_test.py -v
    python3 tests/lp_paper_test.py -v

Optional collection for a reviewer in a separate scratch directory only,
after separately approving the source/RPC and scope:

    python3 -m pip install 'web3>=7,<8'
    python3 ops/lp-paper-v1.1/collect.py --evidence-dir /tmp/lp-integrity-evidence
    python3 ops/lp-paper-v1.1/lp_integrity.py --evidence-dir /tmp/lp-integrity-evidence

Use a verified historical block with --block, or omit for finalized. No legacy
path may be used. Replay takes an optional --profile JSON with exact identity
fields from the first snapshot, reviewed_source (independent source/bytecode
review reference), and cost_assumptions (string values for all three settings).
There is intentionally no shipped approved profile. A profile is a review
input, not an authorization or a cryptographic proof. An external reviewer
must establish authenticity, source matching, provider coverage and costs.

## Original gate, unchanged numerically

At least 30 days of evidence; better mode >= 2 x 3.9% annualized net total
return, in-range lower bound >=80%, no sampled rolling 7-day decline >1%.
This implementation additionally requires continuous supported coverage,
reviewed identity/cost profile and no missing NAV. Missing legacy coverage
cannot be counted. Net liquidation valuation includes modeled entry/exit costs.
A result can at most be ELIGIBLE_FOR_INDEPENDENT_REVIEW. Global qualification
is always HOLD, live_authority always false; user approval remains mandatory.
No production integration is proposed by this draft.

Independent review requested: verify deployed pool/gauge implementation,
event signatures and policy coverage; run offline tests; verify source and
cost assumptions; reconstruct historical blocks if available; qualify full
event replay before any production consideration. Do not merge, deploy,
register a VPS milestone, or submit transactions.
