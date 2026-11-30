# Proposed four-store recovery and actual membership ACK CI v1

Local proposal against #54 `1535d83` and aligned #55 `34088d3`. Tests, isolated CI
and documentation only. No production library, migration, route, activation flag,
dependency or deployment guard changes. No push, live provisioning, deployment,
login/payment activation or Genesis permission change is performed.

## Boundary closed by this proposal

The previous checkpoint recovery job qualifies journal/custody/consumer-anchor
storage, but its ACK-ordering unit test records membership SQL through a stub.
The older integrated membership recovery fixture uses a synthetic checkpoint
issuer/floor. This NEW job joins the existing application libraries with actual
membership-v1 AND membership-outbox-v1 SQL, journal-v1, custody-v1 and consumer
anchor-v1 in four separately scoped PostgreSQL 16 services.

It calls the unchanged `applyCredit`, `publishPending`, checkpoint issuance,
`resolveAndAnchorCheckpoint`, `acknowledgeCustodied` and `hasPaidPeriod` paths.
There is no fake membership client and no owner-generated receipt insertion.
Every stored receipt must name `journal_ack` as its SQL session actor and reference
an actual signed checkpoint in verified custody history. Ordinary credits,
revocations, publication and ACKs use separate restricted runtime roles.

This job supplements all nine existing PostgreSQL jobs; it replaces none. The
five added offline tests cover containment and the same recovery matrix against
four file-backed embedded engines. Embedded reopen and logical SQL row restore
are not PostgreSQL server restart or pg_dump/pg_restore evidence. The new hosted
job is unrun at proposal time; later results must be tied to exact published heads.

## Containment before destructive test work

The real entry point refuses ordinary/local/self-hosted execution and existing
live/other-suite connection settings before Docker, network or database mutation.
It requires GitHub-hosted Linux Actions, explicit opt-in, numeric run/attempt IDs,
four DISTINCT full container IDs and exact CI-only loopback database URLs on ports
5432/5433/5434/5435. Docker inspection verifies IDs, postgres:16 image, disposable/
side/run labels, exact test database names/credentials and published ports.

Commands use argument arrays, fixed schemas, fixed old/current backup slots, and
a pending slot only for membership. Custom-format backups stay inside those
containers. Restores use `--single-transaction --exit-on-error --no-owner
--no-privileges`; only the verified side's fixed test schema may be dropped.
There is no caller-selected database, schema, backup path or shell command.
Runner service cleanup contains a failure; normal cleanup removes fixed dumps.

## Real four-store flow and restore qualification

The fixture seeds explicitly approved test-only price/settlement inputs, applies
real credits and records their committed SQL outbox envelopes outside all stores.
Four distinct source keys attest those producer records independently of journal
reads. The PRICING/USDC/XMR journal source sets are explicitly signed empty cuts in
this profile: their authorization facts are nested in the real MEMBERSHIP outbox
payloads. This does NOT authenticate financial providers or qualify live source
adapters. A source cut includes unpublished committed work, so losing that work
cannot be hidden by presenting a mutually matching old journal and membership DB.

The existing private authority commits a checkpoint to custody. The actual
custodied ACK wrapper verifies it, commits the consumer minimum, rechecks freshness
and writes the membership receipt through restricted `journal_ack`. Eligibility
must remain false until the real ACK transaction commits; an anchor alone is not
membership. Expired/revoked periods, original ceilings and global transfer claims
remain enforced by the actual functions and constraints.

Before any restore, the CI-only consumer gate closes, all runtime connections
close, logins become NOLOGIN and new connections must fail. Owner-only test
qualification reads proof stores and reconstructs missing financial/outbox rows
from the verified current journal. It preserves original evidence; conflicting
ceilings or receipts abort and roll back all membership writes and trigger changes.
The outbox capture trigger is temporarily disabled only within that owner
transaction, then re-enabled before validation/commit; rollback must restore it.

Missing receipts are NOT inserted by reconstruction. After source/custody/anchor,
member-state, function-definition and grant checks, only the restricted verifier
login `journal_ack` is temporarily allowed to connect while customer/credit/
revocation roles and the consumer gate remain closed. It invokes the actual
`acknowledgeCustodied` function for each pending event. Only full comparison and
fresh custodied/anchored evidence permit the CI harness to reopen runtime roles.
The suite finishes with every runtime login and consumer gate held again.

Journal repair accepts only the exact original prefix and a sealed-in-memory
export whose historical signature is present in verified custody. Historical
signature verification is for archive integrity only. Current independent source
commitments and a NEW fresh checkpoint are required again before reopening.
Unpublished events cannot be reconstructed from that archive; their trusted
pending membership backup is required. Reconstruction is a CI-only profile for
these MEMBERSHIP outbox payloads, not a production import/restore service.

## Nineteen assertion groups

1. Real atomic membership credit/outbox writes and ineligibility before ACK,
   including large exact XMR amounts and multiple transfer claims.
2. Actual restricted ACK actor/permissions; revocation, expiry, immutable maximum,
   future renewal and global transfer replay protection.
3. Actual stop/start of ALL FOUR servers, failed outage reads, increasing postmaster
   times, unchanged cluster IDs, exact row survival and fresh qualification.
4. Old membership backup can resurrect raw eligibility but never reopen consumers.
5. Tampered stored receipt aborts reconstruction without partial member/outbox writes.
6. Conflicting original ceiling aborts and restores trigger state transactionally.
7. Real member reconstruction and missing receipts through the custodied ACK path.
8. Journal rollback/tampered archive rejection and verified prefix repair before ACK.
9. Custody rollback rejection against the independent consumer minimum.
10. Joint member/journal/custody rollback rejection with retained anchor evidence.
11. Anchor-store restore held until comparison with separate latest evidence.
12. All-four old stores stay held until external witness-based recovery, never zero reset.
13. Lost unpublished outbox requires its trusted pending backup, publication and ACK.
14. Unknown journal append COMMIT retries the same identity without duplicate entries.
15. Unknown custody COMMIT resolves the existing request before real member ACK.
16. Unknown anchor COMMIT writes no membership receipt or eligibility until retry.
17. Failure before ACK COMMIT rolls back the receipt while retaining its durable anchor.
18. Lost ACK COMMIT response retries idempotently with one receipt/credit/claim set.
19. Exact evidence, restricted definitions/grants and final held runtime state.

## Trust limits and release holds

The normalized producer oracle, source private keys, approved financial inputs,
archive and latest own-anchor recovery witness are synthetic runner memory. The
job does not implement a durable offsite witness, KMS/HSM signer, authenticated
financial source, hosted TLS/WAL/PITR/failover qualification or production recovery
operator service. Restoring all four mutually old copies cannot prove currency
from those old copies alone; actual anchor-store recovery requires independently
protected latest evidence and an operator hold. No automatic bootstrap/reset is added.

The bounded financial projection, fixture authorization, row snapshots and embedded
restore reuse existing CI utilities. The legacy fixture's synthetic issuer,
low-level ACK shortcut, reconstruction and reopen functions are NOT called.
Sources and signing remain test authorities; actual membership persistence and ACK
are real SQL under the existing migrations. Passing this job closes an integration
test gap, not the separate production source-authenticity or operational gates.

Protected login/membership/billing services, independent security/financial review,
current-main refresh, legacy backfill, archival/resource controls, Telegram identity/
permission/source verification, linking/opt-in and reliable delivery remain blockers.
No invoice, payment, entitlement endpoint, subscriber bot, delivery queue or Genesis
write permission is enabled by these tests.
