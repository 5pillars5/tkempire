# Wallet V2 capacity enforcement research contract

Parent: d74e81f4ccfe83f8918f1365576037d59e27932a. Research only; no production wiring.
Limits: 300 MB conservative cache allocation charge; 60 GB rolling 30-day transfer budget. Decimal units.
Measured allocations: 25,000 -> 28,808; 500,000 -> 524,424; 2,099,900 -> 2,621,576 bytes. Artifact SHA-256 43bcb99603fe638954a625c8290a55eb015f56868d8b1decb56efd8d8dc3c39f.
Reference charge ceil(payload * 1.3) + 1024; not a guarantee of Redis allocator overhead.
Required implementation: atomic shared Redis reservations with server TIME; expiry index and replacement accounting; no eviction of budget state; failed writes and ambiguous results fail closed; bandwidth reservation before transfer including cache hits, requests, responses, JSON escaping and protocol overhead. Bound rejected-traffic accounting at edge; reconcile actual provider billing separately. Reserve control-plane headroom, avoid recursive unmetered metering calls, verify provider semantics and rolling-vs-billing calendar differences.
Required integration tests: simultaneous cross-instance capacity admissions, lease expiry and stale writer, Redis restart/persistence, missing or malformed counters, response loss, exact window boundaries, cache hit bandwidth, rejected request overhead, provider quota and no-eviction behavior. Existing wallet assertions must remain unchanged.
The included reference-model tests are specification fixtures only. They do not qualify live Redis concurrency, provider bandwidth, or production enforcement.
No merge, deployment, provisioning, firewall changes, trading or VPS registration authorized.
