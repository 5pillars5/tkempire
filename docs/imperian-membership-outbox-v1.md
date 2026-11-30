# Membership outbox, journal acknowledgment and eligibility proposal

Follow-up: [checkpoint recovery and durable consumer anchors](imperian-checkpoint-recovery-and-anchors-v1.md)
adds private `acknowledgeCustodied`, which verifies custody and commits the
external consumer minimum before invoking the existing ACK transaction. This
does not deploy a verifier or qualify full membership reconstruction with it.

Local proposal against #54 1d0a3758 and aligned #55 ecb26185. No push, live database,
migration, provider, worker deployment or activation is performed. Existing wallet
routes, session responses, availability/payment gates and deployment guards remain
unchanged. Login continues to return NOT_ENABLED. This is internal storage behavior.

## Migration and atomic boundary

Apply `migrations/imperian-membership-outbox-v1.sql` after membership-v1 only under a
separately approved migration owner. It adds an owner-controlled journal binding,
immutable outbox records and immutable journal receipts, plus a trigger on new audit
events. It seeds no binding, roles or receipts. Missing binding means ineligible.

The existing apply_credit transaction still validates policy, claims transfers,
locks the original ceiling, advances paid-through and writes its audit. The new
AFTER INSERT audit trigger snapshots the member, credit, authorization, approved
price, all claimed transfers and original audit into one outbox event in that SAME
transaction. Revocation snapshots its member/revocation/audit in the same way.
Any enqueue failure aborts the entire credit/revocation transaction. No successful
credit can silently omit its outbox record. Outbox size limits fail closed.

Event ID and source_event_id are the original audit UUID. Source is MEMBERSHIP;
kind is CREDIT_COMMITTED or MEMBERSHIP_REVOKED. The envelope time is UTC milliseconds;
payload timestamps preserve original database precision. Rates and native atomic
amounts are converted to strings IN SQL before JSON decoding, preserving precision.
Outbox order is only a durable queue ordering key; rolled-back identity allocations
may leave gaps and are not journal sequence gaps. Snapshots never change on renewal.

Pre-migration credits have no trustworthy historical outbox snapshot. This migration
does not invent one or auto-acknowledge it: those credits become ineligible until a
separately reviewed legacy reconstruction/backfill. The drafts have no live migration
authorization. Stream/epoch changes also require a reviewed reconciliation procedure;
old receipts do not silently become valid for a new binding.

## Publish and acknowledgment protocol

`publishPending` processes the oldest unacknowledged event:

1. Read the immutable pending record using an outbox-reader credential.
2. Require journal reader/writer stream and epoch to match the owner binding.
3. Read committed journal history. If the identity already exists, require exact
   canonical event text and report ALREADY_JOURNALED. A conflicting identity stops.
4. Otherwise append against the observed journal head. The journal library uses a
   synchronous transaction and acknowledges only after commit. Report
   JOURNALED_PENDING_VERIFICATION; no membership ACK or eligibility is granted.

The relay never receives the membership ACK credential. Unknown append/commit
responses reject; retries use the same stable event ID and read before appending.
They cannot invent new payment, audit or event identities to evade uniqueness.
Multiple relays may race; journal compare-and-swap and uniqueness allow one entry.
No destructive dequeue, expiring lease, daemon, cron or automatic retry loop is added.
The conservative queue stops at an unacknowledged head until evidence is resolved.

`acknowledgeVerified` runs as a separate trusted verifier:

1. Re-read the pending event and current journal snapshot.
2. Run the existing full signed completeness verification using independently
   supplied pinned-key policy, fresh nonce, source cutoffs and trusted hash floor.
3. Require the exact canonical outbox event to be present in that verified history.
4. In a synchronous membership transaction, call acknowledge_journal with the
   event/stream/epoch, sequence, previous/current hash, event text and full signed
   checkpoint. Only after receipt COMMIT report ACKNOWLEDGED or DUPLICATE.

