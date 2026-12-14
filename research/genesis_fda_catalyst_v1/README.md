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

## Phase 2: exact-head public-source smoke and point-in-time fixture qualification

- FDA's current feed directory links to the canonical lower-case URL: https://www.fda.gov/about-fda/contact-fda/stay-informed/rss-feeds/drugs/rss.xml (directory: https://www.fda.gov/about-fda/contact-fda/subscribe-podcasts-and-news-feeds). URL correction does not establish successful XML retrieval.
- Each of FDA, ClinicalTrials.gov, RSS and SEC gets an independent read-only PR CI smoke job, exact head checkout, ephemeral local output, no schedule, no artifact publication and no paid service. The smoke checks the actual parser, nonempty typed records, independent source coverage and receipt hash/readback. It does not assert exhaustive coverage or live freshness. FDA uses a historical June 2024 date range because the database may lag; its provider update metadata is reported. CT uses the last seven days, RSS and SEC use bounded 31-day windows. SEC probes both the ticker map and an explicit public reference issuer's submissions (Amgen, CIK 0000318154, not a small-cap candidate).
- SEC requires a legitimate operator-controlled contact email supplied via repository Actions variable GENESIS_SEC_CONTACT or local environment. No contact is fabricated; a missing contact is an explicit failed qualification. Do not configure or expose a contact without owner authorization. 403/429 or schema errors are failures, not empty-success.
- learning.py is a pure deterministic research-only contract: effective-dated issuer and documented economic rights; evidence availability at event receipt; stale/future or ambiguous valuation rejected; total issuer equity cap in USD and non-overlapping proposed bands. No real provider is qualified and no liquidity threshold is approved.
- Descriptive outcome uses first scheduled close strictly after receipt and a specified later scheduled close, a common calendar with exact matched benchmark closes, validated adjusted USD series, no halted or missing bars, no future labels, chronological partition and embargo. These are not executable trades or predictive results. Calendar and source evidence hashes are input contracts; external authenticity, full market data including delistings, correction versions, licensing, valuation publication timestamps and historical publication/receipt records must be independently validated before real data use. No date-only FDA or CT record can manufacture a timestamp.
- Current small-cap identity matching and outcome arithmetic are synthetic fixtures only. The actual historical dataset, benchmark selection, cost model, complete event taxonomy and point-in-time market data remain release blockers. Preserve original 29 collector tests unchanged.

## Phase 3: qualification evidence and corrective boundaries

Prior checkpoint ee1392e5d950e120028d6526c7134f582ac6e5a5:
- workflow 49312884360, offline 69/69; FDA job 151734900693 passed (124 submission approvals, one page, provider update 2026-12-11); CT job 151734901003 passed (100 Phase 3 updates, one page). Both are schema smoke passes, not comprehensive coverage.
- SEC job 151734900821 blocked before any request because GENESIS_SEC_CONTACT was unset. SEC APIs are free/no key: https://www.sec.gov/search-filings/edgar-application-programming-interfaces. Declare organization and genuine monitored contact in User-Agent per https://www.sec.gov/search-filings/edgar-search-assistance/accessing-edgar-data. Existing serial 2 requests/sec pacing is below SEC's stated 10/sec maximum; shared aggregate limits still apply. Owner must supply/approve an address and configure the Actions variable. Never invent a contact. No contact configuration changed.
- RSS job 151734901082 received a hashed payload but returned ValueError without a specific reason. FDA lists canonical RSS at https://www.fda.gov/about-fda/contact-fda/subscribe-podcasts-and-news-feeds; direct web fetch did not expose XML and local DNS failed. Exact failure cause not yet confirmed. Successor uses static parser diagnostic codes, accepts only official HTTPS FDA page/data links or FDA root-relative links, rejects HTML/DTD/malformed XML or unknown hosts, uses UTC day for filtering. No speculative PASS.
- Outcome identity now binds normalized sponsor and qualification anchor to event receipt. Chronological holdout uses event observation, not later first price; an event observed before split with an unresolved label is embargoed even if first price is after split. One prior phase-2 split expectation is deliberately corrected; 29 original collector fixtures unchanged.

### Free historical equity candidate evaluation (documentation only)
- Massive Stocks Basic advertises $0, 5 requests/min, two years and end-of-day aggregates, date-aware reference data and corporate actions: https://massive.com/pricing?product=stocks ; https://massive.com/docs/rest/stocks/aggregates/daily-market-summary ; https://massive.com/knowledge-base/article/does-massive-have-a-downloadable-security-master . Promising restricted research pilot if entitlement and commercial-use terms allow. Aggregates' adjusted flag is split-only; dividends, delisting returns, security reuse, corporate actions and actual publication/availability must be independently reconciled. Date-aware reference does not prove revision/vintage availability or sponsor rights. No key or account obtained.
- Alpaca Basic advertises free historical US equities since 2016; feed entitlement and IEX vs consolidated liquidity must be verified, as must historical delisting and adjustment coverage: https://docs.alpaca.markets/us/docs/about-market-data-api . No account or keys requested.
- SEC companyfacts can supply dated share disclosures, not exact daily market cap alone; use filing availability, all classes and contemporaneous prices. No provider qualified. No historical returns, edge, or actual small-cap counts claimed. Free personal licenses must not be presumed suitable for Empire commercial/public publication.
