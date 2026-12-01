# Kalshi prediction-market research

The public research page is `kalshi-predictions.html`. It displays Kalshi crypto,
politics, economics, sports and weather contracts alongside the existing Polymarket wallet, signal, market-outcome and
flow tools. Their providers and exact-condition source-market links are preserved.

## Public data

GET `/api/kalshi-predictions?category=crypto|politics|economics|sports|weather`
reads fixed public Kalshi endpoints. Crypto defaults to Bitcoin and supports
`asset=btc|eth|sol`; the asset parameter is rejected for other categories.
The legacy asset-only query remains supported. Responses use schema version 2.

Non-crypto categories are discovered with Kalshi's exact, case-sensitive category
metadata. Weather maps to `Climate and Weather`; a series may have multiple
discovery categories. The catalog is cached for five minutes, contains at most
10,000 records and is bounded to 12 MB. Up to eight series are selected by reported
lifetime series volume. Each contributes at most 80 open contracts; crypto reads
at most 200 contracts from its existing allowlisted asset series. Every returned
contract must match the exact requested series and event identity.

The page displays at most 60 contracts, ranked by 24-hour contract volume within
the selected sample. Selection is not a claim of category-wide popularity.
This is not the full catalog. No account credentials or trading permissions are used.

The Sort control defaults to highest 24-hour contract volume and also offers
soonest closing. Both orders apply only to the returned sample after search.
Volume ties use close time; close-time ties use volume; remaining ties use the
exact ticker. Unknown volume sorts below known values, including genuine zero.
Sorting makes no additional feed requests, preserves exact contract links and
persists through searches, category/asset changes and refreshes during the visit.
Loading, error and expired states cannot be replaced by changing the sort order.

Minimum 24-hour volume accepts nonnegative decimal contract quantities, with an
empty field meaning no minimum. An explicit zero includes known zero volume but
excludes unknown volume. Invalid numbers show an inline validation message.
The closing filter includes only open contracts with close time at or before
server-adjusted now + 24 hours. The rolling window updates as time advances, and
expired snapshots still require a refresh. Filters combine with category, asset,
search and sorting, make no new requests, and persist across refresh/category
changes during the visit. Clear filters resets the minimum, closing and favorites-only
filters. Empty results remain distinct from an unavailable feed.

Category, crypto asset, sort order, minimum volume, closing-window and favorites-only toggles
are saved in this browser under `tkempire.kalshi.preferences.v1`. Valid preferences
are restored before the first feed request, so a reload loads the selected category
directly. The closing filter remains a rolling 24-hour window, not a saved date.
Only these UI preferences are stored: no market snapshots, private account data or
credentials. Clear filters persists the cleared volume and closing filters.
Unsupported versions, invalid fields and corrupt storage fall back to defaults;
blocked or full storage leaves the page usable and shows a visit-only notice.
An invalid minimum-volume draft does not replace the last valid saved minimum.

https://docs.kalshi.com/getting_started/quick_start_market_data
https://docs.kalshi.com/api-reference/market/get-series-list

Market reads run with at most two concurrent requests and a shared ten-second
deadline. Rate-limit responses are retried once only when Retry-After is at most
two seconds (one second when absent). Partial success is explicitly labeled and
not cached; complete failure returns 503 with no contracts. Empty samples remain
empty. Category changes abort the previous browser request and discard late
responses; the asset selector appears only for crypto. Search is scoped to the
current category sample, and each card shows its category and series name.

Each card links to the exact source contract on Kalshi in a new tab. Links use
the validated series ticker and event ticker in the event route, and the full
case-preserved contract ticker in Kalshi's `op_market_ticker` selection parameter.
Kalshi canonicalizes the event URL's descriptive slug; no title matching or
guessed outcome substitution is used. This routing and exact outcome selection
were verified in Kalshi's public website. The link contains no account data,
order side, amount or order submission. Invalid or inconsistent identifiers show
an unavailable message instead of an unrelated destination.

Prices are decimal dollars displayed as cents per $1 Yes contract. Volume is
contracts, not dollars. Missing and crossed Yes quotes remain unavailable;
zero bids, terminal 100-cent asks and untraded last prices are suppressed.
Closed, future-open and invalid contracts are excluded. Rules are labeled excerpts.

Fetch time records retrieval, not quote update time. Kalshi REST listings may lag
the exchange. CDN caching is bounded at 20 seconds; the browser uses the shared
server clock, rejects snapshots over 90 seconds old, and clears expired quotes.
Loading, outage and empty messages remain distinct when searching. Refresh is
manual; no automatic quote polling is enabled. This feature does not connect an
account, place orders, or supply Genesis decision inputs.

Reset view removes only the Kalshi preference key, restores Crypto / Bitcoin,
highest 24-hour volume, no minimum volume, no closing-window filter and an empty
search, then requests a fresh sample. Other provider preferences are preserved.
If browser storage cannot be cleared, the page resets for the current visit and
explains that saved selections may return on reload.

Share view copies a URL containing `view=1`, category, crypto asset, sorting,
minimum volume, closing-window toggle and search. Shared selections override
local preferences before the first request; missing or invalid fields use defaults.
Only allowlisted view fields enter the copied URL, never snapshots or account data.
Opening a link fetches a new sample and uses a rolling 24-hour closing window.
Clipboard failures expose a read-only link for manual copying. Invalid minimum
volume drafts must be corrected before sharing. Editing a shared view updates its
URL; Reset view removes its view parameters so reload keeps the default view.
Shared URLs include the favorites-only filter, but never the saved ticker list;
the recipient uses their own browser's favorites. The separate weather research
calculator is not included in shared selections.

Favorite buttons toggle an exact, validated Kalshi contract ticker. Up to 1,000
tickers are saved in `tkempire.kalshi.favorites.v1` as `{version:1,tickers:[...]}`;
no prices, snapshots or account data are stored. Favorites persist across category
changes and reloads. The favorites-only filter combines with search, volume and
closing filters within the returned category/asset sample; it does not fetch
saved contracts outside that sample. Loading, failed and expired feeds never
display cached favorites quotes. Empty favorites have an explanatory message.
Reset view and Clear filters disable favorites-only but retain saved tickers.
Corrupt/oversized lists are ignored, unsupported tickers are rejected, and blocked
or full storage leaves favorites usable for the visit with a visible warning.

## Navigation and compatibility

The page, navigation, research cards, assets, API and sitemap use Kalshi naming.
The previous page and API URLs redirect permanently to the corresponding Kalshi
URLs. Legacy paths exist only as redirects so bookmarks remain usable.

## Validation

Run `node --test tests/kalshi-predictions.test.js tests/kalshi-predictions-ui.test.js
tests/smart-money-polymarket-link.test.js tests/empire-ux-navigation.test.js`.
Syntax-check the browser script and API with `node --check`.
