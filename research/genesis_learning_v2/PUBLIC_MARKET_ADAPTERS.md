# Public market evidence adapters v1

Research only, stacked on 43044663a3db23e0abe99f4cabc2e721bf0cdbf9. Original adapter and test blobs recovered unchanged. 110 inherited tests + 26 adapter tests.

Official schema references:
- https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket/subscriptions
- https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint
- https://github.com/binance-us/binance-us-api-docs/blob/master/web-socket-streams.md
- https://github.com/binance-us/binance-us-api-docs/blob/master/rest-api.md

HL BBO has time but no exchange sequence; Binance.US bookTicker has update ID but no event timestamp. Depth interval checking is not a reconstructed local book. Reconnect requires new session; no gap-free claim. Exact symbol mapping is not collateral attestation. Ed25519 verification uses pinned public key and expected challenge; no independent signer deployed. A signature does not establish source truth or trusted clock. No trading or production authority.

Public probe is bounded, unauthenticated, one-shot CI only; no credentials, persistent collector or production endpoint. Report denied/unavailable/mismatched responses rather than treating them as a pass. Resource measurements concern fixture execution only, not sustained production workloads. No production installation, merge, deployment, restart, trading or VPS registration.
