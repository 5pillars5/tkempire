#!/usr/bin/env bash
# Installs the private Telegram signal tracker on the owner's server.
# Read-only on Telegram; nothing is published. Safe to re-run (updates code).
#   bash install.sh
set -Eeuo pipefail
fail(){ echo "FAIL: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "Run as root"
APP=/opt/empire-signal-tracker
DATA=/var/lib/empire-signal-tracker
USR=empire-signal
REPO=https://github.com/5pillars5/tkempire.git
SUB=ops/telegram-signal-tracker-v1
TELETHON=1.46.0
REF=${TRACKER_REF:-main}

command -v git >/dev/null || { apt-get update -qq && apt-get install -y -qq git; }
python3 -c 'import venv, ensurepip' 2>/dev/null || { apt-get update -qq && apt-get install -y -qq python3-venv; }

id "$USR" >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$USR"
install -d -m 0755 "$APP"
install -d -m 0700 -o "$USR" -g "$USR" "$DATA"

# Code: shallow checkout of main, replaced atomically.
tmp=$(mktemp -d "$APP/.src.XXXXXX")
git -c advice.detachedHead=false clone -q --depth 1 --branch "$REF" --filter=blob:none --sparse "$REPO" "$tmp"
git -C "$tmp" sparse-checkout set "$SUB" >/dev/null
[ -f "$tmp/$SUB/tracker/app.py" ] || { rm -rf "$tmp"; fail "tracker code missing from repo main"; }
rm -rf "$APP/src.old"; [ -d "$APP/src" ] && mv "$APP/src" "$APP/src.old"
mv "$tmp" "$APP/src"; rm -rf "$APP/src.old"
chmod -R a+rX,go-w "$APP/src"
echo "CODE=PASS $(git -C "$APP/src" rev-parse --short HEAD)"

[ -x "$APP/venv/bin/python" ] || python3 -m venv "$APP/venv"
"$APP/venv/bin/pip" install -q --disable-pip-version-check "telethon==$TELETHON"
echo "PYTHON_DEPS=PASS telethon $TELETHON"

(cd "$APP/src/$SUB" && "$APP/venv/bin/python" -m unittest tests.test_parser tests.test_scorer tests.test_app >/dev/null 2>&1) \
  || fail "self-test failed"
echo "SELF_TEST=PASS"

cat >/usr/local/bin/empire-signal-tracker <<EOF
#!/usr/bin/env bash
# empire-signal-tracker setup | report
cd "$APP/src/$SUB" && exec runuser -u $USR -- env TRACKER_DATA=$DATA "$APP/venv/bin/python" -m tracker "\$@"
EOF
chmod 0755 /usr/local/bin/empire-signal-tracker

cat >/etc/systemd/system/empire-signal-tracker.service <<EOF
[Unit]
Description=Empire private Telegram signal tracker (read-only)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$USR
Group=$USR
WorkingDirectory=$APP/src/$SUB
Environment=TRACKER_DATA=$DATA PYTHONUNBUFFERED=1
ExecStart=$APP/venv/bin/python -m tracker run
Restart=on-failure
RestartSec=30
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$DATA
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=yes
LockPersonality=yes
UMask=0077
MemoryMax=256M

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
if systemctl is-enabled --quiet empire-signal-tracker 2>/dev/null; then
  systemctl restart empire-signal-tracker && echo "SERVICE=RESTARTED"
fi
echo "INSTALL=PASS"
echo "Next (once): empire-signal-tracker setup"
echo "Then:        systemctl enable --now empire-signal-tracker"
