# Imperian membership storage proposal — disabled, no collections

Status: local proposal against PR #54 head 2e33a2c; not a release approval.
This adds a standalone migration, injected storage class and isolated tests. No
existing route, session response, availability gate, provider, environment setting,
deployment guard or Genesis permission is changed. Login still returns NOT_ENABLED.
No database is provisioned or migrated outside disposable local/CI test fixtures.

## Durable records and transaction boundary

Schema `imperian_membership` contains:

| Record | Purpose |
| --- | --- |
| members | Unique normalized EVM wallet; first credited rate ceiling; paid-through timestamp. A revocation may reserve a wallet before payment, without a ceiling or paid period. |
| price_decisions | Explicit externally approved public rate, validity interval, approval digest. Empty on migration; no default price authorization. |
| settlement_authorizations | Owner-only reviewed input: unique invoice, wallet, rail, canonical payment reference, contributing transfer references, decision, exact native atomic amounts, quote/settlement times, explicit entitlement period and evidence digest. |
| credits | One append-only credit and period per authorization. |
| transfer_claims | Global unique (rail, transfer reference), including every contributing XMR transaction. |
| revocations | Persistent wallet block, independent of login-session revocation; no automatic restoration function. |
| audit_events | Credit/revocation records written within the same transaction, with database session identity. |

`apply_credit(authorization_id)` accepts only an already stored authorization ID,
never caller-supplied wallet, amount, price or paid-through date. It locks the wallet
row, rejects a revocation, validates the approved quote and period, claims payment
references, writes the credit, initializes the ceiling once, advances paid-through
and appends the audit event in one PostgreSQL statement transaction. Failure of any
write rolls back all of them. Duplicate authorization returns DUPLICATE without
extending time. Colliding transfer claims fail and roll back the other wallet too.
Callers must not interpret DUPLICATE as current entitlement: revocation/expiry may
have happened since the original credit. Re-read the entitlement fact separately.

First credit locks the approved quoted rate. Each renewal must equal
`min(original ceiling, approved public rate at quote time)`. A lower renewal does
not lower or replace the original ceiling. Period start must be exactly the later
of prior paid-through and new settlement time; stale/overlapping renewal requests
fail rather than silently adding time twice. Out-of-order settlements require a
separately reviewed reconciliation process. Explicit period end comes from the
trusted authorization; this proposal does not choose calendar-month, grace,
proration, refund or renewal-scheduling policy. Thirty-day test periods are fixtures.
Wallet migration, administrative reinstatement and historical corrections also need
separate approved policy; no automatic unblock, cap reset or credit deletion exists.

`has_paid_period(wallet)` reads database time, a currently covering credited period
and persistent revocation. Missing, expired or revoked records return false;
database errors reject, never allow. It is an INTERNAL storage fact, not wallet
authentication, a public API, a beta approval, or permission to deliver Telegram.
There is no cache and no web/bot consumer in this patch.

## Trust and privilege boundary

Three SECURITY DEFINER functions pin search_path to pg_catalog and qualify all
application tables. PUBLIC has no schema, table or function access. A future
dedicated NOLOGIN owner must own the schema/functions and must not be assumable by
application logins. Provisioning and role grants require separate approval.

- Settlement writer: schema USAGE + EXECUTE apply_credit(uuid), no table rights.
- Entitlement reader: schema USAGE + EXECUTE has_paid_period(text), no table rights.
- Revocation operator: schema USAGE + EXECUTE revoke_member(text,uuid,text) only.
- Wallet-auth role: no membership grants. No role gains Genesis authority.

There is deliberately no price-publishing or settlement-authorization function.
Only the owner can insert trusted input rows in this migration. A future isolated
ingestion role/service needs independently reviewed INSERT-only privileges,
authenticated evidence, invoice binding and financial reconciliation. Application
roles cannot mutate input rows, ceiling, credits, proofs, audit or revocations.
The migration owner remains trusted and can repair data; immutability here is
enforced against application roles, not a malicious database administrator.

Stored hashes do NOT authenticate publishers, providers or approvals. This patch
does not make a settlement real by storing it. A future adapter must independently
validate authenticated observations, destination/treasury, finality, exact invoice
amount, quote FX evidence, settlement time and every counted transfer before
creating the authorization. Only sufficiently confirmed, unlocked, non-double-spent
XMR contributors may enter transfer_refs. No overpayment remainder is automatically
reused. The schema conservatively claims an entire XMR transaction hash; a future
need to split a transaction requires a separately approved output-level model.
USDC requires exact micro-USDC; XMR allows confirmed atomic coverage >= expected.

Approved price validity/cutover and invoice expiration must be decided by a durable
authenticated pricing/invoice service. No caller can use the calculator's default
30 rate as approval. Overlapping decisions, stale approvals and authorization
creation policy still need validation in that future service. Migration seeds none.

## CI and evidence limits

The offline suite executes the actual migration and SQL in persistent embedded
PostgreSQL, switching into restricted writer/reader/operator roles. It covers
price protection, replay, unique claims, expiry, revocation, amount checks, audit
rollback, persistence on reopen, permissions and fail-closed errors.

A proposed separate `postgres-membership` job uses only its disposable PostgreSQL
16 service, a loopback URL and test-only credentials. It also races independent
connections for duplicate credit, competing renewals, and credit versus revocation.
Those tests skip in the embedded engine because it serializes queries. This job
has not run while the proposal is unpushed. Existing auth recovery jobs are retained
unchanged. Connection/embedded-store reopen is not a server restart or restore test.

Before release, add membership-specific server restart/backup recovery evidence and
hosted qualification. An old backup can erase revocations or payment-reference
claims: keep login, crediting and delivery disabled during restore; independently
reconcile all post-backup settlements/revocations before reopening, otherwise
previously used funds or revoked access may reappear. The auth-only restore test
does not qualify this new schema. Do not blindly replay credits after a restore.

The follow-up `postgres-membership-recovery` CI proposal is specified in
`docs/imperian-membership-recovery-ci-v1.md`. It tests actual service stop/start,
old-backup revocation/payment-replay negative controls, blocked runtime roles and
transactional reconstruction from a synthetic complete fixture. It has not run
while unpushed and does not implement a production external reconciliation journal.

## Remaining activation holds

No authenticated pricing/provider adapters, payable invoices, checkout, live login,
public membership lookup, Telegram linking/worker, refunds or scheduler are enabled.
These require reviewed implementation, membership recovery evidence, abuse controls,
operational qualification and explicit operator approval. Any eventual protected
lookup must derive the wallet from a current unrevoked session, never a request
parameter. Delivery must additionally verify independent Telegram opt-in/linking,
source permissions/freshness and its own activation gate at every send attempt.
The current auth recovery and settlement validation remain separate safeguards.
