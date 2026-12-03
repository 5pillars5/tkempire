# Weather research signals

Select **Weather** on `kalshi-predictions.html` to load NOAA / National Weather
Service forecasts, station observations and active alerts. No API key, account or
paid weather subscription is needed. No trading or Genesis authority changes.

`GET /api/weather-signals?location=nyc` supports `nyc`, `chicago`, `miami`,
`chicago_ohare`, `austin`, `denver`, `la`, `sf`, `boston`, `dc` and `philadelphia`, plus `seattle`, `tampa`, `west_palm_beach`, `las_vegas`,
`minneapolis`, `albuquerque`, `san_diego`, `houston`, `st_louis`, `oklahoma_city`,
`columbus` and `san_antonio`. Coordinates,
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
is withheld. Daily KXRAIN matches are supported for the 23 station/report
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
precipitation uses the provisional observation checks described below.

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

## Additional forecast products and consensus

The API now supplies `comparison_sources` in addition to its existing NWS grid
forecast. An NWS hourly forecast is discovered from the same point metadata;
its URL must match the fixed official gridpoint hourly route. It belongs to the
same NOAA/NWS provider as the grid forecast and never counts as a second provider.

MET Norway Locationforecast supplies a separate global forecast product based
on ECMWF IFS. Its adapter is enabled in `data/weather-source-config.json` after
the site owner explicitly confirmed reading and accepting the terms on 2026-12-01.
Activation requires enabled=true and a recorded human acceptance date for
https://docs.api.met.no/doc/TermsOfService. No request is made while either
requirement is absent.
No API key is required. Data credit and the derived-product disclaimer link to
https://docs.api.met.no/doc/License. No paid forecast service is silently enabled.

The MET adapter identifies tkempire.io, uses at most four decimal coordinate
places, rejects redirects, bounds response size, validates source issue times
and units, and converts Celsius/mm into Fahrenheit/inches. Responses are cached
in memory and Vercel Runtime Cache (pinned `@vercel/functions` dependency). A shared
reservation prevents immediate retries after errors; successful or failed reads
wait at least three hours and no earlier than upstream Expires/Retry-After. A
Last-Modified value is reused exactly as If-Modified-Since, and 304 responses
retain the original forecast issue time. Production fails closed if shared cache
reads/writes cannot be used. The cache is regional and scoped by deployment
environment; in-process duplicate reads are coalesced. No browser contacts MET
directly. Both sources share the weather endpoint's bounded request deadline.

For comparison, hourly temperature samples must cover the exact same start/end
window as the NWS grid estimate without missing hours. Their maximum/minimum is
a derived sampled extreme and can miss a sub-hour peak. Precipitation must cover
the identical complete local day without gaps/overlap or prorating. Coarser MET
time steps beyond the hourly horizon cannot corroborate a missing hourly window.
Invalid, duplicate, disabled, mismatched or stale products do not count.

`evaluateWithSources` retains per-source estimates, issue times, YES/NO outcomes,
product count and distinct-provider count. It withholds the combined lean if any
usable comparable source disagrees, with very low qualitative confidence.
Otherwise the original low/very-low confidence ceiling remains. A missing
secondary provider never silently becomes agreement. Source expiry independently
removes that source from corroboration while still-fresh quotes remain visible.
Cards expose these details under **Compare forecast sources**.

Agreement is corroboration, not proof of improved accuracy, a calibrated
probability, or independent evidence: providers can share underlying model
inputs. Accuracy improvement still requires archived as-issued predictions and
official settled outcomes to measure error, calibration and performance by
station, variable, horizon and regime. No new accuracy claims, trading authority,
scheduled jobs or paid subscriptions are introduced.

Provider references (checked 2026-12-01):
https://docs.api.met.no/doc/locationforecast/datamodel
https://api.met.no/weatherapi/locationforecast/2.0/documentation
https://www.weather.gov/documentation/services-web-api

Validation: `node --test tests/weather-source*.test.js tests/weather-signals*.test.js tests/weather-contract*.test.js` plus the existing Kalshi
and navigation tests. Syntax-check both weather scripts with `node --check`.

## Expanded daily precipitation matching (2026-12-01)

The 16 previously unsupported contracts in the audited 60-contract sample
are daily KXRAIN markets across 12 additional locations. Their primary and
secondary rules are preserved in `tests/fixtures/weather-rain-contracts.json`.
The same strict report/city/date/strike checks apply to these locations. The
city parser permits the period in St. Louis but still requires an exact
allowlisted city/report pair; punctuation does not allow arbitrary stations.

