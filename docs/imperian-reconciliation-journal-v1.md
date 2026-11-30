# Durable reconciliation journal and completeness proposal

Local proposal against #54 6832eb74; aligned #55 base 22a06551. No push or activation.
This adds a standalone journal migration, injected storage/verifier module and tests.
Existing membership/auth migrations, routes, payment validators and guards are unchanged.
No database, stream, role, key, provider, checkpoint service or live migration is provisioned.

## Persistence boundary

Apply `migrations/imperian-reconciliation-journal-v1.sql` only after separate approval,
under a dedicated NOLOGIN owner in an independently protected journal database.
It must NOT share the membership restore/rollback boundary. Restoring both databases
to an older point without an independent trusted floor is unsafe. The migration
seeds no streams or roles. A stream UUID and immutable epoch UUID identify a history;
resetting an epoch is a separately reviewed migration, not a way around missing data.

The heads row serializes appends with FOR UPDATE. Each append requires the expected
sequence/hash and creates the next entry and head in one transaction. The server
computes SHA-256 over the version prefix, stream, epoch, sequence, previous hash and
exact canonical event text. Event IDs and (source, source_event_id) are unique per
stream. Duplicate appends or stale compare-and-swap requests roll back without gaps.

`PgReconciliationJournal` requires an exclusive, already connected client, not a
Pool or connection string. Append forces synchronous_commit=on for its transaction
and acknowledges only after COMMIT. A commit acknowledgement failure is ambiguous:
do not invent a new event/source ID or blindly retry. Resolve it against a verified
journal read/checkpoint. Snapshot reads use REPEATABLE READ READ ONLY, bounded
pagination and entry/byte limits. There is no URL/environment factory or API route.
Hosted WAL/fsync, replication, backup and failure behavior still need qualification.

Application permissions are function-only, with fixed pg_catalog search paths:

- Writer: schema USAGE and EXECUTE append_event; no read, DDL or direct table rights.
- Reader: schema USAGE and EXECUTE read_head/read_entries; no append or table rights.
- Auth, bot and membership runtime roles: no journal grants.
- Owner: trusted and unable to be assumed by application logins. Administrators can
  alter data; hash chains alone do not protect against privileged history replacement.

No UPDATE, DELETE, TRUNCATE or reset function is exposed. PUBLIC has no schema,
table or function access. Actual owner provisioning and grants are not run here.

## Lossless event envelope

Every event has exactly these fields:

    schema_version: "1"
    event_id: canonical lowercase UUID
    source: PRICING | USDC_POLYGON | XMR | MEMBERSHIP
    source_event_id: stable, nonempty source record ID
    kind: PRICE_APPROVED | SETTLEMENT_AUTHORIZED | CREDIT_COMMITTED | MEMBERSHIP_REVOKED
    occurred_at: UTC ISO timestamp with milliseconds
    payload: object of lossless JSON values

Price approval comes from PRICING; settlement authorization from its payment rail;
credit and revocation records from MEMBERSHIP. Payloads preserve the original
invoice/authorization IDs, wallet binding, decision, atomic amounts, transfer refs,
ceilings, periods, evidence and audit identity/timestamps as applicable. Integer
amounts, rates and counters MUST be decimal strings. No JavaScript numbers,
undefined values, sparse arrays, unsafe object keys or malformed Unicode are allowed.
Hash and signature encoding is versioned and deterministic; duplicate/noncanonical
JSON representations are rejected on verification. Payload strings are never
converted to floating point. This envelope does not replace business-schema,
invoice-binding, price-policy or settlement verification.

## Completeness and authentication contract

`verifyCompleteJournal(bundle, signedCheckpoint, policy)` requires explicit policy
from OUTSIDE both restored databases. It has no permissive default policy:

1. Pin the expected stream/epoch, issuer ID, key ID and Ed25519 public key. No public
   key supplied inside the checkpoint is trusted. Signing keys never enter journal
   writer/reader credentials or this application module.
2. Generate a fresh random 32-byte request nonce for each recovery attempt. Obtain
   a signed response bound to that nonce, issued no more than 120 seconds ago and
   expiring within 120 seconds of issue, with at most 30 seconds future clock skew.
