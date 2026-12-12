# Genesis Auction Intelligence v1 — isolated research

Status: RESEARCH_ONLY / MARKET_DATA_AND_BASELINE_QUALIFICATION_PENDING.
Authorized by Colby on 2026-12-11. No engine import, runtime hooks, orders, confidence/weight changes, publication, VPS installation, scheduler, service, or production deployment. This directory is a pure offline prototype; the CI job uses synthetic fixtures.

## Method

Use Hyperliquid public trades, NOT mids, order-book sizes, candles or wallet-specific fills. The official [WebSocket subscriptions documentation](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket/subscriptions) specifies coin, time, tid, px, sz. Normalize market identity (venue and instrument), exchange time, collector receive time, tid, price and executed base size. Drop wallet identifiers. Trade identity is (venue, instrument, block time, tid). Record reconnects and unresolved gaps; reconcile counts/volume against venue data where available. No inference of complete history from observed ticks or healthy collector status.

Use a fixed, preregistered per-instrument decimal bin width selected from the training interval only; no cross-asset or cross-venue pooling. POC is midpoint of the maximum-volume bin (lower-price tie break). Expand adjacent bins from the POC, favoring the larger neighboring volume (lower-price tie break), until reaching at least 70% of total executed base size. VAL is the inclusive lower edge, VAH exclusive upper edge. Record actual coverage, not a claim of exact 70%. Reject empty windows, unresolved gaps, conflicting duplicates, nonfinite/invalid values and unverified coverage. Bins are an explicitly chosen representation; these boundaries are not exchange order-book levels.

Profiles freeze at the start of the first of two consecutive closed 1-hour confirmation bars (consistent with the current scanner cadence). Build rolling 24h, previous UTC day, rolling 7d, and immediately preceding nonoverlapping 24h profiles. All source trades and coverage attestations must be available at freeze time. Acceptance requires two closes outside the same boundary; rejection is a wick beyond a boundary and close back inside; both-sided rejection is ambiguous. POC migration compares comparable nonoverlapping 24h windows. Record descriptive tags across all three reference horizons and baseline decision identity, not new scores. The rolling 24h label defines the diagnostic alignment; session and seven-day labels are recorded independently, not combined into a score. Missing coverage means abstention, not a bearish or bullish vote.

## Claude handoff and qualification gates

1. Inspect actual read-only collector evidence and current Genesis pattern/shadow interfaces; determine if trade-level archive with receipt times and completeness manifests exists. The site candle API is not sufficient. Do not assume the existing Hyperliquid collector captures trades. No access to keys or private orders.
2. Reproduce fixture tests; extend adversarial coverage (reconnect gaps, data latency, clock skew, incomplete windows, volume conservation, input order, UTC boundaries, tick/bin-size sensitivity, memory bounds). If any data cannot be reconstructed point-in-time, mark NOT_QUALIFIED. Keep all changes under research directory and PR-only CI.
3. Design isolated offline replay from immutable, verified baseline decision and outcome ledgers. No live hooks or VPS changes. Freeze algorithm, bins, sessions, costs, coverage and evaluation rules before chronological holdout; retain all baseline signals including those without profile evidence and unresolved trades. Separate selection from holdout; no label leakage, random time splits, or fitting on test results.
4. Use matched baseline decision IDs and verified realized net returns in bps (fees, slippage, funding as applicable). Report baseline-all, covered baseline, aligned/opposed/neutral subgroup counts, expectancy, win/loss/breakeven and missing coverage. Only observational comparisons; not an alternative strategy P&L. For any future alternative strategy, require independently modeled fills, matching cost and risk assumptions, out-of-sample net expectancy, drawdown and uncertainty (time-block bootstrap), sample-size and regime coverage predeclared. Rejected baseline signals have no realized outcome; cannot infer returns from missing labels. No performance claim on synthetic tests.
5. Return exact SHA, test logs, data provenance/coverage, frozen selection and holdout boundaries, qualified outcome counts and results. If inputs unavailable, return DATA_NOT_QUALIFIED with exact blockers. Do not relax thresholds or optimize strategy to manufacture a result.

## Run deterministic tests (offline)

`python3 -m unittest discover -s research/genesis_auction_v1 -p 'test_*.py' -v`

No automatic live collection or model promotion. No merge or production deployment pending Colby's separate approval and Clu's independent review.
