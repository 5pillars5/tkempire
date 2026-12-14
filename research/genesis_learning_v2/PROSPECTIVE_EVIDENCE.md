# Genesis prospective evidence v1 — synthetic lab only

Parent PR #130 exact commit 26643c75e7259ed98a606fd82f4bf1d0d12c9da4; all 80 inherited tests preserved. This is an offline synthetic quote parser and SQLite journal, not a real venue collector. No network, credentials, production paths, deployment, scheduling, service or execution integration.

## Capture and replay contract
Freeze market mapping and fixture policy with plan digest. Synthetic BBO frames contain explicit sequence, instrument, venue, event time, decimal bid/ask and sizes. Preserve original bytes and SHA-256. Separate wall and monotonic receipt clocks by epoch. Reject sequence holes, duplicates, time regressions, disconnected windows, crossed quotes and invalid payloads. Require bounded receipt latency and explicit minimum top-of-book notional on both sides. Choose the first eligible quote in complete entry/exit windows; missing or ambiguous evidence fails closed. Entry starts after the decision-anchor commit acknowledgement; exit begins at the fixed 30-minute horizon. Synthetic sequence semantics do not imply that any real exchange offers such guarantees. No adapter claims.

## Durable lab storage
Explicit private temporary workspace only. SQLite DELETE journal, synchronous EXTRA, bounded page count, append-only triggers, expected-tip transactional writer lease, canonical JSON and hash-linked events. A separate ACK is appended only after capture COMMIT returns; interruption between the two leaves an unresolved capture. No fabricated acknowledgement on reopen. Exact expected checkpoint verification; an attacker controlling both journal and checkpoint can rewrite both. No external signature/time attestation, filesystem power-loss certification, cross-host recovery, or production writer authorization. Simulated interruption test is not a physical crash/power-loss test. The path guard is a fixture-use guard, not an operating-system sandbox. No assumption that SQLite is safe on network filesystems. Require independent resource and crash qualification before any deployment.

## Remaining gates
Parent full replay and complete campaign coverage, actual venue adapters and exchange receipt semantics, independently attested checkpoint and clocks, baseline producer binding, quote depth/fees/carry, verified actual fill exports. The fixture lab cannot qualify real rows or authorize learning or trading. No VPS registration. All prior PR heads unchanged.

## Tests
18 additional synthetic tests; inherited 80 retained. Validate raw frame hashes, duplicate JSON, clock drift, gaps, insufficient depth, checkpoint mismatch, stale writer, append-only protection, simulated missing ACK and reopen. CI writes only temporary fixture databases. Independent exact-head review required.