3. Independently obtain exact cutoffs for ALL four sources. Compare them to signed
   coverage fields. A truthy complete flag or the journal's own head is insufficient.
4. Supply the last accepted sequence/hash floor from independent durable trusted
   state, never from the same restored journal/backup. Sequence zero with the zero
   hash is allowed only as an explicitly approved bootstrap floor.
5. Verify the pinned-key signature, identities, challenge and freshness; require
   the observed database head to equal the signed head and respect resource limits.
6. Verify the full sequence from genesis without gaps, reordering or duplicate
   identities, every previous/current hash, canonical event text, the floor hash,
   the final head, and signed per-source event counts. An old signed prefix cannot
   hide a newer observed head. An alternate chain cannot replace the trusted floor.

Success returns `VERIFIED_JOURNAL_ONLY` and decoded evidence. It does NOT mutate
membership, issue entitlement, consume an operator approval, or reopen a feature
gate. Re-verification of the same evidence is harmless; callers must separately
control attempt nonce lifecycle, persist accepted floors, freeze/coordinate the
publication cutoff and review reconstruction before any reopening. Concurrent
newer publication requires a new coordinated checkpoint rather than ignoring it.

## Remaining trust and integration work

This implements durable journal storage and verification of completeness RELATIVE
TO independently supplied trusted cutoffs and signed head. It cannot prove that
an issuer included every real payment, approval or revocation. The checkpoint
issuer must independently reconcile those source cutoffs and must not blindly sign
the journal's own head. Source authentication, durable external cutoff/floor custody,
issuer/key rotation and revocation, and completeness attestation transport remain
unimplemented. No real signing service or provider adapter is connected.

The membership transaction is not automatically mirrored to this separate database.
A separately reviewed write-ahead/outbox and acknowledgement protocol is required
to prevent crashes between membership commit and journal persistence. It must
retain stable identities, resolve ambiguous acknowledgements and block access
until the required journal durability condition holds. No cross-database atomicity
is claimed. The current synthetic restore helper is intentionally NOT replaced
by a generic production import utility. A reviewed reconstruction adapter must
validate event business schemas, original ceilings, used transfers and audit
records against verified evidence, then prove complete state before reopening.

The follow-up `docs/imperian-membership-outbox-v1.md` proposes atomic membership
outbox capture, a separately privileged relay/verifier protocol and receipt-gated
internal eligibility. It is not deployed and does not supply a real checkpoint
issuer, external trusted floor custody or production recovery reconstruction.

## Tests and CI evidence limits

Local tests execute the migration/roles and file-backed embedded PostgreSQL storage,
close/reopen it, verify exact amounts, signature/challenge/freshness, source cutoffs,
floor rollback/forks, replay, gaps, tampering, pagination, resource limits and denials.
They test acknowledgement order and error handling without claiming real power-loss
or provider completeness. Only synthetic Ed25519 keys exist in tests.

A proposed `postgres-reconciliation-journal` job uses a disposable PostgreSQL 16
service and loopback test URL. It checks real SQL/hash/role behavior, WAL settings,
pool-independent client reopen, and races independent writers. That concurrency
case skips locally. Existing PostgreSQL auth/membership/recovery jobs are unchanged.
No new GitHub job has run while this proposal remains unpushed. No server restart,
external journal backup/failover or integrated membership restore is newly claimed.

Primitives use [PostgreSQL SHA-256](https://www.postgresql.org/docs/16/functions-binarystring.html)
and [Node crypto signature verification](https://nodejs.org/api/crypto.html#cryptoverifyalgorithm-data-key-signature-callback).
The application protocol itself still requires independent security review.
Login, payments and customer delivery remain disabled pending separate approval.

## Proposed private checkpoint authority and external custody

See [checkpoint issuance and custody](imperian-checkpoint-authority-v1.md) for the
injected issuer, four signed independent source cuts and third-database custody.
This adds no live issuer, provider, endpoint or activation. Existing integrated
recovery fixtures remain synthetic; production recovery must obtain fresh trusted
evidence and retain an independent custody receipt anchor.
