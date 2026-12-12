#!/usr/bin/env bash
# Stop and remove the research trade collector. Collected data is kept unless --purge-data is given.
#   sudo bash research/genesis_auction_v1/collector/deploy/uninstall.sh [--purge-data]
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root (sudo)"; exit 1; }
UNIT=genesis-trade-collector.service
systemctl disable --now "$UNIT" 2>/dev/null || true
rm -f "/etc/systemd/system/$UNIT"
systemctl daemon-reload
rm -rf /opt/genesis-trade-collector
if [ "${1:-}" = "--purge-data" ]; then rm -rf /var/lib/genesis-trade-collector /var/lib/private/genesis-trade-collector; echo "data removed"; else echo "data kept in /var/lib/genesis-trade-collector"; fi
echo "UNINSTALL=DONE (/etc/genesis-trade-collector.env left in place)"
