#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/server-ai-control"
RUN_USER="serverai"
RUN_GROUP="serverai"
RUNNER_USER="sac-runner"
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "$EUID" -ne 0 ]]; then
  echo "Jalankan dengan sudo: sudo bash scripts/upgrade.sh" >&2
  exit 1
fi
if ! getent passwd "$RUN_USER" >/dev/null; then
  echo "User serverai tidak ditemukan. Pasang v0.1.0 terlebih dahulu." >&2
  exit 1
fi

find_node_bin() {
  local candidate major
  candidate="$(command -v node 2>/dev/null || true)"
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    major="$("$candidate" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
    if [[ "$major" =~ ^[0-9]+$ ]] && (( major >= 22 )); then
      printf '%s\n' "$candidate"
      return 0
    fi
  fi

  if [[ -d /opt/nodejs ]]; then
    while IFS= read -r candidate; do
      [[ -x "$candidate" ]] || continue
      major="$("$candidate" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
      if [[ "$major" =~ ^[0-9]+$ ]] && (( major >= 22 )); then
        printf '%s\n' "$candidate"
        return 0
      fi
    done < <(find /opt/nodejs -type f -path '*/bin/node' -executable -print 2>/dev/null | sort -V -r)
  fi
  return 1
}
NODE_BIN="$(find_node_bin)" || { echo "Node.js >=22 tidak ditemukan. Pasang Node.js 22+ lalu jalankan ulang." >&2; exit 1; }
NODE_MAJOR="$("$NODE_BIN" -p 'Number(process.versions.node.split(".")[0])')"
NODE_DIR="$(dirname "$(readlink -f "$NODE_BIN")")"
if [[ ! -x "$NODE_DIR/npm" ]]; then echo "npm tidak ditemukan di $NODE_DIR." >&2; exit 1; fi

install -d -m 0750 /etc/server-ai-control
if ! getent group "$RUNNER_USER" >/dev/null; then groupadd --system "$RUNNER_USER"; fi
if ! command -v setfacl >/dev/null 2>&1; then
  echo "Memasang paket ACL kecil untuk isolasi folder setiap project..."
  apt-get install -y acl
fi
if ! getent passwd "$RUNNER_USER" >/dev/null; then
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --gid "$RUNNER_USER" "$RUNNER_USER"
fi
install -d -m 0750 -o "$RUN_USER" -g "$RUN_GROUP" "$APP_DIR"
if [[ "$SOURCE_DIR" != "$APP_DIR" ]]; then cp -a "$SOURCE_DIR/." "$APP_DIR/"; fi
if [[ ! -f "$APP_DIR/.env" ]]; then
  echo "File .env tidak ditemukan. Upgrade dibatalkan agar konfigurasi lama tidak hilang." >&2
  exit 1
fi

# Install fixed-argument privileged helpers. The dashboard cannot execute arbitrary root commands.
install -o root -g root -m 0755 "$APP_DIR/scripts/sac-admin" /usr/local/sbin/sac-admin
install -o root -g root -m 0755 "$APP_DIR/scripts/sac-project-runner" /usr/local/sbin/sac-project-runner
printf '%s\n' "$NODE_DIR" > /etc/server-ai-control/node-dir
chmod 0644 /etc/server-ai-control/node-dir

# Defaults: only Netdata can be controlled; Docker control requires explicit root allowlisting.
if [[ ! -f /etc/server-ai-control/services.allow ]]; then printf 'netdata\n' > /etc/server-ai-control/services.allow; fi
if [[ ! -f /etc/server-ai-control/docker-containers.allow ]]; then : > /etc/server-ai-control/docker-containers.allow; fi
if [[ ! -f /etc/server-ai-control/log-services.allow ]]; then printf 'ssh\ndocker\nnetdata\n' > /etc/server-ai-control/log-services.allow; fi
chown root:root /etc/server-ai-control/services.allow /etc/server-ai-control/docker-containers.allow /etc/server-ai-control/log-services.allow
chmod 0640 /etc/server-ai-control/services.allow /etc/server-ai-control/docker-containers.allow /etc/server-ai-control/log-services.allow

cat > /etc/sudoers.d/server-ai-control <<'SUDOERS'
# The scripts validate every operation and reject shell commands / protected services.
serverai ALL=(root) NOPASSWD: /usr/local/sbin/sac-admin *
serverai ALL=(root) NOPASSWD: /usr/local/sbin/sac-project-runner *
SUDOERS
chmod 0440 /etc/sudoers.d/server-ai-control
if command -v visudo >/dev/null 2>&1; then visudo -cf /etc/sudoers.d/server-ai-control >/dev/null; fi