| City | Rule report | Forecast station | NWS report verification |
| --- | --- | --- | --- |
| Seattle | CLISEA | KSEA | [Daily climate report](https://forecast.weather.gov/product.php?issuedby=SEA&product=CLI&site=NWS) |
| Tampa | CLITPA | KTPA | [Daily climate report](https://forecast.weather.gov/product.php?issuedby=TPA&product=CLI&site=NWS) |
| West Palm Beach | CLIDJT | KDJT | [Daily climate report](https://forecast.weather.gov/product.php?issuedby=DJT&product=CLI&site=NWS) |
| Las Vegas | CLILAS | KLAS | [Daily climate report](https://forecast.weather.gov/product.php?issuedby=LAS&product=CLI&site=NWS) |
| Minneapolis | CLIMSP | KMSP | [Daily climate report](https://forecast.weather.gov/product.php?issuedby=MSP&product=CLI&site=NWS) |
| Albuquerque | CLIABQ | KABQ | [Daily climate report](https://forecast.weather.gov/product.php?issuedby=ABQ&product=CLI&site=NWS) |
| San Diego | CLISAN | KSAN | [Daily climate report](https://forecast.weather.gov/product.php?issuedby=SAN&product=CLI&site=NWS) |
| Houston | CLIHOU | KHOU | [Daily climate report](https://forecast.weather.gov/product.php?issuedby=HOU&product=CLI&site=NWS) |
| St. Louis | CLISTL | KSTL | [Daily climate report](https://forecast.weather.gov/product.php?issuedby=STL&product=CLI&site=NWS) |
| Oklahoma City | CLIOKC | KOKC | [Daily climate report](https://forecast.weather.gov/product.php?issuedby=OKC&product=CLI&site=NWS) |
| Columbus | CLICMH | KCMH | [Daily climate report](https://forecast.weather.gov/product.php?issuedby=CMH&product=CLI&site=NWS) |
| San Antonio | CLISAT | KSAT | [Daily climate report](https://forecast.weather.gov/product.php?issuedby=SAT&product=CLI&site=NWS) |

Coordinates were read from the corresponding official NWS `/stations/{id}`
records. Houston CLIHOU is the current **Hobby Airport (KHOU)** report, not
Intercontinental (KIAH). West Palm Beach uses **CLIDJT/KDJT**, following the
2026 identifier change described in [NWS SCN 26-56](https://www.weather.gov/media/notification/pdf_2026/scn26-56_KDJT_TAF_Implementation.pdf).
Both NWS and MET Norway receive the same station coordinates for each location.
The forecast panel includes these locations; selecting a research location
does not override the contract-bound station.

Support means verified matching and forecast evaluation, not guaranteed data
availability. Past-day rain remains withheld; current-day rain uses the
provisional observation checks below. Future rain needs complete unsplit local-day coverage.
Missing or trace-sized totals cannot become a NO lean. Source disagreement
withholds the combined lean with very low confidence; source agreement retains
the low confidence ceiling and never creates a win probability.

## Current-day observed precipitation

`rainfall_observation` adds the latest current-day NWS CLI cumulative
precipitation report for the exact allowlisted report/station pair. Discovery
uses `/products/types/CLI/locations/{report suffix}` and only permits a fixed
NWS UUID product URL. The adapter checks the CLI product code, exact report
header, full report date, TODAY precipitation row in inches and explicit
VALID TODAY AS OF time. It never sums repeated cumulative reports or
substitutes the latest hourly temperature observation for a daily total.

The observation cutoff and issuance must be no more than six hours old.
Reports are cached for five minutes, while browser snapshots still expire
after one minute and independently expire at the observation validity limit.
A forecast outage does not hide an otherwise usable observed threshold crossing.
Trace T is zero; MM, missing rows, malformed amounts, yesterday reports,
unknown time windows and wrong report identifiers remain unavailable.
CLI standard-time totals are withheld during daylight-time dates because
the implementation does not claim those windows match civil-day contracts.

For current-day strict-greater rain contracts, a non-trace observed total
already above the threshold supports a **provisional YES lean with very low
confidence**. This is an NWS proxy, not the final Weather Company settlement.
Zero or below-threshold observations alone never create a NO lean.
Otherwise the observed total is joined to a fresh NWS forecast only when
its intervals exactly cover the observation cutoff through local midnight,
without gaps, overlap, splitting or prorating. The total may support YES
or NO with very low confidence. MET comparisons use that identical remaining
window and add the shared observed total exactly once. Any disagreement
withholds the combined lean; both products share the same observations.

Cards display observed precipitation, cutoff time, preliminary status,
observed-only versus observed-plus-forecast basis and confidence beside
unchanged quote-derived odds. Partial coverage or stale reports show a
reason instead of inferring rain, a dry day or a calibrated win probability.

Reference: [NWS API observation and product documentation](https://www.weather.gov/documentation/services-web-api)
and official `/products` CLI reports. Hourly precipitation fields can be
missing, so this feature deliberately uses the cumulative climate report.
