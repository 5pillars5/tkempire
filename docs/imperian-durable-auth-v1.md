# Imperian durable login proposal v1 — activation OFF

This change extends the disabled PR #54 login scaffold. It provides PostgreSQL-backed
single-use challenges and revocable wallet sessions, not membership or paid access.
No database has been provisioned, migration applied to a live service, environment
changed, deployment performed, payment activated or Genesis permission changed.

## Behavior and security boundary

- A five-minute, domain-bound signed challenge is returned only after its nonce digest
  is persisted. Only a SHA-256 digest of the random nonce is stored.
- After exact-message EOA signature verification, one PostgreSQL statement deletes
  the unexpired nonce and creates a 24-hour session. Concurrent attempts can create
  only one session. An insert failure rolls back nonce consumption. A timeout after
  commit is an uncertain login: fail closed and obtain a fresh challenge, never replay.
- Session cookies contain a cryptographically random 256-bit opaque ID; the database
  stores only its digest, wallet identity, domain, expiry and optional revocation time.
- Every authenticated session lookup queries the authoritative writable database.
  No in-memory session cache, asynchronous replica or signed-cookie fallback is allowed.
  Old stateless cookies become invalid and require signing in again.
- DELETE /api/imperian/session revokes the current session in the database before
  clearing cookies. Copies of that cookie fail subsequent checks, including on another
  process or after a restart. Already-authorized in-flight requests cannot be recalled.
- Logout is idempotent. A database failure returns 503 and the UI reports that sign-out
  was not confirmed. Other independently issued sessions are not revoked by this route.
- POST and DELETE retain exact Origin and allowed-host checks; cookies remain HttpOnly,
  Secure and SameSite=Strict. All responses use no-store. Errors disclose no credentials.
- Login always returns entitlement NOT_ENABLED. Billing and paid access remain disabled.

## Exact future configuration, requiring separate approval

Default: leave IMPERIAN_DURABLE_AUTH_ENABLED unset (or set to 0). The public handlers
return 503 even if a session secret is configured. There is no fallback to local files.

For a separately approved staging test only:

1. Select a persistent PostgreSQL primary and review isolation, backup, retention, TLS
   trust and connection limits. An external provider/account is not selected here.
2. A migration owner applies migrations/imperian-auth-v1.sql once. Handlers never run DDL.
3. Grant a separate runtime role only schema USAGE; SELECT/INSERT/DELETE on login_nonces;
   SELECT/INSERT/UPDATE on sessions. No membership, ledger, trading or schema-owner rights.
   Use a dedicated database or schema with no public grants. Set an appropriate search_path.

   Exact grants after a separately reviewed role has been created (not executed here):

   ```sql
   GRANT USAGE ON SCHEMA imperian_auth TO imperian_auth_runtime;
   GRANT SELECT, INSERT, DELETE ON imperian_auth.login_nonces TO imperian_auth_runtime;
   GRANT SELECT, INSERT, UPDATE ON imperian_auth.sessions TO imperian_auth_runtime;
   ```

4. Configure IMPERIAN_AUTH_DATABASE_URL privately as a plain network URL with no query
   parameters or fragment (including no ssl/sslmode options or Unix-socket host). The driver
   enforces TLS certificate verification; never use rejectUnauthorized:false. The URL must
   target the authoritative primary. Do not print it. Supply the existing random 64+ character
   IMPERIAN_SESSION_SECRET and explicit IMPERIAN_ALLOWED_HOSTS. Do not reuse trading secrets.
5. Only after schema/grants/provider checks, separately approve setting
   IMPERIAN_DURABLE_AUTH_ENABLED=1 in that staging environment. This flag does not enable
   payments, accounts, subscriber delivery or any production deployment.

Before production, independently verify real database concurrency, persistence after
process restarts, revocation across instances, TLS, least-privilege grants, outages,
recovery, clock behavior and backup/restore. Restoring old session rows can resurrect
revoked sessions: before access, the restore runbook must revoke all restored sessions,
delete all restored login nonces and rotate the challenge key. This prevents restored
unused nonce rows from accepting a previously consumed but still time-valid challenge.

An authorized operator can revoke a known session by its digest or revoke all sessions
for a verified wallet through a parameterized database UPDATE setting revoked_at.
No public operator/admin revocation route is introduced. Concurrent newly signed logins
are separate sessions; a wallet-wide access ban would need its own durable account policy.

The operator-only parameterized statements are:

```sql
UPDATE imperian_auth.sessions SET revoked_at=clock_timestamp()
WHERE session_hash=$1 AND revoked_at IS NULL;
UPDATE imperian_auth.sessions SET revoked_at=clock_timestamp()
WHERE wallet_address=$1 AND revoked_at IS NULL;
```

Expired nonce/session cleanup is an operator-owned maintenance task, with approved
retention and audit policy. No scheduled process is added. Session IDs and raw nonces
must never be logged. Rotating the challenge HMAC secret invalidates pending challenges;
it does not revoke already-issued opaque sessions. Revoke those in the database when required.

## Validation and limits

The local suite executes the actual migration and store SQL using PGlite, including
file-backed restart tests. PGlite is a development dependency, never the production store.
The published postgres-auth protocol job passed 15 tests on the durable-auth heads
3366151 (#54) and 6f14d05 (#55); their offline suites passed 41 tests. That original job
used an administrator account and reopened client pools rather than restarting the server.
The restricted-role and recovery CI proposal now routes application statements through
the restricted login and adds actual Docker stop/start and pg_dump/pg_restore checks.
See docs/imperian-auth-recovery-ci-v1.md. Those new GitHub checks have not run while this
proposal remains unpushed. They use only disposable loopback CI services and never consume
IMPERIAN_AUTH_DATABASE_URL. Pin the PostgreSQL image digest before release CI.

This closes only nonce replay and current-session revocation scaffolding. Abuse/rate
limits, EIP-1271 contract wallets, account storage, key-management policy, protected
membership authorization, settlement reconciliation and Telegram delivery remain blockers.
Keep all branch deployment guards and all payment/entitlement holds in force.
