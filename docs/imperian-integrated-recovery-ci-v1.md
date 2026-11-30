# Integrated membership/outbox/receipt and journal recovery CI proposal

Local proposal against #54 749a52bb and aligned #55 f8410c2d. Tests, CI fixture
helpers and documentation only. No production library, SQL migration, route,
environment setting, deployment guard, login/payment flag or Genesis permission
changes. No live database is provisioned and no code is pushed by this proposal.

## Current-schema scope

The new postgres-integrated-recovery job applies membership-v1 AND membership-outbox-v1
in one disposable service, and reconciliation-journal-v1 in a second service. It
retains the older v1 recovery job as its declared legacy-stage coverage. Shared
outbox fixture code gains explicit disconnect/resume methods so the new controller
can stop actual servers without rerunning setup or losing the existing data.

Membership backup scope includes all ten tables: price decisions, settlement
authorizations, members, credits, transfer claims, revocations, audits, journal
binding, outbox and receipts. Journal backup scope includes heads and entries.
Numeric rates, atomic amounts, journal sequences and identity counters are exported
as strings before JSON decoding. Original financial audit records are preserved.

## Containment and access holds

Before Docker, network, SQL or file writes, the entry point requires GitHub-hosted
Linux Actions, explicit opt-in, numeric run/attempt IDs, two DISTINCT full container
IDs, fixed loopback test URLs and the hosted runner's expected temporary directory.
It refuses live DATABASE_URL, auth, membership or journal database settings.
Inspection verifies each exact container ID, postgres:16 image, side/run/disposable
labels, database/user/test password and its own published port (5432 or 5433).

No caller-selected database, schema, backup filename or shell command is accepted.
Only fixed old/pending backup slots are allowed inside the verified containers.
Dumps are schema-scoped custom format; restores are transactional with exit-on-error,
no-owner and no-privileges. The only dropped schemas belong to those job services.
The signed synthetic export is created exclusively with mode 0600, fsynced and read
back in runner temporary storage outside BOTH database containers. It contains no
signing private key and is never uploaded. Dumps/export are cleaned when possible;
Actions service cleanup removes disposable containers on exit.

Before any restore, close the CI consumer gate, close role connections, set all
membership/relay/verifier and journal runtime roles NOLOGIN, terminate stragglers,
and prove new connections fail. The gate covers lookup, credits and revocation;
owner reconstruction remains a separately controlled test operation. No production
feature flag is referenced or enabled. Ordinary local invocation refuses immediately.

## Proposed real PostgreSQL assertions (15 groups)

1. Apply both current membership migrations and the journal migration; validate
   separate restricted writer, reader, operator, relay and verifier roles.
2. Make independent old backups containing acknowledged memberships, an expired
   membership and an unacknowledged XMR outbox record.
3. Publish/ACK that pending record, revoke one member, credit/renew another with its
   original ceiling, and publish a final credit without ACK. Seal the complete signed
   journal export and retain its trusted sequence/hash floor outside both databases.
4. Actually stop/start BOTH services. Lookups/journal reads reject the outages;
   postmaster start times increase, cluster identities stay unchanged, and every
   outbox/receipt/journal record survives exactly.
5. Restore membership only. The old acknowledged record can resurrect revoked
   eligibility in raw SQL, but all consumer connections and the CI gate remain blocked.
6. Tamper with a restored receipt digest. Reject reconstruction, roll back every
   partial write and keep consumers blocked.
7. Tamper with an original ceiling. Require complete rollback, including temporary
   trigger changes; the outbox capture trigger must still be enabled afterward.
8. Reconstruct membership from verified current journal events, preserving original
   evidence/outbox/audits and obtaining fresh receipts for missing ACKs. Only after
   full comparison, approved function definitions and restricted grants pass may
   the CI harness reopen. Revoked/expired access and payment reuse remain denied.
9. Restore journal only. Stored membership receipts may still look eligible, but an
   independent source cut and retained floor reject the old journal; reopening fails.
10. Recover the missing journal suffix from the verified sealed export. Require the
    existing prefix to match; never overwrite a fork or discard newer records.
11. Restore both old backups. Their mutual consistency cannot bypass the independent
    retained floor or current source cut. Consumers stay blocked.
12. Tamper with the sealed export. Reject it before appending anything to the journal.
13. Recover journal first, then membership/outbox/receipts. Recheck exact financial
    state, evidence identities, original ceilings, replay claims, revocations and
    receipt eligibility before reopening the CI harness.
14. Commit a new UNPUBLISHED outbox event and make a pending backup. Restore an older
    membership backup that loses it. The known source cut now exceeds journal
    coverage: refuse issuance/reconstruction/reopening rather than inventing an event.
15. Recover that pending work from its trusted pending backup, publish it, obtain a
    fresh complete proof and durable receipt, then qualify/reopen only the CI harness.
    Finish with the gate closed and every runtime role blocked again.

## Reconstruction profile and trust limits

The reconstruction helper is TEST-ONLY, restricted to the current synthetic
MEMBERSHIP outbox producer schema. It is not a generic import tool or production
recovery adapter. It verifies the signed full history against pinned fixture keys,
current source cut and independently retained floor. An external archived export
also needs its original signature and the retained head; a historical signature
alone does not authorize reopening. A fresh fixture attestation is required again.

The profile checks audit/authorization/wallet/price identities, immutable ceilings,
renewal price limits, transfer ownership and revocation ordering. Original SQL
constraints remain active. It inserts missing financial records and exact outbox
snapshots without changing existing evidence. It temporarily disables ONLY the
named outbox capture trigger within the owner reconstruction transaction to avoid
inventing new events from restored audits; it re-enables it before commit and
checks that rollback restores it too. Unexpected or conflicting rows fail comparison.

Existing receipts are validated against original signed checkpoint prefixes and
their stored hashes. Missing receipts receive a NEW attestation under a current
verified checkpoint; no historical ACK timestamp/actor is invented. Qualified
function definitions are compared with the initially applied migration definitions.
PUBLIC function privileges introduced by restore are revoked before role access.

The issuer, current committed-event set, source cutoffs, active key and independent
checkpoint floor remain synthetic CI fixtures outside the restored databases.
The tests do not establish real financial completeness, durable production floor
custody, provider authentication or key-incident recovery. The runner export is not
a production offsite backup service or a power-loss durability qualification.
The owner-only fixture reconstruction must never be exposed as a service or used
to bypass an actual verifier's credentials, business-policy review or release gate.

## Local evidence and remaining holds

Offline safety tests exercise environment refusal, exact Docker command scoping
with a fake runner, ordinary-entry-point refusal, and the SAME 11-case restore
matrix with two file-backed embedded PostgreSQL engines. They reconstruct old data
with SQL, not pg_dump/pg_restore. Engine reopen is not a real server restart.
The proposed GitHub job supplies the real stop/start and dump/restore evidence only
after a separately approved push; it has not run while this proposal is unpushed.

Live checkpoint issuance, durable external checkpoint custody, authenticated pricing
and payment providers, protected membership access, hosted TLS/WAL/failover/PITR,
legacy backfill, key rotation/revocation and independent security review remain
required. No public login, billing, delivery worker or Genesis access is enabled.
