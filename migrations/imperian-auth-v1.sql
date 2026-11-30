-- Apply once with a migration owner; API handlers never run migrations.
BEGIN;
CREATE SCHEMA imperian_auth;
REVOKE ALL ON SCHEMA imperian_auth FROM PUBLIC;
CREATE TABLE imperian_auth.login_nonces (
 nonce_hash text PRIMARY KEY CHECK (nonce_hash ~ '^[0-9a-f]{64}$'),
 domain text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL CHECK (expires_at > created_at)
);
CREATE INDEX login_nonces_expiry ON imperian_auth.login_nonces (expires_at);
CREATE TABLE imperian_auth.sessions (
 session_hash text PRIMARY KEY CHECK (session_hash ~ '^[0-9a-f]{64}$'),
 wallet_address text NOT NULL CHECK (wallet_address ~ '^0x[0-9a-f]{40}$'),
 domain text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
 revoked_at timestamptz
);
CREATE INDEX sessions_expiry ON imperian_auth.sessions (expires_at);
CREATE INDEX sessions_wallet ON imperian_auth.sessions (wallet_address);
REVOKE ALL ON ALL TABLES IN SCHEMA imperian_auth FROM PUBLIC;
COMMIT;
-- An approved runtime role needs schema USAGE; nonce SELECT/INSERT/DELETE;
-- session SELECT/INSERT/UPDATE. No DDL, membership or trading permissions.
