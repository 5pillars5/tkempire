# Coinbase Predictions research

The existing prediction provider is Polymarket: `api/smart-money-watch.js`,
`api/smart-money-signals.js` and `api/smart-money-flow.js` use its public APIs.
Their wallet research and exact-condition market links are preserved.

`coinbase-predictions.html` is a separate provider entry. It links to Coinbase's
official prediction browser and displays public Kalshi crypto contract research.
Coinbase says its prediction markets are operated by Kalshi:
https://help.coinbase.com/en/coinbase/trading-and-funding/prediction-markets/intro

## Data contract

GET `/api/coinbase-predictions?asset=btc|eth|sol` reads a fixed public Kalshi
endpoint and allowlisted daily price-threshold series. It fetches at most 200
contracts and displays at most 60, ranked by 24-hour contracts within that sample.
Pagination is explicitly disclosed; this is not the full exchange catalog.
https://docs.kalshi.com/getting_started/quick_start_market_data

Prices are decimal dollars from `*_dollars` fields, displayed as cents per $1 Yes
contract. Volume is contracts, never dollars. Missing quotes stay missing, crossed
Yes quotes are suppressed, and untraded zero last prices are not presented as
observed trades. Closed, future-open and invalid contracts are excluded.
Snapshot fetch time is distinguished from trade time. CDN cache is capped at 20
seconds; the browser rejects snapshots over 90 seconds old and clears expired
quotes. An upstream failure clears the board and offers an explicit retry.

Every contract carries `coinbase_availability: unverified`. No Coinbase contract
link is guessed, no Polymarket contract is relabeled as Coinbase, and the page
does not claim to display Coinbase account data, Coinbase fees or Coinbase quotes.

## Coinbase plugin and direct feeds

The installed Coinbase MCP plugin uses native OAuth for account tools. Its
documented market-data product types are SPOT, FUTURE and EQUITY; its presence
alone does not establish prediction-market or website access. No OAuth token,
account credentials or wallet data are copied to this site.

Coinbase also documents a separate Derivatives Predictions API, whose event,
instrument and market-data reads require MARKET_DATA permission and independent
institutional onboarding. This is not automatically granted by connecting the
consumer Coinbase chat plugin:
https://docs.cdp.coinbase.com/api-reference/derivatives-predictions-api/rest-api/introduction

This addition has no account connection, order submission, wallet connection,
Genesis decision input or trading authority.

## Validation

Run `node --test tests/coinbase-predictions.test.js
tests/smart-money-polymarket-link.test.js tests/empire-ux-navigation.test.js`.
Syntax-check the new browser script and API with `node --check`.

## Capability verification (2026-11-30)

The connected plugin's actual discovered tools contain no prediction-market
catalog or quote operation. Its products-list schema accepts only SPOT, FUTURE
and EQUITY. A bounded futures catalog read requested native authentication;
no account data was used and no plugin data is a website dependency.

The separate Derivatives Predictions connectivity documentation exposes sandbox
HTTPS access with test data, while production connection details remain marked
coming soon. Catalog and quote endpoints require signed requests and MARKET_DATA
permission. This is not a public consumer Coinbase feed:
https://docs.cdp.coinbase.com/derivatives-predictions/connectivity
https://docs.cdp.coinbase.com/api-reference/derivatives-predictions-api/rest-api/authentication

Kalshi REST listings may lag the exchange. Snapshot fetch time does not establish
quote update time. Zero Yes bids and terminal 100-cent asks are suppressed as
non-actionable book boundaries. Rules are labeled excerpts; verify complete
contract terms at the source before relying on them. The browser uses the shared
server clock, removes contracts after close, and preserves loading, error and
expired messages when search changes. No automatic quote polling is enabled.

## Release verification

61 relevant tests passed, including source-link preservation, quote normalization,
loading/error/empty states, stale snapshot rejection, refresh recovery and
closed-contract removal. Browser checks covered desktop and phone layouts,
asset switching, search, provider navigation and expiration. Live public Kalshi
reads succeeded for BTC, ETH and SOL. No private account data was read or used.
