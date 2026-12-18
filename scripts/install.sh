#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/server-ai-control"
RUN_USER="serverai"
RUNNER_USER="serverai-runner"
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Jalankan dengan sudo: sudo bash scripts/install.sh" >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "Node.js belum ditemukan. Install Node.js 22+ terlebih dahulu." >&2
  exit 1
fi
NODE_MAJOR="$("$NODE_BIN" -p 'Number(process.versions.node.split(".")[0])')"
if (( NODE_MAJOR < 22 )); then
  echo "Ditemukan Node.js $("$NODE_BIN" --version). Dibutuhkan Node.js >=22." >&2
  exit 1
fi

if ! command -v openssl >/dev/null 2>&1; then
  echo "openssl diperlukan untuk membuat secret dashboard." >&2
  exit 1
fi

if ! getent passwd "$RUN_USER" >/dev/null; then
  useradd --system --home-dir /var/lib/server-ai-control --create-home --shell /usr/sbin/nologin "$RUN_USER"
fi
if ! getent passwd "$RUNNER_USER" >/dev/null; then
  useradd --system --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$RUNNER_USER"
fi

install -d -m 0750 -o "$RUN_USER" -g "$RUN_USER" "$APP_DIR"
if [[ "$SOURCE_DIR" != "$APP_DIR" ]]; then
  cp -a "$SOURCE_DIR/." "$APP_DIR/"
fi

if [[ ! -f "$APP_DIR/.env" ]]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  DASH_PASSWORD="$(openssl rand -hex 24)"
  SESSION_SECRET="$(openssl rand -hex 32)"
  sed -i "s/^DASHBOARD_PASSWORD=.*/DASHBOARD_PASSWORD=$DASH_PASSWORD/" "$APP_DIR/.env"
  sed -i "s/^SESSION_SECRET=.*/SESSION_SECRET=$SESSION_SECRET/" "$APP_DIR/.env"
  echo
  echo "=============================================================="
  echo "Dashboard password (simpan sekarang, tidak ditampilkan ulang):"
  echo "$DASH_PASSWORD"
  echo "=============================================================="
  echo
fi

install -d -m 0750 -o "$RUN_USER" -g "$RUN_USER" \
  "$APP_DIR/data" \
  "$APP_DIR/data/home" \
  "$APP_DIR/data/npm-cache" \
  "$APP_DIR/data/backups" \
  "$APP_DIR/data/project-logs" \
  "$APP_DIR/workspace" \
  "$APP_DIR/workspace/projects"

chown -R "$RUN_USER:$RUN_USER" "$APP_DIR"
chmod 0750 "$APP_DIR"
chmod 0600 "$APP_DIR/.env"

cat > /etc/systemd/system/server-ai-control.service <<UNIT
[Unit]
Description=Server AI Control Center v0.3.0
After=network.target
Wants=network.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_USER
WorkingDirectory=$APP_DIR
Environment=NODE_ENV=production
Environment=HOME=$APP_DIR/data/home
Environment=npm_config_cache=$APP_DIR/data/npm-cache
ExecStart=$NODE_BIN $APP_DIR/server.js
Restart=on-failure
RestartSec=4
TimeoutStopSec=15
UMask=0027
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
ReadWritePaths=$APP_DIR/data $APP_DIR/workspace
MemoryMax=768M
CPUQuota=100%
TasksMax=128

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now server-ai-control.service
sleep 1
systemctl --no-pager --full status server-ai-control.service || true

echo
echo "Dashboard terpasang di http://127.0.0.1:3030"
echo "Pastikan Cloudflare Tunnel mengarah ke http://127.0.0.1:3030 dan dilindungi Cloudflare Access."
