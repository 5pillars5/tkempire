# Proposed private checkpoint issuance and external custody v1

Local review proposal only. No routes, live services, credentials, streams, role
provisioning, activation flags or deployment settings are added. Existing login,
checkout, payment acceptance and subscriber access remain disabled.

## Trust boundary and issuance protocol

`lib/imperian-checkpoint-authority.js` provides injected protocol operations;
`migrations/imperian-checkpoint-custody-v1.sql` defines a third PostgreSQL database
outside membership and journal backup/restore scope. Its owner must be a dedicated
NOLOGIN role; migrations do not create that role, runtime grants or stream rows.
Production execution and initialization require a separately reviewed plan.

1. Pin stream, epoch, issuer and four independently controlled Ed25519 source key
   rings. Supply the minimum accepted custody receipt `{revision,hash}` from a
   separately protected durable consumer/operator store. Zero is an explicit
   first-bootstrap decision only; never automatically reset to zero after failure.
2. `beginCheckpoint` verifies the complete custody history against that anchor,
   then durably mints a random single-use 256-bit request nonce tied to its head.
   Requests expire in 120 seconds; concurrent head changes require a fresh request.
3. Obtain nonce-bound signed source cuts from PRICING, USDC_POLYGON, XMR and
   MEMBERSHIP. Each binds stream/epoch, authority/key identity, monotonic source
   revision, cursor, normalized event count and SHA256 event-set commitment.
   Empty sources still need signed zero-event evidence. The authority must derive
   completeness from its independent authoritative records, never by signing the
   journal's own summary. Cutoff alignment and complete normalized event production
   remain responsibilities of the unimplemented source adapters.
4. `issueCheckpoint` verifies all four reports, freshness, pinned identities,
   journal chain, duplicates, custody floor and exact per-source event sets before
   invoking the injected signing callback. Signature domains are
   `IMPERIAN_SOURCE_CUT_V1` and existing `IMPERIAN_CHECKPOINT_V1`, each followed by
   a newline and canonical JSON. Counts and revisions are decimal strings.
5. Validate the returned signature and existing complete-journal verifier result.
   Atomically consume the request, append the signed checkpoint plus reports,
   advance the receipt hash chain and monotonic journal/source floors in custody.
   SQL row locking and compare-and-swap allow only one competing head advancement.
   The write transaction requires `synchronous_commit=on`. Return no checkpoint
   until COMMIT acknowledgment, freshness recheck and a fresh journal read succeed.
6. Persist the returned receipt anchor outside all three restore scopes before
   authorizing downstream use. Never substitute a current custody read for the
   previously retained minimum anchor. Custody is external to the journal; its own
   rollback is detectable only relative to independent retained evidence.

`resolveCheckpoint` handles a lost COMMIT response by reading the exact durable
record for that nonce, without signing again. It returns only the latest, still
fresh checkpoint after journal verification. An expired or superseded checkpoint
requires a new request and source reports. If the journal advances while custody
commits, the committed record remains an audit fact but the response is withheld;
the caller must advance its verified anchor and obtain a fresh checkpoint.

## Persistence, permissions and failure behavior

Custody stores immutable-by-runtime record text, a server-computed SHA256 receipt
chain, source frontiers and journal floor. Readers verify canonical records,
signatures, sequence, anchor, monotonicity and final root on every bounded read.
Signature verification occurs in the private issuer and readers, not SQL. The
issuer database credential is therefore trusted write authority: SQL restrictions
alone do not establish authenticity. Corrupted or forged evidence fails closed.

The proposed runtime grants are schema USAGE plus function EXECUTE only:

| Role | Functions |
| --- | --- |
| checkpoint_requester | mint_request |
| checkpoint_issuer | commit_issue |
| checkpoint_reader | read_head, read_records, read_request |
| imperian_auth_runtime | none |

Runtime roles have no table/DDL grants, superuser, role/database creation,
replication, RLS bypass or role memberships. Functions are SECURITY DEFINER with
`search_path=pg_catalog`; PUBLIC gets no schema/table/function privileges. Supply
exclusive connected clients, never a pool whose transaction queries may hop
connections. Deployment must separately establish owner and function-only grants.

Missing custody, stale evidence, unknown/revoked keys, source regression, journal
or custody rollback, same-revision conflicting facts and uncertain writes block
issuance. Read transactions use repeatable-read snapshots. No network retry can
silently create a replacement checkpoint for a consumed request.

Active issuer and four source keys must be distinct. Explicit rotation retains
RETIRED historical keys while only the active key can sign fresh evidence;
REVOKED keys reject history too and hold the stream for reviewed recovery. No
automatic history rewrite, epoch reset, key administration or revocation override
is provided. Host/source/custody clocks must be monitored; future skew is limited
to 30 seconds, source validity to 120 seconds, checkpoint validity to at most 90
seconds and no later than request, source or issuer-key expiry.

## Evidence and remaining release holds

The new tests use independent in-memory source key pairs and normalized source
event fixtures. File-backed embedded databases exercise reopen durability, signed
issuance, omissions, fabricated events, replay, stale reports, monotonicity, lost
commit acknowledgment, role boundaries, key rotation/revocation and independently
anchored rollback detection. The proposed `postgres-checkpoint-custody` CI job
uses two disposable PostgreSQL 16 services and also tests competing issuers. It
does not provision a live database. Reopening clients is not a PostgreSQL server
restart or physical disaster test. Existing integrated membership recovery CI and
its synthetic checkpoint fixtures remain unchanged.

Production is still blocked on independently authenticated source adapters and
complete source cutoffs; protected KMS/HSM signer transport and authorization;
durable consumer anchor persistence; separated custody hosting, backup controls,
restricted-role initialization and genuine restart/restore qualification; operator
recovery/key-rotation procedures; monitoring and independent review. The proposal
does not wire the issuer to membership reconciliation, login or subscriber lookup.

Current bounds are 10,000 journal events/16 MiB and 1,000 custody records/16 MiB;
records are at most 256 KiB. Reaching a bound holds issuance. Full-history reads
and retained requests require a reviewed archival/compaction and resource-control
design before sustained production use; never prune or reset the anchor to bypass
these limits. A retained checkpoint proves a verified historical cut, not current
payment finality, entitlement, live permission or permission to send Telegram.

No payments, login, delivery, merge or deployment is authorized by this protocol.

## Proposed durable consumer anchor and recovery follow-up

See [checkpoint recovery and consumer anchors](imperian-checkpoint-recovery-and-anchors-v1.md).
The follow-up adds an injected separately stored consumer minimum and a private
custody/anchor-before-ACK wrapper, plus a proposed three-service restart/restore
job. Hosted custody, source/signing services, own-anchor disaster qualification
and full membership recovery integration remain unqualified and disabled.
