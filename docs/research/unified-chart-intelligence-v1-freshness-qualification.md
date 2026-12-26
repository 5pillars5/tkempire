# Unified Chart Intelligence V1 - freshness qualification and evidence recovery

Date: 2026-12-15. Release HOLD. Detached single-parent successor to f188bfacb7b426b18ba5015af4406375fb9c8a7f. No branch publication, CI dispatch, merge, deployment, spending, provisioning, trading changes or VPS registration.

## Exact tested source
Parent tree 5ce127571081121e668f6f4be6dc7a8f14fffe13 (475 files) rehashed and matched. Corrected tested source-only tree 3c48ae9c41830002c3cc6da29c524cf04c98f022 (476 files, 11,130,896 bytes), manifest SHA-256 cd0961d71ac32c00e4330bda0f573c4e3127b9e128316dc56e17db42b1cee3d9. Local tree matched GitHub create-tree readback exactly. Four source/test blobs rehashed from both local and remote bytes:
- assets/js/eai-tp15.js: ba5c80cc9cd1a33d9eea2695e2995a62f53fb3ec; SHA-256 166d5fa1de85b49949fa3d92872c3c3f4aa111a7a43bcfc40791211b4e1d83ec.
- assets/js/eai-chart-intelligence-v1.js: eb8d1a41a7947bb192070f09f5964ea24e7cb6c3; SHA-256 46dedebb594a9f4d0b5d38797dace98ae5b0b5a5d1a6be71a1277e3c77743b83.
- eai-live.html: 1cde5778f62ed5f81e3aecbfb94223b00ca8c88c; SHA-256 c03abf9394e644dcc03e702aa6dc25d8235195020affb4a084ec7ea3a7f6f671.
- tests/eai-unified-freshness.test.js: be6d9bcb065b9bb54ba54619f987e04769c94fa1; SHA-256 2af710cb5cfbd5d796c3c5cf7e8a98971eca9ae28bcaad31178ebc20a721349d.
Only those four paths changed in tested source. The final commit adds this documentation and updates the team board. Underlying strategies, existing test definitions, API, engine and deployment controls unchanged. The strict path requires a recent confirmed evidence horizon as well as recent receipt, observes five-second closure grace, rejects regressing tails and rejects inconsistent restored horizons. Gold retains its session exclusion. Legacy non-strict behavior preserved.

## Verified prior execution evidence
Actual Node v22.16.0: 522/522 pass, no failures/cancellations/skips, elapsed 133825.64284 ms. All 489 prior test names and source definitions retained; 33 additional freshness tests passed. Recovery verified logs, test-name multiset, exact source hashes and 18 browser asset hashes plus page hash; did not rerun the full regression or simulated browser suites. The previous memory boundary failure (29/35) remains preserved; correction passed 35/35 in actual Chromium with simulated storage and locks, including all seven markets and bounded 600-row retention. Corrected seven-market rendering 28/28; 420/420 caption layout checks; zero geometry variation. Corrected complete-page offline Chromium fixture, real wall clock:
| Width | Duration ms | Samples | Reader/scroll/overflow/height drift |
| --- | ---: | ---: | --- |
| 320 | 120299 | 224 | 0 px |
| 360 | 120462 | 220 | 0 px |
| 390 | 120473 | 219 | 0 px |
| 430 | 120356 | 222 | 0 px |
885 total observations, no focus changes, navigation, script errors or recorded external requests; all four recovered from one injected outage. Fixture transport is offline setContent and data URI assets, not actual HTTP, native storage or live market qualification.

## Native qualification and independent review
Current recovery attempted ordinary loopback HTTP with a disposable persistent Chromium profile and actual native storage/locks, no policy changes. Navigation failed ERR_BLOCKED_BY_ADMINISTRATOR before application load; exit 3, 0 substantive native tests executed. A new native-browser-qualification.cjs harness in the owner evidence bundle was syntax-checked, not substantively qualified. It is designed to test seven actual cross-tab lock/retention cases and seven browser-process restart/corruption cases, using only a temporary local origin/profile and preinstalled Chromium/Playwright. Run in an existing authorized environment with loopback permitted. No new dependencies or bypass. Browser local storage cannot independently prove continuity after coherent rollback/deletion; all restored histories remain labeled unverified until fresh evidence, never authenticated history. The original committed HTTP and complete sitewide browser gates remain outstanding. Claude Gold request 7740266308 on PR #141 checked during this recovery; 39 comments, no final exact-head verdict retrieved. Earlier user-relayed Gold 450/450 and 57/57 remain reported independent interim results. No additional provider invocation or duplicate review request.

## Evidence archive
Owner/conversation archive unified-chart-freshness-evidence-20261215.zip: 47 entries, 228056 bytes, SHA-256 b43ac6fbbd1da886925bc5ccf6e48686a2b629025f065f5c5db7f788ce92d2d6; internal SHA256SUMS.txt SHA-256 0f07358b0138de3c1427314eb4b601b8b19ed77b6795c8ecd6ae695ea25a36be. All 46 manifest payloads verified; contains corrected source, patch, tests, full logs, traces, source manifest, native runner and blocked preflight, and embedded original unified evidence ZIP SHA-256 3c1f03f7e8faf491e27f6890716868390d6cc5df306959aaa313a07af6e7f69e. Original Gold evidence SHA-256 f7684fb94ce9960c37b03ee75641f3c19aa3a1fa9c287aa41755ff90ce6ebd09 and Gold final review kit SHA-256 5b5239e4391d5a4df2f32e0ba899c21231833612c3cddb90eee19fa82fbec42c remain separate, unchanged. Raw archive not uploaded to repository or VPS. Immutable Gold and TP parent checkpoints preserved.

Next: exact-head native HTTP/Web Locks/restart and sitewide browser execution using existing authorized zero-overage resources, inspect final independent Gold verdict, obtain unified exact-head independent review, reconcile current main drift before owner release consideration. No claim of profitability, live trade fills, or milestone registry completion.
