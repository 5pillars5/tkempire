-- Follow-up to membership-v1. No roles, stream binding or live activation seeded.
BEGIN;
CREATE TABLE imperian_membership.journal_binding (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 stream_id uuid NOT NULL,
 epoch uuid NOT NULL
);
CREATE TABLE imperian_membership.outbox (
 event_id uuid PRIMARY KEY REFERENCES imperian_membership.audit_events,
 outbox_order bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 wallet_address text NOT NULL REFERENCES imperian_membership.members,
 kind text NOT NULL CHECK (kind IN ('CREDIT_COMMITTED','MEMBERSHIP_REVOKED')),
 occurred_at text NOT NULL,
 payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object' AND octet_length(payload::text)<=200000)
);
CREATE TABLE imperian_membership.journal_receipts (
 event_id uuid PRIMARY KEY REFERENCES imperian_membership.outbox,
 stream_id uuid NOT NULL,
 epoch uuid NOT NULL,
 sequence bigint NOT NULL CHECK (sequence>0),
 previous_hash text NOT NULL CHECK (previous_hash ~ '^[0-9a-f]{64}$'),
 entry_hash text NOT NULL CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
 checkpoint_sequence bigint NOT NULL CHECK (checkpoint_sequence>=sequence),
 checkpoint_hash text NOT NULL CHECK (checkpoint_hash ~ '^[0-9a-f]{64}$'),
 checkpoint_text text NOT NULL CHECK (octet_length(checkpoint_text) BETWEEN 1 AND 262144),
 checkpoint_sha256 text NOT NULL CHECK (checkpoint_sha256 ~ '^[0-9a-f]{64}$'),
 acknowledged_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 acknowledged_by text NOT NULL DEFAULT session_user,
 UNIQUE(stream_id,epoch,sequence)
);

CREATE FUNCTION imperian_membership.capture_outbox() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE payload jsonb; member_record jsonb; credit_record jsonb; auth_record jsonb; price_record jsonb; revocation_record jsonb;
BEGIN
 SELECT to_jsonb(m)||jsonb_build_object('locked_max_rate_usdc',m.locked_max_rate_usdc::text)
  INTO STRICT member_record FROM imperian_membership.members m WHERE wallet_address=NEW.wallet_address;
 IF NEW.kind='CREDIT' THEN
  SELECT to_jsonb(c) INTO STRICT credit_record FROM imperian_membership.credits c WHERE authorization_id=NEW.event_id;
  SELECT to_jsonb(a)||jsonb_build_object('rate_usdc',a.rate_usdc::text,'expected_atomic',a.expected_atomic::text,
   'confirmed_atomic',a.confirmed_atomic::text) INTO STRICT auth_record
   FROM imperian_membership.settlement_authorizations a WHERE authorization_id=NEW.event_id;
  SELECT to_jsonb(d)||jsonb_build_object('rate_usdc',d.rate_usdc::text) INTO STRICT price_record
   FROM imperian_membership.price_decisions d WHERE decision_id=auth_record->>'decision_id';
  payload=jsonb_build_object('outbox_schema','1','member',member_record,'credit',credit_record,
   'authorization',auth_record,'price_decision',price_record,'audit',to_jsonb(NEW),
   'transfer_claims',(SELECT jsonb_agg(to_jsonb(t) ORDER BY t.rail,t.transfer_ref)
    FROM imperian_membership.transfer_claims t WHERE authorization_id=NEW.event_id));
 ELSE
  SELECT to_jsonb(r) INTO STRICT revocation_record FROM imperian_membership.revocations r WHERE wallet_address=NEW.wallet_address;
  payload=jsonb_build_object('outbox_schema','1','member',member_record,'audit',to_jsonb(NEW),
   'revocation',revocation_record);
 END IF;
 INSERT INTO imperian_membership.outbox(event_id,wallet_address,kind,occurred_at,payload)
  VALUES(NEW.event_id,NEW.wallet_address,CASE NEW.kind WHEN 'CREDIT' THEN 'CREDIT_COMMITTED' ELSE 'MEMBERSHIP_REVOKED' END,
   to_char(NEW.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),payload);
 RETURN NEW;