# Preserve existing provider settings and rotate dashboard credentials on install/upgrade.
cp -a "$APP_DIR/.env" "/root/server-ai-control.env.backup.$(date +%Y%m%d-%H%M%S)"
NEW_PASSWORD="$(openssl rand -hex 32)"
NEW_SESSION_SECRET="$(openssl rand -hex 48)"
set_env() {
  local key="$1" value="$2"
  if grep -q "^${key}=" "$APP_DIR/.env"; then
    sed -i "s|^${key}=.*|${key}=${value}|" "$APP_DIR/.env"
  else
    printf '%s=%s\n' "$key" "$value" >> "$APP_DIR/.env"
  fi
}
set_env DASHBOARD_PASSWORD "$NEW_PASSWORD"
set_env SESSION_SECRET "$NEW_SESSION_SECRET"
# Read-only Docker inventory is routed through the fixed root helper. Container changes still require root allowlisting.
set_env DOCKER_READ_ENABLED true
if grep -q '^MANAGED_SERVICES=' "$APP_DIR/.env"; then
  CURRENT_SERVICES="$(grep '^MANAGED_SERVICES=' "$APP_DIR/.env" | head -n1 | cut -d= -f2-)"
  case ",$CURRENT_SERVICES," in *,netdata,*) ;; *) set_env MANAGED_SERVICES "${CURRENT_SERVICES},netdata" ;; esac
else
  set_env MANAGED_SERVICES 'ssh,docker,netdata'
fi

# Keep application code root-owned; only data and project workspace are writable by the service account.
chown -R root:"$RUN_GROUP" "$APP_DIR"
find "$APP_DIR" -maxdepth 1 -type f -exec chmod 0640 {} +
find "$APP_DIR" -maxdepth 1 -type d -exec chmod 0750 {} +
chmod 0751 "$APP_DIR"
chown "$RUN_USER":"$RUN_GROUP" "$APP_DIR/.env"
chmod 0600 "$APP_DIR/.env"
install -d -m 0700 -o "$RUN_USER" -g "$RUN_GROUP" "$APP_DIR/data" "$APP_DIR/data/backups" "$APP_DIR/data/home" "$APP_DIR/data/npm-cache"
chown -R "$RUN_USER":"$RUN_GROUP" "$APP_DIR/data"
chmod 0700 "$APP_DIR/data" "$APP_DIR/data/backups"
install -d -m 0711 -o "$RUN_USER" -g "$RUN_GROUP" "$APP_DIR/workspace" "$APP_DIR/workspace/projects"
chown -R "$RUN_USER":"$RUN_GROUP" "$APP_DIR/workspace"
chmod 0711 "$APP_DIR/workspace" "$APP_DIR/workspace/projects"
if [[ -d "$APP_DIR/workspace/projects" ]]; then
  while IFS= read -r -d '' project_dir; do
    slug="$(basename "$project_dir")"
    /usr/local/sbin/sac-project-runner prepare "$slug" >/dev/null
  done < <(find "$APP_DIR/workspace/projects" -mindepth 1 -maxdepth 1 -type d -print0)
fi

cat > /etc/systemd/system/server-ai-control.service <<UNIT
[Unit]
Description=Lightweight Server AI Control Dashboard
After=network.target
Wants=network.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_GROUP
WorkingDirectory=$APP_DIR
Environment=NODE_ENV=production
Environment=HOME=$APP_DIR/data/home
Environment=npm_config_cache=$APP_DIR/data/npm-cache
ExecStart=$NODE_BIN $APP_DIR/server.js
Restart=on-failure
RestartSec=4
TimeoutStopSec=15
UMask=0007
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
LockPersonality=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
ReadWritePaths=$APP_DIR/data $APP_DIR/workspace/projects
MemoryMax=640M
CPUQuota=60%
TasksMax=96

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable server-ai-control.service >/dev/null
systemctl restart server-ai-control.service
sleep 2
if ! systemctl is-active --quiet server-ai-control.service; then
  systemctl --no-pager --full status server-ai-control.service || true
  journalctl -u server-ai-control -n 60 --no-pager || true
  exit 1
fi

printf '\n==============================================================\n'
printf 'Server AI Control v0.2.2 berhasil di-install/upgrade.\n'
printf 'PASSWORD DASHBOARD BARU (simpan sekarang):\n%s\n' "$NEW_PASSWORD"
printf '==============================================================\n\n'
echo "Dashboard: http://127.0.0.1:3030"
echo "AI: $(grep '^OPENAI_API_KEY=' "$APP_DIR/.env" | sed 's/=.*/=*** /' | tr -d '\n')$(grep '^AI_MODEL=' "$APP_DIR/.env" | cut -d= -f2-)"
echo "Docker inventory: melalui helper read-only; perubahan container memerlukan allowlist root."
echo "Project runtime: user Linux terpisah + ACL per-project, 256 MiB RAM, CPU 25%, maksimum 1 project aktif."
echo "Service control default: netdata saja. SSH, remote-access services, networking, container runtime dan dashboard dilindungi."
echo "Config allowlist: /etc/server-ai-control/"
echo "Log: journalctl -u server-ai-control -f"
