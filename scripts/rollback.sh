#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/server-ai-control"
BACKUP_ROOT="/opt/server-ai-control-backups"
RUN_USER="serverai"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Jalankan dengan sudo: sudo bash scripts/rollback.sh [backup_dir]" >&2
  exit 1
fi

TARGET_BACKUP="${1:-}"
if [[ -z "$TARGET_BACKUP" ]]; then
  if [[ -f "$BACKUP_ROOT/LATEST" ]]; then
    TARGET_BACKUP="$(cat "$BACKUP_ROOT/LATEST")"
  else
    echo "Tidak ditemukan backup di $BACKUP_ROOT." >&2
    exit 1
  fi
fi

if [[ ! -d "$TARGET_BACKUP" ]]; then
  echo "Direktori backup tidak ditemukan: $TARGET_BACKUP" >&2
  exit 1
fi

echo "Melakukan rollback dari $TARGET_BACKUP ..."
for item in server.js package.json src public scripts .env .env.example README.md CHANGELOG.md; do
  if [[ -e "$TARGET_BACKUP/$item" ]]; then
    rm -rf "$APP_DIR/$item"
    cp -a "$TARGET_BACKUP/$item" "$APP_DIR/$item"
  fi
done

chown -R "$RUN_USER:$RUN_USER" "$APP_DIR"
chmod 0600 "$APP_DIR/.env"

systemctl restart server-ai-control.service
sleep 2
if curl -fsS http://127.0.0.1:3030/api/health; then
  echo
  echo "Rollback selesai dan service sehat."
else
  echo "Service gagal merespons setelah rollback. Periksa journalctl -u server-ai-control -n 50" >&2
  exit 1
fi
