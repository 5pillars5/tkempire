#!/usr/bin/env bash
# LP paper tracker - one tick from a server cron (PAPER ONLY: read-only RPC, no keys,
# no transactions). GitHub's scheduler dropped most 10-minute runs (22 of ~1,200 in
# Dec 11-19), so the server runs the tick and GitHub's schedule stays as a backup that
# skips itself when the server ticked recently.
#
# Install (once, as root):
#   mkdir -p /opt/lp-paper && cd /opt/lp-paper
#   git clone --depth 1 https://github.com/5pillars5/tkempire code
#   python3 -m venv venv && venv/bin/pip install --quiet 'web3>=7,<8'
#   git clone --depth 1 --branch lp-paper-data https://github.com/5pillars5/tkempire state
#   gh auth setup-git            # lets git push lp-paper-data with the existing gh login
#   crontab -e  ->  */10 * * * * /opt/lp-paper/code/ops/lp-paper-v1/vps_tick.sh >> /var/log/lp-paper.log 2>&1
#
# Touches only /opt/lp-paper and the lp-paper-data branch. Never the engine.
set -euo pipefail
ROOT="${LP_ROOT:-/opt/lp-paper}"
exec 9>"$ROOT/.lock"
flock -n 9 || { echo "$(date -u +%FT%TZ) previous tick still running, skipping"; exit 0; }

git -C "$ROOT/code" pull -q --ff-only origin main
git -C "$ROOT/state" fetch -q origin lp-paper-data
git -C "$ROOT/state" reset -q --hard origin/lp-paper-data

export LP_STATE_DIR="$ROOT/state"
"$ROOT/venv/bin/python" "$ROOT/code/ops/lp-paper-v1/lp_paper.py"
"$ROOT/venv/bin/python" "$ROOT/code/ops/lp-paper-v1/lp_paper.py" --report > "$ROOT/state/REPORT.txt"

cd "$ROOT/state"
BASE=$(git rev-parse HEAD)
git add lp_state.json lp_log.csv REPORT.txt
git -c user.name=lp-paper-bot -c user.email=lp-paper-bot@users.noreply.github.com commit -q -m "LP paper tick (server)" || exit 0
if ! git push -q origin HEAD:lp-paper-data; then
  git fetch -q origin lp-paper-data
  if [ "$(git rev-parse origin/lp-paper-data)" = "$BASE" ]; then
    echo "$(date -u +%FT%TZ) push failed and nobody else wrote: check git access" >&2
    exit 1
  fi
  # The GitHub backup run wrote first. Drop this tick; the next one measures
  # everything since the saved state, so nothing is lost.
  echo "$(date -u +%FT%TZ) another writer saved first, dropping this tick"
  git reset -q --hard origin/lp-paper-data
fi
