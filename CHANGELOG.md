# Changelog

## v0.3.0 — Full Infrastructure Control Center
- **Modular Backend Architecture (`src/`)**: Split into `config.js`, `security.js`, `monitoring.js`, `services.js`, `docker.js`, `console.js`, `projects.js`, `backup.js`, and `ai.js`.
- **OpenAI Responses API Assistant**: Expanded read-only diagnostic tools (`get_top_processes`, `analyze_disk_usage`, `get_project_files`, `get_project_logs`, `get_docker_logs`, `list_backups`) and approval-gated write tools (`start_project`, `stop_project`, `restart_project`, `create_project_backup`), with lightweight chat history persistence and connection status tracking.
- **Secure Command Console**: Allowlist-based Linux command console with shell-injection prevention, separation of read-only vs approval-required mutations, command history, copy/clear, and audit logging.
- **Quick Actions & Protected Services**: System health check, Netdata/self restart, and typed confirmation (`REBOOT SERVER`, `SHUTDOWN SERVER`) for power actions; hard protection for `ssh`, `tailscaled`, `cloudflared`, `docker`.
- **Full Project Manager**: Support for `node-api`, `express-api`, `static-web`, and `python-app` templates, file browser & code editor, dependency install, isolated process runner with port management, project logs, and typed-confirmation delete.
- **Backup & Restore**: Lightweight gzipped project backups excluding `.env` and `node_modules`, with approval-gated restore and delete.
- **Deep Monitoring**: Added Swap, Network RX/TX rates, thermal sensor temperature, top CPU processes, and disk/directory breakdown.
- **Professional UI**: 10 navigation sections, consistent SVG icons, 4 themes (`light`, `dark`, `midnight`, `system`), responsive layout, and zero external CDN dependencies.
- **Operations & CI**: Added `upgrade.sh`, `rollback.sh`, `diagnose-remote.sh`, `SECURITY.md`, and GitHub Actions CI.

## v0.1.0 — Lightweight MVP
- Initial release with basic `/proc` monitoring, systemd status, project scaffolding, and OpenAI Responses API MVP.
