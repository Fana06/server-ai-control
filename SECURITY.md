# Security Policy & Architecture

## Threat Model & Least Privilege

Server AI Control is designed for small, resource-constrained Debian 13 servers where security and predictability matter:

1. **Localhost-Only Binding**: The HTTP server binds strictly to `127.0.0.1:3030`. Do not expose port `3030` directly to the internet. Remote access is published exclusively through an existing **Cloudflare Tunnel** protected by **Cloudflare Access**, with dashboard password authentication as a second layer.
2. **Authentication & Sessions**:
   - Timing-safe password verification (`crypto.timingSafeEqual`).
   - HMAC-SHA256 signed `HttpOnly`, `SameSite=Strict` session cookies (`Secure` when behind HTTPS reverse proxy).
   - Rate limiting on `/api/login`, `/api/chat`, and `/api/console/exec`.
   - Origin validation on `POST` requests.
3. **AI Assistant Guardrails**:
   - `OPENAI_API_KEY` stays strictly in backend `.env` (`chmod 600`) and is never sent to the browser or logged.
   - AI has **no** root shell, **no** reboot/shutdown tool, **no** firewall tool, and **no** database/volume deletion tool.
   - All mutating AI actions (`create_project`, `write_project_files`, `install_project_dependencies`, `start_project`, `stop_project`, `restart_project`, `create_project_backup`) require explicit human approval in the UI.
4. **Command Console Allowlist**:
   - Rejects shell chaining (`;`, `&&`, `||`, `|`, `` ` ``, `$()`, redirection, quotes) and arbitrary `sudo`/`sh`/`bash`.
   - Executes via `execFile` with `shell: false` and a sanitized environment (without `OPENAI_API_KEY`, `DASHBOARD_PASSWORD`, or `SESSION_SECRET`).
   - Separates read-only inspection commands from approval-gated mutation commands.
5. **Protected Services & Power Confirmation**:
   - `ssh`, `sshd`, `tailscaled`, `cloudflared`, and `docker` cannot be stopped or restarted from the dashboard.
   - Reboot requires typing `REBOOT SERVER`; Shutdown requires typing `SHUTDOWN SERVER`; Project deletion requires typing `DELETE PROJECT`.
6. **Project Isolation**:
   - Projects cannot read `.env`, `.pem`, `.key`, or dashboard secrets; runtime env vars are stripped before spawning project processes.
   - Path traversal and symlink escapes inside workspaces are rejected.

## Public Repository Hygiene
Never commit `.env`, `data/`, `workspace/`, private domains, IP addresses, Cloudflare Tunnel tokens, or API keys.
