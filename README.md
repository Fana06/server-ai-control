# Server AI Control Center (v0.3.0)

Lightweight self-hosted Debian 13 Infrastructure Control Center with OpenAI Responses API & Google Gemini API support, allowlist-based Command Console, Project Manager, Docker & Systemd controls, Backup/Restore, and native `/proc` monitoring — with **zero external npm dependencies**.

## UI Preview

### Overview (Light & Midnight Themes)
| Light Theme | Midnight Theme |
|---|---|
| ![Overview Light](docs/screenshots/overview-light.png) | ![Overview Midnight](docs/screenshots/overview-midnight.png) |

### Command Console & AI Assistant
| Command Console | AI Assistant |
|---|---|
| ![Command Console](docs/screenshots/console.png) | ![AI Assistant](docs/screenshots/assistant.png) |

## Features

- **Overview & Quick Controls**: Live CPU, RAM, Swap, Disk, Network RX/TX, Temperature, Uptime, Load Average, System Health Check, and typed-confirmation Power Actions (`REBOOT SERVER`, `SHUTDOWN SERVER`).
- **AI Assistant (OpenAI Responses API)**: Function calling with read-only server diagnostics and approval-gated project/backup actions.
- **Command Console**: Professional terminal UI backed by an explicit allowlist, shell-injection prevention, least-privilege execution, and audit logging.
- **Project Manager**: Templates (`node-api`, `express-api`, `static-web`, `python-app`), file browser & editor, dependency installation, isolated process runner, port management, and logs.
- **Services & Docker**: Systemd status/logs/restart (with protected service locks for `ssh`, `cloudflared`, `tailscaled`, `docker`) and Docker container stats/logs/controls.
- **Backup & Restore**: Compressed project backups excluding `.env` and `node_modules`.
- **Professional UI**: 4 themes (`Light`, `Dark`, `Midnight`, `System`), SVG icons, responsive layout, and zero external CDN dependencies.

## Requirements

- Debian 12/13 (or compatible Linux)
- Node.js >= 22 (`node -v`)
- `systemd`, `df`, `journalctl`, `openssl`
- Optional: `docker`, `cloudflared`, `python3`, `OPENAI_API_KEY`

## Clean Installation (Debian 13)

```bash
git clone <your-repo-url> server-ai-control
cd server-ai-control
sudo bash scripts/install.sh
```

Configure AI and optional flags in `/opt/server-ai-control/.env`:

```bash
sudo nano /opt/server-ai-control/.env
sudo chmod 600 /opt/server-ai-control/.env
sudo systemctl restart server-ai-control
```

## Cloudflare Tunnel & Access (No Tailscale Required on Client)

1. Keep `HOST=127.0.0.1` and `PORT=3030` in `.env`. Do **not** open port `3030` in your firewall.
2. In your existing Cloudflare Tunnel, add a Public Hostname (e.g. `control.example.com`) pointing to `http://127.0.0.1:3030`.
3. Protect that hostname with a **Cloudflare Access** policy.
4. Run diagnostics from the server:

```bash
bash scripts/diagnose-remote.sh 3030 control.example.com
```

## Upgrade & Rollback

Upgrade an existing installation safely (preserves `.env`, `data/`, and `workspace/`):

```bash
sudo bash scripts/upgrade.sh
```

Rollback to the previous backup if needed:

```bash
sudo bash scripts/rollback.sh
```

## Troubleshooting

- **Service fails to start**: Check `journalctl -u server-ai-control -n 80 --no-pager`. Ensure `DASHBOARD_PASSWORD` and `SESSION_SECRET` (32+ chars) are set in `.env`.
- **AI returns error**: Verify `OPENAI_API_KEY` and `AI_MODEL` in `.env` and restart `server-ai-control`.
- **Campus/restrictive network blocks Tailscale**: Use your Cloudflare Tunnel HTTPS hostname; client devices do not need Tailscale.
