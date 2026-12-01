# Weather research signals

Select **Weather** on `kalshi-predictions.html` to load NOAA / National Weather
Service forecasts, station observations and active alerts. No API key, account or
paid weather subscription is needed. No trading or Genesis authority changes.

`GET /api/weather-signals?location=nyc` supports `nyc`, `chicago`, `miami`,
`chicago_ohare`, `austin`, `denver`, `la`, `sf`, `boston`, `dc` and `philadelphia`. Coordinates,
station IDs and IANA time zones are an allowlist in the API. They are research
locations, not verified exchange settlement mappings. Other parameters and
methods are rejected. The existing Kalshi feed is unchanged.

The server discovers `forecastGridData` through NWS `/points`, validates its
fixed HTTPS origin and grid path, and reads grid forecasts, the latest station
observation and active point alerts with a shared ten-second deadline. Failed
components return explicit partial coverage. A missing alert feed is different
from an empty active-alert list. A forecast failure does not hide observations.
Forecasts older than twelve hours and observations older than two hours are
unavailable. Upstream requests reject redirects and responses over 2 MB.
Complete snapshots cache in server memory for one minute. Partial responses are
not cached. Responses are `no-store`; the browser clears snapshots at their
server-supplied expiry, including after returning from a background tab.

Supported grid fields: maximum/minimum temperature, temperature, liquid
precipitation, snowfall, ice accumulation, sustained wind, wind gusts and NWS
precipitation probability. Unsupported, null or missing quantities remain
unavailable. Known units convert to Fahrenheit, inches, mph or percent. Numeric
comparisons use unrounded values; display values are rounded. Small positive
amounts may display rounded near zero but are still compared as positive.

The panel displays up to twelve upcoming published intervals per measure with
both endpoints in the selected location's time zone. Intervals can start before
now, overlap calendar days and have different durations. They are not resampled
or summed into daily totals. Liquid precipitation includes the water equivalent
of snow and ice; it must not be described as rain alone. Latest observations are
not daily extrema or final settlement reports.

Threshold indicators compare only a source forecast value against a user-entered
number (`>`, `>=`, `<`, `<=`). Changing the measure clears the threshold so units
are not silently reused. This is not a calibrated market-outcome probability,
an executable edge or a recommendation. NWS precipitation probability retains
its source definition and interval; it is not a snow-depth or temperature chance.
Forecast issuance, retrieval time, observation time, source URLs and unverified
settlement-mapping status are preserved. Official source:
https://www.weather.gov/documentation/services-web-api

## Contract-linked prediction signals

Weather cards now show matched research signals beside the quote-derived
market-implied YES percentage range (bid to ask, before fees). A two-sided,
non-crossed quote is required; the last trade never substitutes for market odds.
The forecast signal is independent of price and cannot imply a calculated edge.

`weather-contract-core.js` is shared by API rule matching and browser evaluation.
The API matches full primary-rule templates to allowlisted city/report pairs,
checks date against the event ID, validates the structured strike type and numeric
bounds, and rejects contradictory city metadata. Greater/less are strict;
between is inclusive. Unknown templates fail closed. No matching uses titles,
market close times, manual research selections or guessed station substitutions.

Verified daily maximum-temperature series: KXHIGHNY, KXHIGHCHI, KXHIGHAUS,
KXHIGHDEN, KXHIGHMIA, KXHIGHLAX and KXHIGHPHIL. The current KXLOWTCHI rule
template is also recognized, but a minimum interval crossing the reporting date
is withheld. Daily KXRAIN matches are supported for the eleven station/report
pairs in the shared allowlist when the rules identify The Weather Company.
Chicago temperature uses CLIMDW/KMDW, while Chicago rain uses CLIORD/KORD.
Other locations or weather contract types remain unsupported until verified.

Future local reporting dates receive low-confidence forecast leans. Temperature uses one
published NWS extreme interval wholly within that date and explicitly labels it
as a proxy rather than a complete daily station extreme. Precipitation requires
complete calendar-day forecast coverage without gaps, overlaps, splitting or
prorating intervals. Trace-sized positive totals under 0.01 inch are withheld.
Time-zone conversion handles DST; the source's reporting-cycle differences remain
a limitation even for complete calendar-day forecasts. An elapsed day,
stale feed, wrong station, wrong units or incomplete period withholds the signal.

Current-day temperature proxies can be shown with **very low confidence** only
while the published forecast interval has not ended. Earlier station extremes
have not been incorporated and the card explains this limitation. Current-day
precipitation is withheld because complete observed totals are required.

Future-day signals have **low qualitative confidence**: NWS grid forecasts
are uncalibrated proxies and differ from the primary settlement source, The
Weather Company. Confidence describes the forecast signal's limitations; it is
not a statistical percentage, model probability or guarantee. Withheld signals
have unavailable confidence. Neither high confidence nor percentage win estimates
are invented from a single deterministic forecast. Contract `probability` is
explicitly null. Source report precision is preserved without rounding the
comparison to the displayed contract subtitle.

Forecast requests are deduplicated by location and limited to two concurrent
requests with per-request deadlines. Category switches/refreshes abort old work
and ignore late responses. Weather expiry clears only the card signal, allowing
still-fresh market quotes to remain visible; quote expiry clears the entire card.
Sorting/search/filtering retain exact contract links and cannot revive stale data.

Rule verification sources (checked 2026-11-30): Kalshi public `/markets` rules,
structured strikes, and `/series` settlement metadata; the linked contract terms:
https://assets.kalshi.com/contract_terms/GLOBALTEMPERATURE.pdf
https://assets.kalshi.com/contract_terms/RAINGLOBALPERIOD.pdf
Current terms use The Weather Company first and inclusive between ranges; generic
temperature terms preserve source precision. These sources define settlement,
not a forecast model's calibration. Future probability estimates require archived
forecasts available at prediction time and official outcomes for backtesting.

Validation: `node --test tests/weather-signals*.test.js tests/weather-contract*.test.js` plus the existing Kalshi
and navigation tests. Syntax-check both weather scripts with `node --check`.