END $$;
CREATE TRIGGER membership_outbox_after_audit AFTER INSERT ON imperian_membership.audit_events
 FOR EACH ROW EXECUTE FUNCTION imperian_membership.capture_outbox();

CREATE FUNCTION imperian_membership.read_pending_outbox(p_limit integer)
RETURNS TABLE(event_id_text text,order_text text,stream_text text,epoch_text text,kind_text text,occurred_text text,payload_json jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF p_limit IS NULL OR p_limit<1 OR p_limit>100 THEN RAISE EXCEPTION 'OUTBOX_READ_LIMIT'; END IF;
 IF NOT EXISTS(SELECT 1 FROM imperian_membership.journal_binding) THEN RAISE EXCEPTION 'OUTBOX_JOURNAL_NOT_BOUND'; END IF;
 RETURN QUERY SELECT o.event_id::text,o.outbox_order::text,b.stream_id::text,b.epoch::text,o.kind,o.occurred_at,o.payload
  FROM imperian_membership.outbox o CROSS JOIN imperian_membership.journal_binding b
  WHERE NOT EXISTS(SELECT 1 FROM imperian_membership.journal_receipts r
   WHERE r.event_id=o.event_id AND r.stream_id=b.stream_id AND r.epoch=b.epoch)
  ORDER BY o.outbox_order LIMIT p_limit;
END $$;

-- This role trusts an isolated application verifier. PostgreSQL does not verify
-- the Ed25519 signature here; writer/relay/auth/bot roles MUST NOT get EXECUTE.
CREATE FUNCTION imperian_membership.acknowledge_journal(p_event uuid,p_stream uuid,p_epoch uuid,p_sequence bigint,
 p_previous text,p_hash text,p_event_text text,p_checkpoint_text text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE o imperian_membership.outbox%ROWTYPE; b imperian_membership.journal_binding%ROWTYPE;
 r imperian_membership.journal_receipts%ROWTYPE; expected jsonb; checkpoint jsonb; digest text; head_seq bigint; head_hash text;
BEGIN
 SELECT * INTO STRICT b FROM imperian_membership.journal_binding;
 IF b.stream_id IS DISTINCT FROM p_stream OR b.epoch IS DISTINCT FROM p_epoch THEN RAISE EXCEPTION 'OUTBOX_WRONG_STREAM'; END IF;
 SELECT * INTO STRICT o FROM imperian_membership.outbox WHERE event_id=p_event FOR UPDATE;
 expected=jsonb_build_object('schema_version','1','event_id',o.event_id::text,'source','MEMBERSHIP',
  'source_event_id',o.event_id::text,'kind',o.kind,'occurred_at',o.occurred_at,'payload',o.payload);
 IF p_sequence IS NULL OR p_sequence<1 OR p_previous IS NULL OR p_previous !~ '^[0-9a-f]{64}$'
  OR p_event_text IS NULL OR octet_length(p_event_text)>262144 OR p_event_text::jsonb IS DISTINCT FROM expected THEN
  RAISE EXCEPTION 'OUTBOX_WRONG_EVENT';
 END IF;
 digest=encode(sha256(convert_to('IMPERIAN_JOURNAL_V1'||chr(10)||p_stream::text||chr(10)||p_epoch::text||chr(10)||
  p_sequence::text||chr(10)||p_previous||chr(10)||p_event_text,'UTF8')),'hex');
 IF digest IS DISTINCT FROM p_hash THEN RAISE EXCEPTION 'OUTBOX_WRONG_HASH'; END IF;
 IF p_checkpoint_text IS NULL OR octet_length(p_checkpoint_text)>262144 THEN RAISE EXCEPTION 'OUTBOX_CHECKPOINT_SIZE'; END IF;
 checkpoint=p_checkpoint_text::jsonb->'checkpoint';
 head_seq=(checkpoint->'head'->>'sequence')::bigint;head_hash=checkpoint->'head'->>'hash';
 IF checkpoint->>'schema_version' IS DISTINCT FROM '1' OR checkpoint->>'stream_id' IS DISTINCT FROM p_stream::text
  OR checkpoint->>'epoch' IS DISTINCT FROM p_epoch::text OR head_seq IS NULL OR head_seq<p_sequence
  OR head_hash IS NULL OR head_hash !~ '^[0-9a-f]{64}$' OR (head_seq=p_sequence AND head_hash<>p_hash)
  OR (checkpoint->>'expires_at')::timestamptz IS NULL OR (checkpoint->>'expires_at')::timestamptz<=clock_timestamp()
  OR (checkpoint->>'issued_at')::timestamptz IS NULL OR (checkpoint->>'issued_at')::timestamptz>clock_timestamp()+interval '30 seconds'
  OR (checkpoint->>'issued_at')::timestamptz<clock_timestamp()-interval '120 seconds'
  OR (checkpoint->>'expires_at')::timestamptz>(checkpoint->>'issued_at')::timestamptz+interval '120 seconds' THEN
  RAISE EXCEPTION 'OUTBOX_CHECKPOINT_MISMATCH';
 END IF;
 SELECT * INTO r FROM imperian_membership.journal_receipts WHERE event_id=p_event;
 IF FOUND THEN
  IF r.stream_id=p_stream AND r.epoch=p_epoch AND r.sequence=p_sequence AND r.entry_hash=p_hash AND r.previous_hash=p_previous THEN RETURN 'DUPLICATE'; END IF;
  RAISE EXCEPTION 'OUTBOX_ACK_CONFLICT';
 END IF;
 INSERT INTO imperian_membership.journal_receipts(event_id,stream_id,epoch,sequence,previous_hash,entry_hash,checkpoint_sequence,
  checkpoint_hash,checkpoint_text,checkpoint_sha256) VALUES(p_event,p_stream,p_epoch,p_sequence,p_previous,p_hash,head_seq,head_hash,
  p_checkpoint_text,encode(sha256(convert_to(p_checkpoint_text,'UTF8')),'hex'));
 RETURN 'ACKNOWLEDGED';
END $$;

CREATE OR REPLACE FUNCTION imperian_membership.has_paid_period(p_wallet text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM imperian_membership.members m CROSS JOIN imperian_membership.journal_binding b
  WHERE m.wallet_address=p_wallet AND m.paid_through>clock_timestamp()
  AND NOT EXISTS(SELECT 1 FROM imperian_membership.revocations v WHERE v.wallet_address=m.wallet_address)
  AND EXISTS(SELECT 1 FROM imperian_membership.credits c WHERE c.wallet_address=m.wallet_address
   AND c.period_start<=clock_timestamp() AND c.period_end>clock_timestamp()
   AND NOT EXISTS(SELECT 1 FROM imperian_membership.credits prior WHERE prior.wallet_address=c.wallet_address AND prior.period_end<=c.period_end
    AND NOT EXISTS(SELECT 1 FROM imperian_membership.journal_receipts r
     WHERE r.event_id=prior.authorization_id AND r.stream_id=b.stream_id AND r.epoch=b.epoch))))
$$;
REVOKE ALL ON imperian_membership.journal_binding,imperian_membership.outbox,imperian_membership.journal_receipts FROM PUBLIC;
REVOKE ALL ON FUNCTION imperian_membership.capture_outbox(),imperian_membership.read_pending_outbox(integer),
 imperian_membership.acknowledge_journal(uuid,uuid,uuid,bigint,text,text,text,text) FROM PUBLIC;
COMMIT;
-- No automatic legacy backfill or ACK: pre-migration credits become ineligible.
-- Separate reader: USAGE + read_pending_outbox. Separate trusted verifier: USAGE
-- + acknowledge_journal. Neither has direct table grants or owner membership.
