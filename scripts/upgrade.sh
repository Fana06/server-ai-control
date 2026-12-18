#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/server-ai-control"
BACKUP_ROOT="/opt/server-ai-control-backups"
RUN_USER="serverai"
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="$BACKUP_ROOT/$STAMP"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Jalankan dengan sudo: sudo bash scripts/upgrade.sh" >&2
  exit 1
fi

if [[ ! -d "$APP_DIR" ]]; then
  echo "Instalasi existing tidak ditemukan di $APP_DIR. Jalankan scripts/install.sh terlebih dahulu." >&2
  exit 1
fi

echo "[1/5] Membuat backup pra-upgrade di $BACKUP_DIR ..."
install -d -m 0700 "$BACKUP_DIR"
for item in server.js package.json src public scripts .env .env.example README.md CHANGELOG.md; do
  if [[ -e "$APP_DIR/$item" ]]; then
    cp -a "$APP_DIR/$item" "$BACKUP_DIR/"
  fi
done
echo "$BACKUP_DIR" > "$BACKUP_ROOT/LATEST"

echo "[2/5] Menyalin file aplikasi baru (mempertahankan .env, data/, dan workspace/) ..."
for item in server.js package.json src public scripts README.md CHANGELOG.md SECURITY.md .env.example; do
  if [[ -e "$SOURCE_DIR/$item" ]]; then
    rm -rf "$APP_DIR/$item"
    cp -a "$SOURCE_DIR/$item" "$APP_DIR/$item"
  fi
done

echo "[3/5] Memastikan direktori data & permission tetap aman ..."
install -d -m 0750 -o "$RUN_USER" -g "$RUN_USER" \
  "$APP_DIR/data" "$APP_DIR/data/backups" "$APP_DIR/data/project-logs" "$APP_DIR/workspace/projects"
chown -R "$RUN_USER:$RUN_USER" "$APP_DIR/src" "$APP_DIR/public" "$APP_DIR/scripts" "$APP_DIR/server.js" "$APP_DIR/package.json"
chmod 0600 "$APP_DIR/.env"

echo "[4/5] Validasi syntax sebelum restart ..."
NODE_BIN="$(systemctl show -p ExecStart --value server-ai-control 2>/dev/null | sed -n 's/.*path=\([^ ;]*\).*/\1/p')"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node)"
fi
"$NODE_BIN" --check "$APP_DIR/server.js"
"$NODE_BIN" --check "$APP_DIR/public/app.js"

echo "[5/5] Restart service dan verifikasi health ..."
systemctl restart server-ai-control.service
sleep 2
if curl -fsS http://127.0.0.1:3030/api/health >/dev/null 2>&1; then
  echo "Upgrade berhasil! Health check OK."
else
  echo "PERINGATAN: Health check gagal. Jalankan rollback: sudo bash $APP_DIR/scripts/rollback.sh" >&2
  exit 1
fi
