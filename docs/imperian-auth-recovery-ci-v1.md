# Imperian restricted-role and recovery CI proposal

Scope: tests, fixture roles and CI only. No production auth code, schema migration,
environment settings, trading permissions, payments or deployment guards are changed.
The new Docker lifecycle job is not executed by local tests and has not run on GitHub
while this remains an unpushed proposal. No persistent database is provisioned here.

## Restricted role

The existing postgres-auth protocol suite now runs application statements through a
separate imperian_auth_runtime LOGIN with NOSUPERUSER, NOCREATEDB, NOCREATEROLE,
NOREPLICATION, NOBYPASSRLS, NOINHERIT and no role memberships. The administrator
connection is used only for fixture DDL, grants and deliberate expiry/collision setup.
Runtime grants match the documented application grants: CONNECT; auth schema USAGE;
nonce SELECT/INSERT/DELETE; session SELECT/INSERT/UPDATE. PUBLIC database TEMP/CREATE
and public schema access are revoked in this disposable database.

The tests prove issue/consume/lookup/revoke work, while schema/table creation or alteration,
schema deletion, TRUNCATE, session DELETE, role creation, SET ROLE postgres, and access to
an unrelated private sentinel schema return SQLSTATE 42501. Nothing grants or inspects
actual Genesis permissions. The sentinel exists only in the temporary test database.

## Actual PostgreSQL stop/start

The dedicated postgres-auth-recovery job uses its own PostgreSQL 16 service container.
The controller requires GitHub-hosted Linux Actions, explicit CI opt-in, exact loopback
test URLs and database name, the service container's full ID, job-run labels, expected
image, database environment and port mapping. It refuses production database settings.
It never uses IMPERIAN_AUTH_DATABASE_URL, Vercel credentials or provider credentials.

After a restricted-role login race and cross-connection revocation check, the job closes
client pools, stops the verified container and confirms an authentication read returns
503 during the outage. It starts the same container, waits with a timeout, and checks
pg_postmaster_start_time increased and pg_control_system().system_identifier is unchanged.
Revoked sessions remain rejected and consumed challenges remain unusable. This proves
a real database-process restart with existing cluster data, not merely a new Pool.
It does not prove provider failover, power-loss durability or hosted TLS behavior.

The earlier helper is renamed reopen; its tests now say store reopen, because the real
PostgreSQL helper closes/reopens pools while PGlite closes/reopens its embedded engine.

## Backup/restore negative control and recovery

1. Make a schema-scoped pg_dump custom-format backup while a session is active and an
   unconsumed, time-valid login challenge exists. Revoke the session after the backup.
2. Disable the CI-process auth gate, set the test runtime role NOLOGIN and terminate
   its connections. Confirm both application refusal and connection refusal.
3. Drop only the CI auth schema and pg_restore the backup, transactionally, with no
   owner/ACL replay. Using the administrator solely for inspection, assert that the old
   backup restored the previously valid session and nonce. This is the negative control:
   restoring data alone is unsafe. The application remains gated and runtime role blocked.
4. In one transaction delete restored nonces and revoke all restored sessions. Reapply
   the restricted grants, rotate the CI-only challenge key, then reopen runtime access.
5. Reject the old session cookie, old signed challenge, and even a re-signed copy of the
   purged nonce. A fresh login and logout must work, still returning NOT_ENABLED.

The dump remains inside the disposable container, is removed when possible, and is never
uploaded as an artifact. The job does not create, drop or restore an external database.
All constants are CI-only fixtures, never live credentials. Only Actions' service lifecycle
creates/removes the disposable container after a separately approved push.

## Evidence limits

Local safety tests validate controller refusals and command scoping with a fake runner.
They also execute the exact restricted grants and auth SQL using the embedded PostgreSQL
engine under SET SESSION AUTHORIZATION. They do not claim a real Docker stop/start or dump
restore ran locally. Only the dedicated GitHub job can produce that evidence.
The PostgreSQL service image still uses the existing postgres:16 tag; pin a reviewed image
digest before release CI. Provider TLS, restore access controls and operational runbooks
still require separately approved environment qualification. Login and payments stay off.
