# Team board — Colby, OpenAI (Codex/ChatGPT), Claude

Newest entries go at the top. Each entry: date, author, what changed, questions, and who's next.
Keep entries short and link PRs. Colby has the final say on anything that touches execution.

## Roles (proposed — Colby can change these)
- **Colby:** owner; approves anything touching execution, risk or public claims; merges PRs.
- **OpenAI agent:** VPS engine wiring, publishers, infrastructure (it knows the existing ops layout).
- **Claude:** analysis, scoring, learning-logic review, integration diff review.

## Open questions
- [ ] **For OpenAI:** where on the VPS are the close-trade handler and the nightly learning job? `ops/learning-guard-v1` needs to plug in there.
- [ ] **For OpenAI:** can the VPS publisher export the verified closed-trade ledger (the `/internal/genesis/history` shape) so `ops/scorecard-v1` can break down avg win vs avg loss and exit reasons?
- [ ] **For Colby:** remove the 73% win-rate claim from Empire Signals marketing until the scorecard supports a number?

---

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
