-- THIRD independently protected database. Never include in membership/journal restore.
-- Dedicated NOLOGIN owner; no streams, roles, trust roots or credentials seeded.
BEGIN;
CREATE SCHEMA imperian_checkpoint;
REVOKE ALL ON SCHEMA imperian_checkpoint FROM PUBLIC;
CREATE TABLE imperian_checkpoint.streams (
 stream_id uuid PRIMARY KEY, epoch uuid NOT NULL,
 revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0),
 receipt_hash text NOT NULL DEFAULT repeat('0',64) CHECK(receipt_hash ~ '^[0-9a-f]{64}$'),
 floor_sequence bigint NOT NULL DEFAULT 0 CHECK(floor_sequence>=0),
 floor_hash text NOT NULL DEFAULT repeat('0',64) CHECK(floor_hash ~ '^[0-9a-f]{64}$'),
 frontiers jsonb,
 CHECK((revision=0)=(receipt_hash=repeat('0',64))),
 CHECK((floor_sequence=0)=(floor_hash=repeat('0',64)))
);
CREATE TABLE imperian_checkpoint.requests (
 nonce text PRIMARY KEY CHECK(nonce ~ '^[0-9a-f]{64}$'), stream_id uuid NOT NULL REFERENCES imperian_checkpoint.streams,
 base_revision bigint NOT NULL CHECK(base_revision>=0), base_hash text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '120 seconds',
 consumed_revision bigint
);
CREATE TABLE imperian_checkpoint.records (
 stream_id uuid NOT NULL REFERENCES imperian_checkpoint.streams, revision bigint NOT NULL CHECK(revision>0),
 request_nonce text NOT NULL UNIQUE REFERENCES imperian_checkpoint.requests,
 previous_hash text NOT NULL CHECK(previous_hash ~ '^[0-9a-f]{64}$'),
 receipt_hash text NOT NULL CHECK(receipt_hash ~ '^[0-9a-f]{64}$'),
 record_text text NOT NULL CHECK(octet_length(record_text) BETWEEN 1 AND 262144),
 committed_at timestamptz NOT NULL DEFAULT clock_timestamp(), committed_by text NOT NULL DEFAULT session_user,
 PRIMARY KEY(stream_id,revision)
);
CREATE FUNCTION imperian_checkpoint.mint_request(p_stream uuid,p_epoch uuid,p_revision bigint,p_hash text,p_nonce text)
RETURNS TABLE(created_text text,expires_text text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE s imperian_checkpoint.streams%ROWTYPE; r imperian_checkpoint.requests%ROWTYPE;
BEGIN
 SELECT * INTO STRICT s FROM imperian_checkpoint.streams WHERE stream_id=p_stream FOR UPDATE;
 IF s.epoch IS DISTINCT FROM p_epoch OR s.revision IS DISTINCT FROM p_revision OR s.receipt_hash IS DISTINCT FROM p_hash THEN
  RAISE EXCEPTION 'CUSTODY_HEAD_MOVED'; END IF;
 INSERT INTO imperian_checkpoint.requests(nonce,stream_id,base_revision,base_hash) VALUES(p_nonce,p_stream,p_revision,p_hash) RETURNING * INTO r;
 RETURN QUERY SELECT to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),to_char(r.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
END $$;
-- Only the private verified issuer may call this function. Signatures are checked
-- by the application and again by readers, not by PostgreSQL.
CREATE FUNCTION imperian_checkpoint.commit_issue(p_stream uuid,p_epoch uuid,p_revision bigint,p_previous text,p_text text)
RETURNS TABLE(revision_text text,receipt_hash_text text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE s imperian_checkpoint.streams%ROWTYPE; r imperian_checkpoint.requests%ROWTYPE;
 b jsonb; c jsonb; a jsonb; f jsonb; frontier jsonb='{}'::jsonb; previous_frontier jsonb;
 next_revision bigint; next_sequence bigint; next_hash text; digest text; source_name text;
BEGIN
 SELECT * INTO STRICT s FROM imperian_checkpoint.streams WHERE stream_id=p_stream FOR UPDATE;
 IF s.epoch IS DISTINCT FROM p_epoch OR s.revision IS DISTINCT FROM p_revision OR s.receipt_hash IS DISTINCT FROM p_previous THEN
  RAISE EXCEPTION 'CUSTODY_HEAD_MOVED'; END IF;
 IF p_text IS NULL OR octet_length(p_text)>262144 THEN RAISE EXCEPTION 'CUSTODY_RECORD_SIZE'; END IF;
 b=p_text::jsonb; c=b->'signed_checkpoint'->'checkpoint';next_revision=s.revision+1;
 IF b->>'schema_version' IS DISTINCT FROM '1' OR b->>'custody_revision' IS DISTINCT FROM next_revision::text
  OR b->>'previous_receipt_hash' IS DISTINCT FROM s.receipt_hash OR c->>'schema_version' IS DISTINCT FROM '1'
  OR c->>'stream_id' IS DISTINCT FROM p_stream::text OR c->>'epoch' IS DISTINCT FROM p_epoch::text THEN RAISE EXCEPTION 'CUSTODY_RECORD_IDENTITY'; END IF;
 SELECT * INTO STRICT r FROM imperian_checkpoint.requests WHERE nonce=c->>'request_nonce' AND stream_id=p_stream FOR UPDATE;
 IF r.consumed_revision IS NOT NULL THEN RAISE EXCEPTION 'CUSTODY_REQUEST_USED'; END IF;
 IF r.base_revision<>s.revision OR r.base_hash<>s.receipt_hash OR r.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'CUSTODY_REQUEST_STALE'; END IF;
 IF (c->>'issued_at')::timestamptz IS NULL OR (c->>'expires_at')::timestamptz IS NULL
  OR (c->>'issued_at')::timestamptz<r.created_at-interval '1 second' OR (c->>'issued_at')::timestamptz>clock_timestamp()+interval '30 seconds'
  OR (c->>'expires_at')::timestamptz<=clock_timestamp() OR (c->>'expires_at')::timestamptz>r.expires_at
  OR (c->>'expires_at')::timestamptz>(c->>'issued_at')::timestamptz+interval '120 seconds' THEN RAISE EXCEPTION 'CUSTODY_CHECKPOINT_TIME'; END IF;
 next_sequence=(c->'head'->>'sequence')::bigint;next_hash=c->'head'->>'hash';
 IF next_sequence IS NULL OR next_sequence<s.floor_sequence OR next_hash IS NULL OR next_hash !~ '^[0-9a-f]{64}$'
  OR (next_sequence=s.floor_sequence AND next_hash<>s.floor_hash) THEN RAISE EXCEPTION 'CUSTODY_FLOOR_REGRESSION'; END IF;
 IF jsonb_typeof(b->'source_reports') IS DISTINCT FROM 'array' OR jsonb_array_length(b->'source_reports')<>4 THEN RAISE EXCEPTION 'CUSTODY_SOURCES'; END IF;
 FOREACH source_name IN ARRAY ARRAY['PRICING','USDC_POLYGON','XMR','MEMBERSHIP'] LOOP
  SELECT value->'attestation' INTO STRICT a FROM jsonb_array_elements(b->'source_reports')
   WHERE value->'attestation'->>'source'=source_name;
  IF a->>'stream_id' IS DISTINCT FROM p_stream::text OR a->>'epoch' IS DISTINCT FROM p_epoch::text
   OR a->>'request_nonce' IS DISTINCT FROM r.nonce OR a->>'event_count' IS DISTINCT FROM c->'event_counts'->>source_name
   OR a->>'revision' IS NULL OR a->>'cursor' IS NULL OR a->>'events_sha256' IS NULL THEN RAISE EXCEPTION 'CUSTODY_SOURCE_IDENTITY'; END IF;
  f=jsonb_build_object('revision',a->>'revision','cursor',a->>'cursor','event_count',a->>'event_count','events_sha256',a->>'events_sha256');
  IF (a->>'revision')::bigint<0 THEN RAISE EXCEPTION 'CUSTODY_SOURCE_REVISION'; END IF;
  previous_frontier=s.frontiers->source_name;
  IF previous_frontier IS NOT NULL AND ((a->>'revision')::bigint<(previous_frontier->>'revision')::bigint
   OR ((a->>'revision')::bigint=(previous_frontier->>'revision')::bigint AND f IS DISTINCT FROM previous_frontier)) THEN RAISE EXCEPTION 'CUSTODY_SOURCE_REGRESSION'; END IF;
  frontier=frontier||jsonb_build_object(source_name,f);
 END LOOP;
 digest=encode(sha256(convert_to('IMPERIAN_CUSTODY_V1'||chr(10)||p_stream::text||chr(10)||p_epoch::text||chr(10)||
  next_revision::text||chr(10)||p_previous||chr(10)||p_text,'UTF8')),'hex');
 INSERT INTO imperian_checkpoint.records VALUES(p_stream,next_revision,r.nonce,p_previous,digest,p_text,clock_timestamp(),session_user);
 UPDATE imperian_checkpoint.requests SET consumed_revision=next_revision WHERE nonce=r.nonce;
 UPDATE imperian_checkpoint.streams SET revision=next_revision,receipt_hash=digest,floor_sequence=next_sequence,floor_hash=next_hash,frontiers=frontier WHERE stream_id=p_stream;
 RETURN QUERY SELECT next_revision::text,digest;
END $$;
CREATE FUNCTION imperian_checkpoint.read_head(p_stream uuid)
RETURNS TABLE(epoch_text text,revision_text text,receipt_hash_text text,floor_sequence_text text,floor_hash_text text,source_frontiers jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT epoch::text,revision::text,receipt_hash,floor_sequence::text,floor_hash,frontiers FROM imperian_checkpoint.streams WHERE stream_id=p_stream
$$;
CREATE FUNCTION imperian_checkpoint.read_records(p_stream uuid,p_after bigint,p_limit integer)
RETURNS TABLE(revision_text text,previous_hash_text text,receipt_hash_text text,record_text text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF p_after IS NULL OR p_after<0 OR p_limit IS NULL OR p_limit<1 OR p_limit>200 THEN RAISE EXCEPTION 'CUSTODY_READ_LIMIT'; END IF;
 RETURN QUERY SELECT r.revision::text,r.previous_hash,r.receipt_hash,r.record_text FROM imperian_checkpoint.records r
  WHERE r.stream_id=p_stream AND r.revision>p_after ORDER BY r.revision LIMIT p_limit;
END $$;
CREATE FUNCTION imperian_checkpoint.read_request(p_stream uuid,p_nonce text)
RETURNS TABLE(base_revision_text text,base_hash_text text,created_text text,expires_text text,consumed_text text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT base_revision::text,base_hash,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),consumed_revision::text
 FROM imperian_checkpoint.requests WHERE stream_id=p_stream AND nonce=p_nonce
$$;
REVOKE ALL ON ALL TABLES IN SCHEMA imperian_checkpoint FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA imperian_checkpoint FROM PUBLIC;
COMMIT;
-- Separate requester: mint_request. Private issuer: commit_issue. Read-only
-- verifier: read_head/read_records/read_request. No direct table/DDL grants.
