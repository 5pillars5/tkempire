# Research trade collector: install runbook

**What it is:** a small, sandboxed service that records Hyperliquid's **public** trades (no account, no keys) for the Genesis Auction v1 research. It never talks to the Genesis engine, its keys or its ledgers, places no orders and changes no thresholds. Approved by Colby on 2026-12-11.

**What it writes:** `/var/lib/genesis-trade-collector/` only.

| Path | Contents |
|---|---|
| `trades/<COIN>/<YYYY-MM-DDTHH>.jsonl` | One trade per line: exchange time, receive time, trade id, price, size. No wallet addresses. |
| `attestations/<COIN>/<hour>.json` | One file per closed hour, written about 2 minutes after the hour ends. `verified: true` only if the connection was live the entire hour. Includes a SHA-256 of that hour's trades. |
| `events.jsonl` | Connects, disconnects and gaps. |

**Limits:** runs as a throwaway system user. The filesystem is read-only except its own folder. It's capped at 256 MB of memory and 20% of one CPU, at low priority.

## Install (on the server, as root, from a repo checkout)

```
cd ~/tkempire && git pull
sudo bash research/genesis_auction_v1/collector/deploy/install.sh           # dry run: checks and plan
sudo bash research/genesis_auction_v1/collector/deploy/install.sh --apply   # do it
```

`--apply` runs these steps:
1. Writes a checkpoint of every Genesis/EAI-related service state to `/root/genesis-trade-collector-checkpoint-<time>.txt`.
2. Installs and starts the service.
3. Reads back: the service is active, every coin reached a live subscription, and the engine service states are **identical** to the checkpoint.

It prints `INSTALL=PASS` only when all of that holds.

**Requirements:** Node.js 22+, Python 3, systemd, at least 5 GB free, and outbound HTTPS to `api.hyperliquid.xyz`.

## Check it (any time)

```
sudo python3 /opt/genesis-trade-collector/collector_status.py /var/lib/genesis-trade-collector
```

It prints `COLLECTOR_STATUS=HEALTHY` when every coin has verified hours, the newest sealed hour is under 3 hours old, and those hours re-verify by hash. The first sealed hour appears 1 to 2 hours after start. `journalctl -u genesis-trade-collector -n 50` shows the service log.

## Change coins

Edit `/etc/genesis-trade-collector.env` (for example `COLLECTOR_COINS=BNB,SOL,APT,BTC,ETH`), then run `sudo systemctl restart genesis-trade-collector`. A restart is recorded as a gap, so the hour it happens in is not verified. That's by design.

## Storage

The archive grows with market activity, roughly tens of MB per coin per day; `collector_status.py` reports `archive_mb` and free disk space. Nothing is deleted automatically, because evidence must not disappear. Set a reminder to check monthly.

## Remove

```
sudo bash research/genesis_auction_v1/collector/deploy/uninstall.sh            # keeps the data
sudo bash research/genesis_auction_v1/collector/deploy/uninstall.sh --purge-data
```

## Milestone record

After `INSTALL=PASS` and a `HEALTHY` status about 2 hours later, add the checkpoint file's readback section to the Empire milestone registry, as `docs/team` practice requires for anything on the server.
