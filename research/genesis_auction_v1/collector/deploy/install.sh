#!/usr/bin/env bash
# Install and start the Genesis Auction v1 research trade collector on a systemd Linux server.
# Read-only public market data. Touches no Genesis engine service, key, ledger or configuration.
#
#   sudo bash research/genesis_auction_v1/collector/deploy/install.sh            # dry run: checks and plan only
#   sudo bash research/genesis_auction_v1/collector/deploy/install.sh --apply    # checkpoint, install, start, readback
#
# Run from a checkout of 5pillars5/tkempire. Coins come from /etc/genesis-trade-collector.env
# (COLLECTOR_COINS=BNB,SOL,APT by default).
set -euo pipefail

APPLY=0; [ "${1:-}" = "--apply" ] && APPLY=1
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"          # research/genesis_auction_v1
DEST=/opt/genesis-trade-collector
UNIT=genesis-trade-collector.service
STATE=/var/lib/genesis-trade-collector
ENVF=/etc/genesis-trade-collector.env
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
CHECKPOINT="/root/genesis-trade-collector-checkpoint-$STAMP.txt"
FILES=(collector/core.mjs collector/run.mjs archive.py auction.py collector_status.py collector/deploy/RUNBOOK.md collector/deploy/genesis-trade-collector.service)

say(){ printf '%s\n' "$*"; }
fail(){ say "INSTALL=FAIL $*"; exit 1; }

# ---------- preflight (both modes) ----------
[ "$(id -u)" = 0 ] || fail "run as root (sudo)"
command -v systemctl >/dev/null || fail "systemd required"
command -v node >/dev/null || fail "Node.js 22+ required (node not found)"
NODE_BIN="$(readlink -f "$(command -v node)")"
case "$NODE_BIN" in /root/*|/home/*) fail "node is at $NODE_BIN; the sandboxed service cannot read home folders. Install a system Node.js 22+ (for example NodeSource) so node is in /usr/bin or /usr/local/bin";; esac
env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin sh -c 'command -v node' >/dev/null || fail "node is not on the system PATH the service uses"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || fail "Node.js 22+ required (found $(node -v)); the collector uses Node's built-in WebSocket"
node -e 'process.exit(typeof WebSocket==="function"?0:1)' || fail "this Node build has no global WebSocket"
command -v python3 >/dev/null || fail "python3 required for the status readback"
for f in "${FILES[@]}"; do [ -f "$SRC/$f" ] || fail "missing $SRC/$f (run from a repo checkout)"; done
FREE_GB="$(df -Pk "$(dirname "$STATE")" | awk 'NR==2{printf "%d", $4/1048576}')"
[ "$FREE_GB" -ge 5 ] || fail "less than 5 GB free under $(dirname "$STATE")"
if command -v curl >/dev/null; then
  CODE="$(curl -sS -m 8 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"type":"meta"}' https://api.hyperliquid.xyz/info || true)"
  [ "$CODE" = 200 ] || fail "cannot reach https://api.hyperliquid.xyz (HTTP $CODE)"
fi
say "PREFLIGHT=PASS node=$(node -v) free_gb=$FREE_GB source=$SRC"

engine_snapshot(){  # every other genesis/eai/empire service and its state, sorted, so the readback can compare
  systemctl list-units --type=service --all --no-legend --plain 2>/dev/null \
    | awk '{print $1, $3, $4}' | grep -Ei 'genesis|eai|empire|trader|engine' | grep -v "^$UNIT" | sort || true
}

if [ "$APPLY" = 0 ]; then
  say "DRY RUN (nothing changed). With --apply this will:"
  say "  1. write a checkpoint of current Genesis-related services to $CHECKPOINT"
  say "  2. copy ${#FILES[@]} files to $DEST (root-owned, read-only) and verify their SHA-256"
  say "  3. install $UNIT (DynamicUser, writes only $STATE, 256 MB / 20% CPU caps)"
  say "  4. create $ENVF with COLLECTOR_COINS=BNB,SOL,APT if it does not exist"
  say "  5. enable and start the service, then read back: service active, all coins live, engine services unchanged"
  say "Genesis-related services seen now:"; engine_snapshot | sed 's/^/    /'
  exit 0
fi

# ---------- 1. checkpoint ----------
{
  say "genesis-trade-collector install checkpoint $STAMP"
  say "host=$(hostname) node=$(node -v) source_commit=$(git -C "$SRC" rev-parse HEAD 2>/dev/null || echo unknown)"
  say "--- engine services before"; engine_snapshot
  say "--- existing collector unit"; systemctl is-enabled "$UNIT" 2>/dev/null || say "not installed"
} > "$CHECKPOINT"
chmod 600 "$CHECKPOINT"
say "CHECKPOINT=$CHECKPOINT"

# ---------- 2. code ----------
install -d -o root -g root -m 0755 "$DEST" "$DEST/collector" "$DEST/collector/deploy"
for f in "${FILES[@]}"; do install -o root -g root -m 0644 "$SRC/$f" "$DEST/$f"; done
for f in "${FILES[@]}"; do
  [ "$(sha256sum < "$SRC/$f")" = "$(sha256sum < "$DEST/$f")" ] || fail "copy mismatch for $f"
done
cp "$SRC/collector/deploy/RUNBOOK.md" "$DEST/RUNBOOK.md"
say "CODE=INSTALLED $DEST (${#FILES[@]} files, hashes verified)"

# ---------- 3-4. unit and configuration ----------
install -o root -g root -m 0644 "$SRC/collector/deploy/$UNIT" "/etc/systemd/system/$UNIT"
[ -f "$ENVF" ] || { printf 'COLLECTOR_COINS=BNB,SOL,APT\n' > "$ENVF"; chmod 0644 "$ENVF"; }
systemctl daemon-reload
if command -v systemd-analyze >/dev/null; then systemd-analyze verify "/etc/systemd/system/$UNIT" 2>&1 | grep -v '^$' || true; fi

# ---------- 5. start and read back ----------
systemctl enable --now "$UNIT"
say "waiting 30 s for subscriptions..."
sleep 30
systemctl is-active --quiet "$UNIT" || { journalctl -u "$UNIT" -n 30 --no-pager; fail "service not active"; }
EV="$STATE/events.jsonl"
[ -f "$EV" ] || fail "no events log at $EV"
LIVE="$(grep -c '"type":"live"' "$EV" || true)"
[ "$LIVE" -ge 1 ] || { tail -n 20 "$EV"; fail "collector did not reach live subscription"; }
TRADES="$(find "$STATE/trades" -name '*.jsonl' 2>/dev/null | wc -l)"
AFTER="$(engine_snapshot)"
BEFORE="$(sed -n '/--- engine services before/,/--- existing collector unit/p' "$CHECKPOINT" | sed '1d;$d')"
[ "$BEFORE" = "$AFTER" ] || { say "before:"; say "$BEFORE"; say "after:"; say "$AFTER"; fail "engine service states changed during install; investigate (collector left running)"; }
{ say "--- readback"; say "active=yes live_events=$LIVE trade_files=$TRADES"; say "--- engine services after (unchanged)"; say "$AFTER"; } >> "$CHECKPOINT"
say "READBACK: service active, live subscriptions=$LIVE, trade files so far=$TRADES, engine services unchanged"
say "INSTALL=PASS  First sealed hour appears 1 to 2 hours after start. Check with:"
say "  sudo python3 $DEST/collector_status.py $STATE"
