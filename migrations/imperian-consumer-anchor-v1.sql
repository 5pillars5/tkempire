-- Separate protected consumer database, outside journal AND custody restore scopes.
-- Execute under a dedicated NOLOGIN owner. No roles, consumers or bootstrap rows seeded.
BEGIN;
CREATE SCHEMA imperian_consumer_anchor;
REVOKE ALL ON SCHEMA imperian_consumer_anchor FROM PUBLIC;
CREATE TABLE imperian_consumer_anchor.anchors (
 consumer_id uuid PRIMARY KEY, stream_id uuid NOT NULL, epoch uuid NOT NULL,
 version bigint NOT NULL DEFAULT 0 CHECK(version>=0),
 revision bigint NOT NULL CHECK(revision>=0),
 receipt_hash text NOT NULL CHECK(receipt_hash ~ '^[0-9a-f]{64}$'),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK((revision=0)=(receipt_hash=repeat('0',64)))
);
CREATE TABLE imperian_consumer_anchor.advancements (
 consumer_id uuid NOT NULL REFERENCES imperian_consumer_anchor.anchors,
 version bigint NOT NULL CHECK(version>0),
 previous_revision bigint NOT NULL, previous_hash text NOT NULL,
 revision bigint NOT NULL, receipt_hash text NOT NULL,
 accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 accepted_by text NOT NULL DEFAULT session_user,
 PRIMARY KEY(consumer_id,version),
 CHECK(previous_revision>=0 AND revision>previous_revision),
 CHECK(previous_hash ~ '^[0-9a-f]{64}$' AND receipt_hash ~ '^[0-9a-f]{64}$')
);
CREATE FUNCTION imperian_consumer_anchor.read_anchor(p_consumer uuid)
RETURNS TABLE(stream_text text,epoch_text text,version_text text,revision_text text,hash_text text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT stream_id::text,epoch::text,version::text,revision::text,receipt_hash
 FROM imperian_consumer_anchor.anchors WHERE consumer_id=p_consumer
$$;
CREATE FUNCTION imperian_consumer_anchor.advance_anchor(p_consumer uuid,p_stream uuid,p_epoch uuid,
 p_version bigint,p_revision bigint,p_hash text,p_next_revision bigint,p_next_hash text)
RETURNS TABLE(version_text text,revision_text text,hash_text text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a imperian_consumer_anchor.anchors%ROWTYPE;
BEGIN
 SELECT * INTO STRICT a FROM imperian_consumer_anchor.anchors WHERE consumer_id=p_consumer FOR UPDATE;
 IF a.stream_id IS DISTINCT FROM p_stream OR a.epoch IS DISTINCT FROM p_epoch
  OR a.version IS DISTINCT FROM p_version OR a.revision IS DISTINCT FROM p_revision
  OR a.receipt_hash IS DISTINCT FROM p_hash THEN RAISE EXCEPTION 'ANCHOR_COMPARE_AND_SWAP'; END IF;
 IF p_next_revision IS NULL OR p_next_hash IS NULL OR p_next_hash !~ '^[0-9a-f]{64}$'
  OR (p_next_revision=0)<>(p_next_hash=repeat('0',64)) OR p_next_revision<a.revision
  OR (p_next_revision=a.revision AND p_next_hash<>a.receipt_hash) THEN RAISE EXCEPTION 'ANCHOR_REGRESSION_OR_FORK'; END IF;
 IF p_next_revision>a.revision THEN
  INSERT INTO imperian_consumer_anchor.advancements(consumer_id,version,previous_revision,previous_hash,revision,receipt_hash)
   VALUES(p_consumer,a.version+1,a.revision,a.receipt_hash,p_next_revision,p_next_hash);
  UPDATE imperian_consumer_anchor.anchors SET version=a.version+1,revision=p_next_revision,
   receipt_hash=p_next_hash,updated_at=clock_timestamp() WHERE consumer_id=p_consumer RETURNING * INTO a;
 END IF;
 RETURN QUERY SELECT a.version::text,a.revision::text,a.receipt_hash;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA imperian_consumer_anchor FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA imperian_consumer_anchor FROM PUBLIC;
COMMIT;
-- Reader: EXECUTE read_anchor(uuid). Trusted anchor writer: EXECUTE advance_anchor(...).
-- No table, DDL, initialization, reset, deletion or history-edit rights for runtime roles.
