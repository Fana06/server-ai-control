# Security Notes

Server AI Control is an administrative dashboard. Treat it as a privileged application even though it does not expose a general-purpose root shell.

## Deployment checklist

- Keep the HTTP listener bound to `127.0.0.1` unless a separate network security design has been reviewed.
- Prefer SSH port forwarding or a reverse proxy with SSO/MFA. For Cloudflare Tunnel, configure Cloudflare Access before publishing the hostname.
- Use a unique dashboard password and keep `.env` readable only by the service account/root as configured by the installer.
- Never commit `.env`, runtime data, backups, project workspaces, logs, API keys, cookies, or tunnel credentials.
- Keep Debian, Node.js, and system packages updated.
- Restrict `/etc/server-ai-control/*.allow` files to root ownership and review entries before adding them.
- Do not add critical networking, remote-access, container-runtime, or dashboard services to the controllable service allowlist.
- Do not add untrusted containers to the Docker control allowlist.
- Run only trusted project code. The systemd runner limits some resources and filesystem access but is not a complete VM/container isolation boundary.
- Review audit logs and backup contents periodically.

## Reporting a vulnerability

Do not publish credentials, exploit details, or sensitive server output in a public issue. Use GitHub's **Report a vulnerability** flow (Security Advisories) on the repository when private vulnerability reporting is enabled. Otherwise, contact the repository maintainer privately before public disclosure.

## Scope limitations

The project does not provide a general-purpose shell, firewall manager, OS package manager, database backup system, or full-host recovery image. The project runner is a constrained systemd service account, not a hardened multi-tenant sandbox. Administrators are responsible for network policy, host backups, patching, and reviewing any code they execute.
