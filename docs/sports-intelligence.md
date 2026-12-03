# Sports Intelligence v1

Read-only research page: `/sports-intelligence.html`. Data costs: no API credentials or paid subscriptions required for the two public REST sources. Existing hosting limits and provider data-use terms still apply.

- `/api/sports-research`: bounded Polymarket Gamma events query, restricted to validated sports-tagged open events. Only provider-reported prices, game status and score when present. Returns a partial view, not a complete schedule. Invalid or unavailable data remains unknown.
- `/api/kalshi-predictions?category=sports`: reuse the existing bounded Kalshi contract feed without changing its implementation.
- Browser refresh every 60 seconds only while visible; expire snapshots after 90 seconds. Separate provider failures. No execution, positions, signing keys, background tasks or new paid services.
- No assumed cross-provider event matches, probability model, trading recommendations, wallet ranking, or persistent collection. Independent scores, injuries, sportsbook consensus and commercial redistribution rights are follow-up work.
- Tests: `node --test tests/sports-research.test.js tests/empire-ux-navigation.test.js`; syntax: `node --check api/sports-research.js && node --check assets/js/sports-intelligence.js`. Validate preview against both live providers, empty and partial states, and mobile navigation before release.
