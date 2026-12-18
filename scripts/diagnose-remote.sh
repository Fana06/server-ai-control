#!/usr/bin/env bash
set -euo pipefail

PORT="${1:-3030}"
DOMAIN="${2:-}"

echo "=== Server AI Control Remote Access Diagnostics ==="
echo "[1] Local binding check (127.0.0.1:$PORT):"
ss -tuln | grep -E "127\.0\.0\.1:$PORT|:$PORT" || echo "  Port $PORT tidak sedang listening!"

echo "[2] Local health endpoint:"
curl -fsS "http://127.0.0.1:$PORT/api/health" && echo || echo "  Gagal menghubungi http://127.0.0.1:$PORT/api/health"

echo "[3] Service status:"
for svc in server-ai-control cloudflared tailscaled netdata docker; do
  printf "  %-20s : %s\n" "$svc" "$(systemctl is-active "$svc" 2>/dev/null || true)"
done

if [[ -n "$DOMAIN" ]]; then
  echo "[4] DNS & HTTPS check for $DOMAIN:"
  getent hosts "$DOMAIN" || echo "  DNS gagal resolve $DOMAIN"
  curl -sI --max-time 8 "https://$DOMAIN" | head -n 5 || echo "  Koneksi HTTPS ke $DOMAIN gagal/diblokir"
fi
