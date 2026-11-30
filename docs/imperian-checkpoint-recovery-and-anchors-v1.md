# Proposed checkpoint recovery CI and durable consumer anchors v1

Proposal against published #54 `2b801a7` and #55 `ba90384`. No push, live database,
deployment, migration execution, login/payment activation or Genesis permission
change. Three disposable CI databases are proposed; none are provisioned here.

## Durable consumer minimum, separate from checkpoint custody

`migrations/imperian-consumer-anchor-v1.sql` defines a separately protected consumer
database outside journal AND checkpoint-custody restore scopes. In the full future
membership system this is a fourth database boundary: membership, journal, custody,
consumer anchors. The proposed recovery job exercises the latter three only.

An owner-approved consumer UUID is immutably bound to one stream/epoch. It stores
the minimum accepted custody revision/hash, an optimistic version and append-only
advancement audits with database time and session identity. The migration seeds no
roles, consumers or roots. A dedicated NOLOGIN owner and separately approved
initialization/grants are required. Explicit zero bootstrap is only for a new,
audited consumer; missing rows never initialize themselves. Existing consumers
must start from independently verified retained evidence, not a guessed zero.

`PgConsumerAnchor` requires injected exclusive connected reader/writer clients;
there is no database URL factory, route or environment flag. Runtime grants are
schema USAGE plus EXECUTE `read_anchor(uuid)` for `consumer_anchor_reader`, and
EXECUTE `advance_anchor(uuid,uuid,uuid,bigint,bigint,text,bigint,text)` for
`consumer_anchor_writer`. No table/DDL, reset/delete or audit-edit privileges are
granted. PUBLIC gets no schema/table/function privileges. Roles and grants are
created only in test fixtures. SECURITY DEFINER functions pin `pg_catalog`.

Advancement locks the consumer row and checks stream/epoch, previous version and
previous revision/hash. Lower revisions or equal-revision forks fail; accepting
the same root is an idempotent no-op with no extra audit. Competing stale writers
fail compare-and-swap. Root update and advancement audit commit atomically with
`synchronous_commit=on`; readers use repeatable-read snapshots. The private writer
is trusted authority: SQL cannot verify custody signatures on its own.

## Custody verification, anchor commit, then membership ACK

`beginAnchoredCheckpoint` reads the durable minimum before minting a custody
request. `resolveAndAnchorCheckpoint` performs the following private sequence:

1. Read the fixed consumer binding and retained minimum. Missing/unavailable
   anchor storage fails before reading custody; there is no zero fallback.
2. Resolve the latest committed checkpoint for the request using the existing
   complete custody-history, source-signature, freshness and journal checks against
   that minimum. A self-reported current custody root cannot replace the minimum.
3. Commit the accepted custody root and audit in the external consumer store.
   An uncertain COMMIT response returns no proof. Retry rereads durable state and
   resolves the existing custody record; it never re-signs or duplicates an audit.
4. Resolve again against the committed anchor and require the same custody head.
   Expiry, journal movement or a superseding checkpoint during COMMIT withholds
   proof. A committed anchor is never rewound to make a retry succeed.
5. Return `ANCHORED_CHECKPOINT_ONLY`. This is verified evidence, not paid access.

The new private `acknowledgeCustodied` wrapper invokes this sequence before the
existing membership verifier/ACK transaction. Thus a crash after anchor COMMIT but
before ACK can retry safely, while a failed/unknown anchor write performs no ACK.
The existing low-level `acknowledgeVerified` remains for explicit trusted callers
and legacy tests; a future production verifier must use the custodied entry point
and must not expose either credential or entry point to a relay/browser/bot.

The ACK ordering unit test uses a recording membership SQL stub. Existing real
membership/outbox SQL tests remain unchanged. This patch does NOT claim a tested
four-database membership reconstruction or a deployed verifier service. Historical
receipts and current expiry/revocation remain separate eligibility requirements.

## Proposed contained PostgreSQL recovery job

`postgres-checkpoint-recovery` uses three PostgreSQL 16 service containers on fixed
loopback ports 5432/5433/5434 with distinct test database names, run/side/disposable
labels and CI-only credentials. Entry refuses ordinary/local/self-hosted contexts,
live database settings, alternate URLs and shared/non-full container IDs BEFORE
Docker, network, SQL or file operations. Inspection verifies all three identities,
images, labels, database names and published ports before mutation.

Docker commands target only those verified containers. Backups use fixed old/current
slots inside each container, schema-scoped custom-format dumps and transactional
`pg_restore --exit-on-error --no-owner --no-privileges`. Drops are restricted to
the three fixed test schemas. No external export file or caller path is accepted.

The proposed 12 assertion groups cover restricted concurrent anchor writers; two
issued/anchored source cuts; actual stop/start of all three clusters; exact survival
of requests/checkpoints/floors/anchors/audits; old journal, old custody and joint old
restores; held anchor-store recovery; missing binding; unknown anchor COMMIT;
unavailable writes; expiry during COMMIT; and final definitions/privileges/holds.
Restart checks compare increasing postmaster times and unchanged cluster IDs,
require outage reads to reject, and compare every stored row before/after restart.

Before every restore, the CI-only consumer gate closes, role connections close,
runtime logins become NOLOGIN and fresh connections must fail. Owner-only fixture
qualification can inspect/reconstruct test state while consumers remain held.
Only exact current snapshot comparison, pinned function definitions, PUBLIC
revocation, exact restricted grants, the retained anchor witness and a newly issued
and anchored proof allow the test harness to reopen. The suite finishes held with
runtime logins disabled. This gate is test code, not a production feature flag.

The same 11-group matrix runs locally against three file-backed embedded engines,
using logical SQL row replacement instead of pg_dump/pg_restore. Their reopen is
not a server restart. Docker scoping and refusal tests use a fake runner; ordinary
local invocation of the real entry point refuses. The new PostgreSQL job cannot
have run until a separately approved push; no live resources are used.

## Own-anchor disaster boundary and remaining release holds

A consumer anchor protects against rollback of journal and custody only while its
own protected store retains the accepted minimum. Restoring all three databases to
a mutually consistent old state cannot be detected from those same old records
alone. NOLOGIN/consumer holds must precede any anchor-store restore, and an operator
must compare against independently protected latest evidence before reopening.
The CI recovery witness is synthetic runner memory; it is NOT a production durable
offsite witness. Protected hosting, independent backup/PITR policy, external latest
evidence custody and operator disaster qualification still require review. Never
silently reset a lost/old consumer anchor to a current custody read or zero.

Source keys, normalized source events, signing and recovery witnesses are fixtures.
Authenticated source adapters, KMS/HSM transport, host TLS/WAL/failover/PITR, key
incident recovery, real membership reconstruction with the new authority/anchors,
resource limits/archival and independent review remain release blockers. The
existing integrated membership recovery job still uses its synthetic issuer/floor.

No public login, checkout, payment acceptance, entitlement route, subscriber lookup,
bot, account link, Telegram queue, cron, live service or Genesis permission is added.
All branch deployment guards and existing eight PostgreSQL jobs remain unchanged.

## Proposed four-store real membership ACK follow-up

See [four-store recovery and actual ACK CI](imperian-four-store-recovery-ci-v1.md).
The separate proposed job replaces the ACK stub with actual membership SQL and
the existing custodied wrapper for this new fixture, including real restricted
receipt writes and member reconstruction. This three-store job and the older
integrated job remain unchanged. Sources, financial approvals and own-anchor
disaster witnesses remain synthetic; no production recovery service is activated.
