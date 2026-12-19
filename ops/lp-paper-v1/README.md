# LP paper tracker v1 (PAPER ONLY)

Simulates a $1,000 concentrated-liquidity position in the Aerodrome Slipstream
EURC/USDC pool on Base (`0xe846373c1a92b167b4e9cd5d8e4d6b1db9e90ec7`), ±1.5% range.
Read-only RPC calls; no keys; no transactions.

- **Fee mode** (unstaked): fees = Δ feeGrowthGlobal × L, scaled for the dilution our L would cause.
- **Reward mode** (staked): AERO = Δ rewardGrowthGlobal × L, same scaling. Each tick's AERO is valued
  at that tick's price from the Slipstream AERO/USDC pool (`0xbe00…66a4c1`); if the read fails, the
  AERO is still counted but gets no USD value (fail closed).
- **Reward counter:** the pool only writes `rewardGrowthGlobalX128` when it is touched (stake/unstake,
  tick cross, weekly notify), so each tick adds the emissions since `lastUpdated` the way the gauge's
  `earned()` does (`rewardRate × elapsed`, capped at `rewardReserve`, over `stakedLiquidity`).
  The report prints a **Gauge** line: AERO/day to stakers, or that the pool is getting no emissions.
  `python3 lp_paper.py --diagnose` reads the gauge state once and writes nothing; it also runs on PRs.
- Re-centres after 6h out of range (0.05% swap cost + $0.05 gas); compounds weekly.

**Runs:** every 10 min from a server cron with `vps_tick.sh` (install steps at the top of that file).
GitHub's scheduler dropped most 10-minute runs (22 of ~1,200 between Dec 11 and Dec 19), and with
gaps of hours a quick move out of range and back is missed. `.github/workflows/lp-paper.yml` keeps its
schedule as a backup and skips itself when the state is under 15 minutes old; if both write at once,
the second push is dropped and the next tick covers the gap. The report shows runs and the longest
gap over the last 7 days. State, log and latest report are on the
`lp-paper-data` branch (`REPORT.txt`). Optional repo secret `BASE_RPC` if the public RPC rate-limits.

**Go-live gate (Colby decides, after ≥30 days):** better mode ≥ 2× the 3.9% USDC baseline after
costs, in range ≥80% of the time, no week down >1%. Simulation numbers are unverified until
matched by a live position.

Tests: `python3 tests/lp_paper_test.py`
