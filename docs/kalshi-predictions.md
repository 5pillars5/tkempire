# Kalshi prediction-market research

The public research page is `kalshi-predictions.html`. It displays Kalshi crypto
contracts alongside the existing Polymarket wallet, signal, market-outcome and
flow tools. Their providers and exact-condition source-market links are preserved.

## Public data

GET `/api/kalshi-predictions?asset=btc|eth|sol` reads the fixed public Kalshi
endpoint and allowlisted price-threshold series. It fetches at most 200 contracts
and displays at most 60, ranked by 24-hour contract volume within that sample.
This is not the full catalog. No account credentials or trading permissions are used.

https://docs.kalshi.com/getting_started/quick_start_market_data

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

## Navigation and compatibility

The page, navigation, research cards, assets, API and sitemap use Kalshi naming.
The previous page and API URLs redirect permanently to the corresponding Kalshi
URLs. Legacy paths exist only as redirects so bookmarks remain usable.

## Validation

Run `node --test tests/kalshi-predictions.test.js tests/kalshi-predictions-ui.test.js
tests/smart-money-polymarket-link.test.js tests/empire-ux-navigation.test.js`.
Syntax-check the browser script and API with `node --check`.
