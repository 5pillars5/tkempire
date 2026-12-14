# Architect's Intelligence Vault v1 — standalone synthetic research

**NOT INSTALLED · NOT PUBLIC · NO REAL AUTHENTICATION GATEWAY · NO LIVE DATA**

Owner requested an owner-only intelligence section. Proposed future host vault.tkempire.io, not configured. This prototype lives only under research/, is not imported by any public Vercel handler, has no listener or installer, and refuses non-synthetic snapshots. Public repository contains code and invented test records only. Never commit real intelligence, secrets, session data, or private identity identifiers.

## Architecture and trust boundary
- Future separately approved OIDC identity gateway performs issuer signature, audience, state, nonce, PKCE and actual MFA assurance validation, binds immutable issuer+subject to Colby's owner identity (not an email alone). Gateway then issues a short-lived server-to-server HMAC assertion with explicit audience, subject, auth time, expiry and one-use jti. This prototype validates the assertion and requires signed MFA indication; it does NOT implement OIDC or actual MFA enrollment. A future production gateway must independently qualify its assurance mapping, key custody, replay controls and ingress. No browser-supplied identity headers trusted. No actual gateway, domain, secrets or account created.
- Server-only opaque sessions: 15 min absolute / 5 min idle, Secure HttpOnly SameSite Strict host-only cookie, logout CSRF + origin check, deny unknown routes, exact host and trusted HTTPS scheme, no public caching, no external frontend assets. Session storage is bounded single-process memory only; restart revokes sessions. Replay state also resets on restart; production requires durable atomic replay protection or rotation/expiry policy, shared session storage if multiworker. Production must strip inbound assertion headers and restrict exchange to the trusted gateway, use TLS, restrict direct origin access, add request timeouts/rate limits/audit logs and enforce secure proxy configuration. Never trust public forwarded headers.
- Private storage: fixed snapshot path in separately provisioned 0700 owner directory, 0600 regular file owned by service user, no symlinks or hardlinks, bounded schema, no arbitrary path, outside both repository and web root. Operator-controlled ancestor hierarchy required. No real data storage created. Future private persistence must be encrypted/backed up with retention, access audit, atomic publication and verified readback. No public repository, CDN, API, preview artifact or browser cache may receive private data.
- Dashboard renders escaped text server-side and only six synthetic sections. Protected GET / and /api/intelligence, POST /session/exchange and /session/logout. No write API, broker or engine imports.
- Tests use synthetic gateway signatures and temporary directories, no network, actual user identities or production files. Passing tests do not establish production security or real MFA.

## Qualification command
python3 -B -m unittest discover -s research/architect_vault_v1 -p 'test_*.py' -v

## Separate release gates
Independent threat model and code review, real OIDC/MFA provider selection and validation, key management, durable replay, private ingress/TLS and storage, preview/public artifact leak checks, browser access and session tests, private licensing, source freshness and owner approval. No merge, deploy, provisioning or VPS registration. FDA PR #140 remains independent; preserve 86-test and SEC receipt checkpoint. No source data consumer connected here.

## Phase 2: strict synthetic ingress and durable replay prototype
See INTEGRATION_DESIGN.md. The original 35 tests remain unmodified. New IngressBoundVault requires a trusted internal verified-ingress object and DurableReplay; no actual gateway constructs this object yet. Durable markers survive process exit/restart and deny on capacity or storage failure; clock rollback revokes local sessions; storage path is pinned to directory identity and rejects symlink ancestors. Local filesystem fixtures only; actual network ingress, key epoch restore, real MFA, storage ACL/encryption and live FDA handoff remain blocked. No production changes.
