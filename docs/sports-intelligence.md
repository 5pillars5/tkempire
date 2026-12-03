# Sports Intelligence v1

Read-only research page: `/sports-intelligence.html`. Data costs: no API credentials or paid subscriptions required for the two public REST sources. Existing hosting limits and provider data-use terms still apply.

- `/api/sports-research`: bounded Polymarket Gamma events query, restricted to validated sports-tagged open events. Only provider-reported prices, game status and score when present. Returns a partial view, not a complete schedule. Invalid or unavailable data remains unknown.
- `/api/kalshi-predictions?category=sports`: reuse the existing bounded Kalshi contract feed without changing its implementation.
- Browser refresh every 60 seconds only while visible; expire snapshots after 90 seconds. Separate provider failures. No execution, positions, signing keys, background tasks or new paid services.
- No assumed cross-provider event matches, probability model, trading recommendations, wallet ranking, or persistent collection. Independent scores, injuries, sportsbook consensus and commercial redistribution rights are follow-up work.
- Tests: `node --test tests/sports-research.test.js tests/empire-ux-navigation.test.js`; syntax: `node --check api/sports-research.js && node --check assets/js/sports-intelligence.js`. Validate preview against both live providers, empty and partial states, and mobile navigation before release.

## OpenFootball independent fixtures and results

`/api/sports-football?league=epl|bundesliga|laliga|seriea|ligue1&season=current|previous` reads fixed public-domain football.json datasets, caches at the edge for 15 minutes, and returns normalized fixture dates, teams, reported final scores, and explicit missing-result counts. This is community data, not a live scores service; a recent retrieval does not establish recent source updates. No automatic matching to exchange events. No API key. The provider source URL is included in the response. Polymarket sample reduced to eight events with a bounded payload and sanitized failure reason; no unvalidated records are substituted.