The database rechecks binding, event JSON equality, entry digest, checkpoint
identity/head and current expiry. It retains the signed checkpoint and its SHA-256,
sequence/hash, database timestamp and verifier login for audit. Matching repeated
receipts are idempotent; conflicting receipts fail. A lost receipt-commit response
may mean the receipt already committed: retry/read current state instead of adding
another credit. Unknown results never justify new event IDs or extra paid time.

PostgreSQL does NOT validate Ed25519 signatures in acknowledge_journal. The dedicated
ACK credential is a TRUSTED verification authority, like a restricted financial
publisher. It must be private to the reviewed verifier, never a raw HTTP endpoint,
relay, wallet-auth process, customer or bot. Compromise of that credential is outside
the protections of this function. The JavaScript verifier authenticates evidence
before using it; no real verifier service/key custody is deployed here.

## Eligibility rules

The replacement has_paid_period remains an internal fact, not a customer grant:

- No binding or no covering paid period: false.
- A period becomes eligible only when that credit AND every earlier credit for the
  wallet has a receipt matching the current stream/epoch. An ACK on a later renewal
  cannot bypass an unacknowledged first credit or price-ceiling record.
- An unacknowledged FUTURE renewal does not cancel an already acknowledged current
  period. When the pending period is needed, eligibility is false until it is ACKed.
- Expiry remains enforced by database time. ACK never extends paid time.
- Any persistent revocation denies immediately, even if its outbox cannot publish
  or its receipt is pending. Journaling never delays a local revocation.
- DUPLICATE credit/repeated ACK does not mean current eligibility. Always re-read
  the protected fact; database errors must deny/defer access.

No public membership endpoint or Telegram consumer is connected. Future consumers
must derive identity from current authenticated sessions/account links and check
revocation, opt-in, source validity and independent activation gates at each action.

## Permissions and remaining release holds

New application grants require separate approval: outbox reader gets schema USAGE
and EXECUTE read_pending_outbox only; verifier gets schema USAGE and EXECUTE
acknowledge_journal only. Existing credit/revocation/eligibility roles gain neither.
All have no direct outbox/receipt/binding table grants, DDL or owner membership.
The migration owner remains trusted and NOLOGIN in a future qualified environment.
Relay readers see private wallet/invoice evidence; never pass credentials or payloads
to Telegram, public pages or unredacted logs.

This removes the local credit/outbox atomicity gap and stages the journal/ACK gate.
It does not provide authenticated payment/pricing adapters, a real checkpoint issuer,
durable external floor/cutoff custody, key rotation/revocation or financial truth.
Those services and host/WAL/TLS/credential qualifications remain release blockers.

The current membership restart/restore job still qualifies its v1 synthetic fixture.
It does NOT qualify the new outbox/receipt migration or reconstruction from actual
signed journal evidence. Recovery must freeze all consumers and independently
reconcile pending records, receipts, revocations and trusted floors before reopening;
an old backup may resurrect stale receipts or omit newer revocations. A separately
reviewed full reconstruction and integrated multi-database recovery test is required.
No old backup or apparently successful ACK alone authorizes runtime activation.

The follow-up `docs/imperian-integrated-recovery-ci-v1.md` proposes current-schema
two-service recovery CI with signed journal reconstruction, independent rollback
holds and pending-work recovery. It retains synthetic issuer/cutoff/floor fixtures
and a test-only reconstruction profile; no production recovery service is deployed.

## Tests and CI

The new suite applies membership-v1 plus the follow-up migration and uses a separate
journal database. It tests atomic rollback, persistent pending work and receipts,
lossless snapshots, unavailable journal, lost acknowledgments, invalid proof/binding,
immediate revocation, expiry, renewal ordering and restricted roles. Local tests use
two file-backed embedded PostgreSQL engines; reopen is not a server restart test.

A proposed postgres-membership-outbox job uses two disposable PostgreSQL 16 services,
fixed loopback test URLs and CI-only passwords. It additionally races independent
relays and verifiers; these cases skip locally. Existing PostgreSQL jobs remain
unchanged and continue to test their declared stages. Offline test concurrency is
limited to two to bound memory from multiple embedded engines. The new job has not
run while this proposal remains unpushed. No live database is provisioned.
