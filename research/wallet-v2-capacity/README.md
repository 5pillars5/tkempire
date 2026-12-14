# Wallet V2 capacity enforcement research contract

Parent: d74e81f4ccfe83f8918f1365576037d59e27932a. Research only; no production wiring.
Limits: 300 MB conservative cache allocation charge; 60 GB rolling 30-day transfer budget. Decimal units.
Measured allocations: 25,000 -> 28,808; 500,000 -> 524,424; 2,099,900 -> 2,621,576 bytes. Artifact SHA-256 43bcb99603fe638954a625c8290a55eb015f56868d8b1decb56efd8d8dc3c39f.
Reference charge ceil(payload * 1.3) + 1024; not a guarantee of Redis allocator overhead.
Required implementation: atomic shared Redis reservations with server TIME; expiry index and replacement accounting; no eviction of budget state; failed writes and ambiguous results fail closed; bandwidth reservation before transfer including cache hits, requests, responses, JSON escaping and protocol overhead. Bound rejected-traffic accounting at edge; reconcile actual provider billing separately. Reserve control-plane headroom, avoid recursive unmetered metering calls, verify provider semantics and rolling-vs-billing calendar differences.
Required integration tests: simultaneous cross-instance capacity admissions, lease expiry and stale writer, Redis restart/persistence, missing or malformed counters, response loss, exact window boundaries, cache hit bandwidth, rejected request overhead, provider quota and no-eviction behavior. Existing wallet assertions must remain unchanged.
The included reference-model tests are specification fixtures only. They do not qualify live Redis concurrency, provider bandwidth, or production enforcement.
No merge, deployment, provisioning, firewall changes, trading or VPS registration authorized.

## Atomic research implementation

The module reserves conservative allocation charges and transfer before a payload upload or cache-hit response. Uses Redis TIME, minute buckets conservatively retained through the end of their bucket, explicit expiring writer leases, bounded state cardinality, and a dirty-state guard around payload publication (Lua is isolated but not rollback transactional). No automatic state initialization or dirty-state recovery; test fixture explicitly initializes a unique research namespace. Reservations are not refunded. Publication TTL is 1s–1h. Existing public API and budget code are not modified or imported.

The 60 GB bound is an application reservation envelope, not a provider billing cap. Sixfold payload escaping plus fixed control allowances are intentionally conservative; actual REST request-size limits, rejected traffic, control calls, provider accounting, persistence/restore and peak state-script CPU/memory need separate qualification. No provider or edge changes. The state uses a bounded JSON record (up to 512 active cache entries and 43,202 time buckets); this prototype needs full-window load/latency benchmarking before any integration. The test runner uses only an ephemeral Unix socket with TCP and persistence disabled, and noeviction. No production access or credentials. Do not auto-initialize after state loss.
