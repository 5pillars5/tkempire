# CDN capacity and qualification
- Team-wide 1M allowance starts 2027-01-12. Keep the included tier; no billing settings changed.
- Baseline (2026-11-04 08:00 UTC to 2026-12-04 08:00 UTC): 129,017 actual team requests, 126,018 TK Empire requests; 2.068 GB team Fast Data Transfer.
- Check actual team request totals weekly and after release. Warn at 500,000 / 750,000 / 900,000 requests per billing cycle; separate measured usage and projections. Do not automatically upgrade.
- Public health/status stay separate in dashboard parts. Signals and history remain subject to the existing independent publication gates.
- No private exchange data, order methods, credential or VPS changes. No caching of HTML or API responses. The immutable browser asset uses a versioned filename; use a new filename for subsequent changes.
- Run the CDN qualification workflow and existing regression tests against the exact proposed commit before release. Compare production network requests, API errors and freshness to the baseline. Revert if signal freshness or paper isolation fails.
- Cross-tab quote sharing uses ephemeral BroadcastChannel and Web Locks only; unsupported browsers fall back to per-tab sharing. Other endpoint requests are not shared across tabs.
