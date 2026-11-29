# Membership restart and restore CI proposal

Scope: isolated CI/test code and documentation only, based on published #54
0e488049 and #55 ca8cabb8. No production membership/auth code, migration, route,
deployment guard, environment setting, login/payment gate or Genesis permission
changes. This unpushed proposal has not run its new GitHub lifecycle job.

## Disposable target only

The new postgres-membership-recovery job owns a PostgreSQL 16 service named
imperian_membership_recovery_test with test-only credentials. Before Docker,
network, SQL or file writes, the entry point requires GitHub-hosted Linux Actions,
explicit CI opt-in, a full container ID, numeric run/attempt IDs, and the exact
fixed loopback admin URL. It refuses production DATABASE_URL,
IMPERIAN_AUTH_DATABASE_URL and IMPERIAN_MEMBERSHIP_DATABASE_URL settings.
Docker inspection must confirm the exact container ID, image, database/user/test
password, published port and membership-specific disposable/run labels.

There are no caller-selected schemas, databases, paths or shell commands. Dump and
restore target only imperian_membership in that container. The custom-format dump
stays in its /tmp directory, is removed when possible, and is never uploaded as an
artifact. Actions service cleanup removes the disposable container on job exit.
Existing auth and membership jobs are preserved.

## Proposed real PostgreSQL assertions

1. Verify separate writer, reader and revocation-operator identities, restricted
   flags, no inherited roles, exact function grants, no direct table grants, and
   denied schema/table mutations. Check PUBLIC has no function privileges and
   SECURITY DEFINER functions retain their fixed pg_catalog search path.
2. Credit member A at 49, record a separate expired membership, and leave member B's
   XMR authorization pending. Make a schema-scoped custom-format pg_dump backup.
3. After that backup, credit B at 30 and renew at 30 against an approved public 99
   fixture, preserving the original 30 ceiling; revoke A. Capture the full known
   post-backup fixture state, including both XMR transfer claims and original audits.
4. Actually stop PostgreSQL. Paid-period lookup and credit must reject the outage.
5. Restart the same container. Require a newer pg_postmaster_start_time and identical
   pg_control_system cluster identifier. Compare every row of all seven membership
   tables to the post-backup fixture; reject revoked/expired access and payment replay.
6. Close the CI application gate for reads, credits and revocations; set all three
   test roles NOLOGIN and terminate their connections. Prove direct new connections
   are refused. Only then drop the disposable membership schema and pg_restore the
   old dump with single-transaction, exit-on-error, no-owner and no-privileges flags.
7. Negative control, using only the administrator while runtime stays blocked:
   A becomes eligible again, B's post-backup credits and transfer claims disappear,
   and B's already used payment can be credited again. Run that replay demonstration
   inside a transaction that is rolled back; do not retain the double credit.
8. Attempt a deliberately invalid reconciliation that changes an existing ceiling.
   Require rollback of every partial write, exact unchanged restored state, gate
   still closed and connections still refused.
9. Reconcile the complete synthetic fixture state transactionally. Require exact
   restoration of ceilings, paid-through periods, credits, payment claims,
   revocations and original audit records. Reapply restricted grants and revoke
   default PUBLIC function privileges introduced by restore; keep roles blocked.
10. Only after state comparison and grants succeed, reopen the CI-only role logins,
    validate their permissions, then reopen the CI harness gate. Verify A and the
    expired member remain denied, old authorizations are DUPLICATE without extending
    periods or audits, cross-invoice XMR reuse fails, and fresh credit/revocation work.
    Finally close the CI gate and logins again. No production gate is referenced.

## What the reconciliation proves

The reconciliation oracle is a small synthetic in-memory fixture captured before
the simulated failure and held outside the old database dump. The fixture-only
reconciler inserts missing known rows, permits paid-through reconstruction only
when the original ceiling matches, and requires an exact full-state comparison
before commit. Failed comparisons roll back. Original audit timestamps, actors and
IDs are preserved rather than inventing replacement payment events.

This tests that restoring the dump alone is unsafe and that a complete, trusted
post-backup state is required before reopening. It does NOT implement a durable
external journal, authenticate a provider, detect missing real payments, or prove
real-world accounting completeness. The helper is test-only and must never be
used as a production restore/import utility. All amounts and identities are synthetic.

The follow-up `docs/imperian-reconciliation-journal-v1.md` stages a separate durable
journal and signed completeness verifier. It does not replace this synthetic
oracle, provide a production reconciliation issuer, or connect journal persistence
to membership commits. Those integration boundaries remain explicit release holds.

Production recovery still needs a separately approved durable, authenticated,
lossless reconciliation source and completeness/watermark checks, protected backup
access and documented operator gates. Without that source or after any mismatch,
leave login, crediting and delivery disabled. Do not blanket re-credit payments or
purge financial replay protection to make a restored database look healthy.

## Local checks and evidence limits

Offline tests verify refusal before external work, exact Docker command scoping
with a fake runner, and the same negative-control/reconciliation assertions in
embedded PostgreSQL. The embedded test reconstructs old fixture data with SQL;
it does not claim pg_dump, pg_restore or Docker stop/start ran locally.
Only a separately approved push can run the proposed GitHub lifecycle job.

Even a passing job would not qualify hosted TLS, provider failover/PITR, power-loss
durability, live grants, authentic financial reconciliation or customer delivery.
The existing postgres:16 tag remains; pin a reviewed image digest before release.
All existing deployment and activation holds remain in force.
