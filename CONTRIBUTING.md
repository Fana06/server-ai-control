# Contributing

Thanks for considering a contribution.

1. Open an issue describing the use case or bug before making a large change.
2. Keep changes focused and avoid adding runtime dependencies without explaining their resource and security impact.
3. Never include real `.env` files, API keys, passwords, hostnames, IP addresses, logs, backups, or user project data in commits or issue attachments.
4. Run the checks before opening a pull request:

   ```bash
   npm run check
   ```

5. Explain any changes to privileged helpers, sudoers rules, project isolation, Docker access, or network exposure in the pull request.
6. Update the README and changelog when user-facing behavior or installation steps change.

By submitting a contribution, you agree that it may be distributed under the repository's MIT license.
