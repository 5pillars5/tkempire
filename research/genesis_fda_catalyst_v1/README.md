# Genesis FDA Catalyst Intelligence v1 — isolated research collector

Status: **RESEARCH ONLY / NOT INSTALLED / NOT APPROVED FOR PUBLICATION**.

## Phase 1
- Free official sources: [Drugs@FDA](https://open.fda.gov/apis/drug/drugsfda/), [SEC EDGAR](https://www.sec.gov/search-filings/edgar-application-programming-interfaces), [ClinicalTrials.gov](https://clinicaltrials.gov/data-api/api), [FDA drug news](https://www.fda.gov/drugs/news-events-human-drugs/whats-new-related-drugs).
- Four independent event classes, not trade signals. FDA AP is a submission approval, not necessarily a new drug; CT updates are not efficacy results or regulatory decisions; SEC filings and RSS items require content review.
- Exact normalized current SEC name matches are candidates only; no fuzzy mapping, no historical ticker assumption, no market cap assertion. Operator supplies SEC contact email through GENESIS_SEC_CONTACT; never commit it. No subscription.
- Bounded requests, explicit partial/error coverage, raw semantic payload receipts and SHA-256 content-addressed immutable local reports. FDA query paging is not an atomic provider snapshot; complete query means pagination finished, not historical completeness. FDA 404 NOT_FOUND is the only special empty response.
- One-shot invocation; no scheduler, service, public website API, alerts, engine or execution wiring.

## Offline tests
`python3 -B -m unittest discover -s research/genesis_fda_catalyst_v1 -p 'test_*.py' -v`

## Explicit public source smoke (non-production, output in a temporary directory)
`python3 -B research/genesis_fda_catalyst_v1/collector.py --start 2026-12-11 --end 2026-12-14 --sources FDA,CT,RSS --max-pages 1 --out "$(mktemp -d)"`
Use a current bounded date window for later runs. SEC source probe requires a real contact email set locally and explicitly selected ten-digit CIKs. No credentials or personal contact in the repository. Do not commit raw evidence. A partial source or error is not a pass for coverage.

## Release gates still pending
1. Live response and schema verification for all sources (including FDA RSS redirects); validate source freshness, pagination drift, rate limits, retry/backoff and receipt durability. Measure collection latency separately from event dates. Implement incremental overlapping lookback and persisted cross-run deduplication.
2. Resolve sponsor-parent/ticker/CIK using documented effective dates and corporate rights, including multiple listings. Market cap and liquidity need point-in-time equity data with licensing and corporate actions checked. Proposed bands $50–300M and $300M–$2B are research filters only; unknown size stays unknown.
3. Parse SEC filing exhibits and company announcements for PDUFA target dates, decision changes, complete response letters and clinical results; classify only with source excerpts and timestamps. No assumption that the FDA has a complete forward decision calendar. Add CBER coverage review.
4. Walk-forward outcome dataset with first publicly available/observed timestamps, adjusted equity bars, delisted issuers, halt handling, fees/slippage and matched controls. Compare all event classes, positive and negative; no performance or probability claims yet.
5. Separate owner approval for read-only scheduled collection, Telegram and Radar publication, VPS milestone/checkpoint readback. No broker or order integration in this project.

Research runner is not a service. No production files or existing tests are modified.
