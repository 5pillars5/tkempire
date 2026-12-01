# Weather research signals

Select **Weather** on `kalshi-predictions.html` to load NOAA / National Weather
Service forecasts, station observations and active alerts. No API key, account or
paid weather subscription is needed. No trading or Genesis authority changes.

`GET /api/weather-signals?location=nyc` supports `nyc`, `chicago`, `miami`,
`austin`, `denver`, `la`, `sf`, `boston`, `dc` and `philadelphia`. Coordinates,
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

Before adding exchange-specific probabilities or price comparisons, verify each
contract's official station, reporting window, threshold inclusivity, rounding
and final settlement source. Calibrate any probabilistic model against archived
forecasts available at prediction time and official outcomes. Additional
providers can be added later after verifying their supported weather variables,
commercial terms and credentials; no paid provider is silently enabled.

Validation: `node --test tests/weather-signals*.test.js` plus the existing Kalshi
and navigation tests. Syntax-check both weather scripts with `node --check`.
