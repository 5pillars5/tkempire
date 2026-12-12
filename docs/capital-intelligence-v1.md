# Genesis Capital Intelligence v1 — draft / research only

Issue #119. No VPS installation, schedules, strategy changes or live orders. Initial adapters: direct Federal Reserve Board H.8 (weekly seasonally adjusted bank deposits) and Treasury DTS Table I (daily TGA deposits/withdrawals). No FRED, ICI, ETF or third-party data until rights and contracts are qualified.

Manual isolated research command (not authorized for VPS): node ops/capital-intelligence-v1/collector.js collect /absolute/research/archive /absolute/research/projection.json
Use project or shadow instead of collect for offline readback. Each capture is content-addressed and replayed; equal captures deduplicate, changed captures preserve revisions. Availability is conservatively assigned at receipt, not at the observation date. No historical backfill is eligible before its first receipt. Source failures suppress subsequent observations. This is an initial local archive, not a scheduled collector or independently attested immutable storage.

Public API deliberately returns missing sources until a separately qualified publication pipeline is enabled. UI is reachable by direct preview route, not yet linked in both shared navigation menus. No production publication. No Genesis runtime wiring: shadow adapter is a separate export for later baseline/holdout qualification.

Claude: independently verify real H.8 table layout, deposit line numbers and dates, DTS fields/units and reconciliation tolerance, source rights, archive durability/concurrency and input bounds, point-in-time revisions, source links, API publication contract, shared navigation, desktop/mobile scroll and existing regression suite. Add real fixtures and live smoke evidence; do not merge. No predictive edge established.
