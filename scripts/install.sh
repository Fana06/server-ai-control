#!/usr/bin/env bash
set -euo pipefail
APP_DIR="/opt/server-ai-control"
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ "$EUID" -ne 0 ]]; then echo "Jalankan: sudo bash scripts/install.sh" >&2; exit 1; fi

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
if ! getent passwd serverai >/dev/null; then
  useradd --system --home-dir /var/lib/server-ai-control --create-home --shell /usr/sbin/nologin serverai
fi
install -d -m 0750 -o root -g serverai "$APP_DIR"
if [[ "$SOURCE_DIR" != "$APP_DIR" ]]; then cp -a "$SOURCE_DIR/." "$APP_DIR/"; fi
if [[ ! -f "$APP_DIR/.env" ]]; then cp "$APP_DIR/.env.example" "$APP_DIR/.env"; fi
chown serverai:serverai "$APP_DIR/.env"
chmod 0600 "$APP_DIR/.env"
exec bash "$APP_DIR/scripts/upgrade.sh"
