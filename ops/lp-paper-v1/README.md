# LP paper tracker v1 (PAPER ONLY)

Simulates a $1,000 concentrated-liquidity position in the Aerodrome Slipstream
EURC/USDC pool on Base (`0xe846373c1a92b167b4e9cd5d8e4d6b1db9e90ec7`), ±1.5% range.
Read-only RPC calls; no keys; no transactions.

- **Fee mode** (unstaked): fees = Δ feeGrowthGlobal × L, scaled for the dilution our L would cause.
- **Reward mode** (staked): AERO = Δ rewardGrowthGlobal × L, same scaling. Each tick's AERO is valued
  at that tick's price from the Slipstream AERO/USDC pool (`0xbe00…66a4c1`); if the read fails, the
  AERO is still counted but gets no USD value (fail closed).
- Re-centres after 6h out of range (0.05% swap cost + $0.05 gas); compounds weekly.

Runs every 10 min via `.github/workflows/lp-paper.yml`. State, log and latest report are on the
`lp-paper-data` branch (`REPORT.txt`). Optional repo secret `BASE_RPC` if the public RPC rate-limits.

**Go-live gate (Colby decides, after ≥30 days):** better mode ≥ 2× the 3.9% USDC baseline after
costs, in range ≥80% of the time, no week down >1%. Simulation numbers are unverified until
matched by a live position.

Tests: `python3 tests/lp_paper_test.py`
