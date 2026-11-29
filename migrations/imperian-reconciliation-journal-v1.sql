-- Staged independent journal database; NOT part of the membership restore schema.
-- Dedicated NOLOGIN owner, no application grants or streams seeded by migration.
BEGIN;
CREATE SCHEMA imperian_journal;
REVOKE ALL ON SCHEMA imperian_journal FROM PUBLIC;
CREATE TABLE imperian_journal.heads (
 stream_id uuid PRIMARY KEY,
 epoch uuid NOT NULL,
 sequence bigint NOT NULL DEFAULT 0 CHECK (sequence>=0),
 head_hash text NOT NULL DEFAULT repeat('0',64) CHECK (head_hash ~ '^[0-9a-f]{64}$'),
 CHECK ((sequence=0) = (head_hash=repeat('0',64)))
);
CREATE TABLE imperian_journal.entries (
 stream_id uuid NOT NULL REFERENCES imperian_journal.heads,
 sequence bigint NOT NULL CHECK (sequence>0),
 event_id uuid NOT NULL,
 source text NOT NULL CHECK (source IN ('PRICING','USDC_POLYGON','XMR','MEMBERSHIP')),
 source_event_id text NOT NULL CHECK (length(source_event_id) BETWEEN 1 AND 256),
 kind text NOT NULL CHECK (kind IN ('PRICE_APPROVED','SETTLEMENT_AUTHORIZED','CREDIT_COMMITTED','MEMBERSHIP_REVOKED')),
 previous_hash text NOT NULL CHECK (previous_hash ~ '^[0-9a-f]{64}$'),
 entry_hash text NOT NULL CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
 event_text text NOT NULL CHECK (octet_length(event_text) BETWEEN 1 AND 262144),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (stream_id,sequence),
 UNIQUE (stream_id,event_id),
 UNIQUE (stream_id,source,source_event_id)
);
CREATE FUNCTION imperian_journal.append_event(p_stream uuid,p_epoch uuid,p_expected bigint,p_previous text,p_event text)
RETURNS TABLE(sequence_text text,entry_hash_text text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE h imperian_journal.heads%ROWTYPE; body jsonb; digest text; next_sequence bigint;
BEGIN
 SELECT * INTO STRICT h FROM imperian_journal.heads WHERE stream_id=p_stream FOR UPDATE;
 IF h.epoch IS DISTINCT FROM p_epoch OR h.sequence IS DISTINCT FROM p_expected OR h.head_hash IS DISTINCT FROM p_previous THEN
  RAISE EXCEPTION 'JOURNAL_HEAD_MOVED';
 END IF;
 IF p_event IS NULL OR octet_length(p_event)>262144 THEN RAISE EXCEPTION 'JOURNAL_EVENT_SIZE'; END IF;
 body=p_event::jsonb;
 IF body->>'schema_version' IS DISTINCT FROM '1' OR jsonb_typeof(body->'payload') IS DISTINCT FROM 'object' THEN
  RAISE EXCEPTION 'JOURNAL_EVENT_FORMAT';
 END IF;
 next_sequence=h.sequence+1;
 digest=encode(sha256(convert_to('IMPERIAN_JOURNAL_V1'||chr(10)||p_stream::text||chr(10)||p_epoch::text||chr(10)||
  next_sequence::text||chr(10)||h.head_hash||chr(10)||p_event,'UTF8')),'hex');
 INSERT INTO imperian_journal.entries(stream_id,sequence,event_id,source,source_event_id,kind,previous_hash,entry_hash,event_text)
  VALUES(p_stream,next_sequence,(body->>'event_id')::uuid,body->>'source',body->>'source_event_id',body->>'kind',h.head_hash,digest,p_event);
 UPDATE imperian_journal.heads SET sequence=next_sequence,head_hash=digest WHERE stream_id=p_stream;
 RETURN QUERY SELECT next_sequence::text,digest;
END $$;
CREATE FUNCTION imperian_journal.read_head(p_stream uuid)
RETURNS TABLE(epoch_text text,sequence_text text,head_hash_text text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT h.epoch::text,h.sequence::text,h.head_hash FROM imperian_journal.heads h WHERE h.stream_id=p_stream
$$;
CREATE FUNCTION imperian_journal.read_entries(p_stream uuid,p_after bigint,p_limit integer)
RETURNS TABLE(sequence_text text,previous_hash_text text,entry_hash_text text,event_text text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF p_after<0 OR p_limit<1 OR p_limit>500 OR p_after IS NULL OR p_limit IS NULL THEN RAISE EXCEPTION 'JOURNAL_PAGE_RANGE'; END IF;
 RETURN QUERY SELECT e.sequence::text,e.previous_hash,e.entry_hash,e.event_text FROM imperian_journal.entries e
  WHERE e.stream_id=p_stream AND e.sequence>p_after ORDER BY e.sequence LIMIT p_limit;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA imperian_journal FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA imperian_journal FROM PUBLIC;
COMMIT;
-- Separately approved writer: USAGE + EXECUTE append_event only.
-- Separately approved reader: USAGE + EXECUTE read_head/read_entries only.
-- No UPDATE/DELETE/TRUNCATE/owner membership; no grants to wallet auth or bots.
