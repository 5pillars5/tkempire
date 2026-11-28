-- Staged storage only. Apply once with a dedicated NOLOGIN migration owner.
-- No roles, grants to application roles, seed approvals, or live activation here.
BEGIN;
CREATE SCHEMA imperian_membership;
REVOKE ALL ON SCHEMA imperian_membership FROM PUBLIC;

CREATE TABLE imperian_membership.members (
 wallet_address text PRIMARY KEY CHECK (wallet_address ~ '^0x[0-9a-f]{40}$'),
 locked_max_rate_usdc integer CHECK (locked_max_rate_usdc IN (30,49,99,199,300)),
 paid_through timestamptz,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK ((locked_max_rate_usdc IS NULL) = (paid_through IS NULL))
);
-- Owner-only inputs. A hash/approval reference is provenance, NOT authentication.
-- No application function can publish prices or authorize settlements.
CREATE TABLE imperian_membership.price_decisions (
 decision_id text PRIMARY KEY CHECK (decision_id ~ '^[0-9a-f]{64}$'),
 rate_usdc integer NOT NULL CHECK (rate_usdc IN (30,49,99,199,300)),
 valid_from timestamptz NOT NULL,
 valid_until timestamptz NOT NULL CHECK (valid_until > valid_from),
 approval_sha256 text NOT NULL CHECK (approval_sha256 ~ '^[0-9a-f]{64}$'),
 CHECK (isfinite(valid_from) AND isfinite(valid_until))
);
CREATE TABLE imperian_membership.settlement_authorizations (
 authorization_id uuid PRIMARY KEY,
 invoice_id uuid NOT NULL UNIQUE,
 wallet_address text NOT NULL CHECK (wallet_address ~ '^0x[0-9a-f]{40}$'),
 rail text NOT NULL CHECK (rail IN ('USDC_POLYGON','XMR')),
 payment_ref text NOT NULL,
 transfer_refs text[] NOT NULL CHECK (cardinality(transfer_refs) BETWEEN 1 AND 100),
 decision_id text NOT NULL REFERENCES imperian_membership.price_decisions,
 rate_usdc integer NOT NULL CHECK (rate_usdc IN (30,49,99,199,300)),
 quoted_at timestamptz NOT NULL,
 quote_expires_at timestamptz NOT NULL CHECK (quote_expires_at > quoted_at),
 settled_at timestamptz NOT NULL CHECK (settled_at >= quoted_at AND settled_at <= quote_expires_at),
 period_start timestamptz NOT NULL,
 period_end timestamptz NOT NULL CHECK (period_end > period_start),
 evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
 expected_atomic numeric NOT NULL CHECK (expected_atomic>0 AND expected_atomic=trunc(expected_atomic) AND expected_atomic<1e40),
 confirmed_atomic numeric NOT NULL CHECK (confirmed_atomic>=expected_atomic AND confirmed_atomic=trunc(confirmed_atomic) AND confirmed_atomic<1e40),
 CHECK (rail<>'USDC_POLYGON' OR (expected_atomic=rate_usdc::numeric*1000000 AND confirmed_atomic=expected_atomic)),
 CHECK (isfinite(quoted_at) AND isfinite(quote_expires_at) AND isfinite(settled_at) AND isfinite(period_start) AND isfinite(period_end)),
 UNIQUE (rail,payment_ref)
);
CREATE TABLE imperian_membership.credits (
 authorization_id uuid PRIMARY KEY REFERENCES imperian_membership.settlement_authorizations,
 wallet_address text NOT NULL REFERENCES imperian_membership.members,
 period_start timestamptz NOT NULL,
 period_end timestamptz NOT NULL CHECK (period_end > period_start),
 credited_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE imperian_membership.transfer_claims (
 rail text NOT NULL,
 transfer_ref text NOT NULL,
 authorization_id uuid NOT NULL REFERENCES imperian_membership.credits,
 PRIMARY KEY (rail,transfer_ref)
);
CREATE TABLE imperian_membership.revocations (
 wallet_address text PRIMARY KEY REFERENCES imperian_membership.members,
 revocation_id uuid NOT NULL UNIQUE,
 reason_sha256 text NOT NULL CHECK (reason_sha256 ~ '^[0-9a-f]{64}$'),
 revoked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE imperian_membership.audit_events (
 event_id uuid PRIMARY KEY,
 wallet_address text NOT NULL REFERENCES imperian_membership.members,
 kind text NOT NULL CHECK (kind IN ('CREDIT','REVOKE')),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 recorded_by text NOT NULL DEFAULT session_user
);

CREATE FUNCTION imperian_membership.apply_credit(p_id uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
 a imperian_membership.settlement_authorizations%ROWTYPE;
 m imperian_membership.members%ROWTYPE;
 d imperian_membership.price_decisions%ROWTYPE;
BEGIN
 SELECT * INTO STRICT a FROM imperian_membership.settlement_authorizations WHERE authorization_id=p_id;
 SELECT * INTO STRICT d FROM imperian_membership.price_decisions WHERE decision_id=a.decision_id;
 INSERT INTO imperian_membership.members(wallet_address) VALUES(a.wallet_address) ON CONFLICT DO NOTHING;
 SELECT * INTO STRICT m FROM imperian_membership.members WHERE wallet_address=a.wallet_address FOR UPDATE;
 -- All writers for a wallet serialize on its durable member row.
 IF EXISTS(SELECT 1 FROM imperian_membership.credits WHERE authorization_id=p_id) THEN RETURN 'DUPLICATE'; END IF;
 IF EXISTS(SELECT 1 FROM imperian_membership.revocations WHERE wallet_address=a.wallet_address) THEN
  RAISE EXCEPTION 'MEMBERSHIP_REVOKED';
 END IF;
 IF a.quoted_at < d.valid_from OR a.quoted_at >= d.valid_until OR a.settled_at > clock_timestamp()
  OR a.rate_usdc <> least(coalesce(m.locked_max_rate_usdc,d.rate_usdc),d.rate_usdc)
  OR a.period_start <> greatest(coalesce(m.paid_through,a.settled_at),a.settled_at) THEN
  RAISE EXCEPTION 'INVALID_CREDIT_POLICY';
 END IF;
 IF (a.rail='USDC_POLYGON' AND (a.payment_ref !~ '^0x[0-9a-f]{64}:(0|[1-9][0-9]*)$'
    OR cardinality(a.transfer_refs)<>1 OR a.transfer_refs[1] IS DISTINCT FROM a.payment_ref))
  OR (a.rail='XMR' AND (a.payment_ref !~ '^xmr:[48][1-9A-HJ-NP-Za-km-z]{94}$'
    OR EXISTS(SELECT 1 FROM unnest(a.transfer_refs) AS t(ref) WHERE ref IS NULL OR ref !~ '^[0-9a-f]{64}$')))
  OR EXISTS(SELECT 1 FROM unnest(a.transfer_refs) AS t(ref) WHERE ref IS NULL)
  OR (SELECT count(DISTINCT ref) FROM unnest(a.transfer_refs) AS t(ref))<>cardinality(a.transfer_refs) THEN
  RAISE EXCEPTION 'INVALID_SETTLEMENT_REFERENCES';
 END IF;
 INSERT INTO imperian_membership.credits VALUES(p_id,a.wallet_address,a.period_start,a.period_end,clock_timestamp());
 INSERT INTO imperian_membership.transfer_claims SELECT a.rail,ref,p_id FROM unnest(a.transfer_refs) AS t(ref);
 UPDATE imperian_membership.members SET locked_max_rate_usdc=coalesce(locked_max_rate_usdc,a.rate_usdc),
  paid_through=a.period_end WHERE wallet_address=a.wallet_address;
 INSERT INTO imperian_membership.audit_events(event_id,wallet_address,kind) VALUES(p_id,a.wallet_address,'CREDIT');
 RETURN 'CREDITED';
END $$;

CREATE FUNCTION imperian_membership.revoke_member(p_wallet text,p_id uuid,p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
 INSERT INTO imperian_membership.members(wallet_address) VALUES(p_wallet) ON CONFLICT DO NOTHING;
 PERFORM 1 FROM imperian_membership.members WHERE wallet_address=p_wallet FOR UPDATE;
 INSERT INTO imperian_membership.revocations(wallet_address,revocation_id,reason_sha256)
  VALUES(p_wallet,p_id,p_reason) ON CONFLICT(wallet_address) DO NOTHING;
 IF FOUND THEN
  INSERT INTO imperian_membership.audit_events(event_id,wallet_address,kind) VALUES(p_id,p_wallet,'REVOKE');
 END IF;
END $$;

-- Internal storage fact, never a public authorization endpoint or delivery grant.
CREATE FUNCTION imperian_membership.has_paid_period(p_wallet text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM imperian_membership.members AS m
  WHERE m.wallet_address=p_wallet AND m.paid_through>clock_timestamp()
  AND NOT EXISTS(SELECT 1 FROM imperian_membership.revocations AS r WHERE r.wallet_address=m.wallet_address)
  AND EXISTS(SELECT 1 FROM imperian_membership.credits AS c WHERE c.wallet_address=m.wallet_address
   AND c.period_start<=clock_timestamp() AND c.period_end>clock_timestamp()))
$$;
REVOKE ALL ON ALL TABLES IN SCHEMA imperian_membership FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA imperian_membership FROM PUBLIC;
COMMIT;
-- Future separate roles: schema USAGE + EXECUTE apply_credit(uuid) for settlement
-- writer; has_paid_period(text) for reader; revoke_member(text,uuid,text) for operator.
-- No direct table grants, owner membership, CREATE, or grants to auth/runtime roles.
