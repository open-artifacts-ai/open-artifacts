# Daily public Status & Shipped job

Keeps the two public Open Artifacts pages current every day on `Leo-Workstation`:

- **Status:** [`tDY13CesmimwWyyf`](https://artifacts.leourbina.com/a/tDY13CesmimwWyyf) (current release, what is being built now, what shipped recently)
- **Shipped:** [`3BXTbgBYex262cSq`](https://artifacts.leourbina.com/a/3BXTbgBYex262cSq) (full day-by-day history; comments stay open to everyone)

## Security & privacy boundary

1. **Public repo only:** `settings.template.json` allows read-only `gh` commands strictly scoped to `-R open-artifacts-ai/open-artifacts` and denies `open-artifacts-cloud`, `gh api`, `gh repo`, and all destructive or sharing MCP tools.
2. **Pre-publish leak scanner & change detector (`check-publish.mjs`):**
   - Scans generated HTML for private repo references (`open-artifacts-cloud`), staging/customer install hostnames (`*.open-artifacts-staging.app`, `mit-ai`, `rl-*`, `oa-s-*`, `oa-p-*`), and secret/token patterns (`oa_pat_`, `oa_machine_`, `ghp_`, `gho_`, `github_pat_`, `sk_live_`, `qf_`).
   - Validates that the HTML includes a real `YYYY-MM-DD HH:MM UTC` timestamp from `date -u`.
   - Computes a normalized SHA-256 hash (ignoring UTC timestamps and whitespace) so publishing is skipped when nothing changed.
   - Exit codes: `0` = clean and changed (publish), `2` = clean and unchanged (skip), `1` = leak detected, invalid timestamp, or error (abort without publishing).

## Files

- `prompt.md` — headless Claude Code instructions.
- `run.sh` — wrapper invoked by systemd, logging to `~/.local/state/oa-public-status-job/`.
- `check-publish.mjs` — standalone Node >= 22 pre-publish leak scanner, timestamp validator, and change detector.
- `settings.template.json` — restricted Claude Code permission template.
- `oa-public-status-job.service` / `oa-public-status-job.timer` — systemd user unit templates.

## Install on `Leo-Workstation`

### 1. Copy the restricted settings file

```sh
mkdir -p ~/.config/oa-public-status-job
cp ops/public-status-job/settings.template.json ~/.config/oa-public-status-job/settings.json
```

Verify the MCP server name in `~/.config/oa-public-status-job/settings.json` matches the Open Artifacts MCP server name configured for the job user (`mcp__open-artifacts__*`).

### 2. One manual sign-in step (Leo)

Before enabling the timer on `Leo-Workstation`, put the job's two sign-ins in place manually:

1. **GitHub CLI (read-only public access):** sign in with `gh auth login` (or configure a read-only public token) and verify `gh release list -R open-artifacts-ai/open-artifacts --limit 1` succeeds.
2. **Open Artifacts MCP:** ensure the job's Claude Code profile is signed in to `artifacts.leourbina.com` with permission to read and publish `tDY13CesmimwWyyf` and `3BXTbgBYex262cSq`.

Handoff check: once both sign-ins are in place on `Leo-Workstation`, mark the "Done?" ask card on the rollout page.

### 3. Install and enable the systemd user timer

```sh
mkdir -p ~/.config/systemd/user
cp ops/public-status-job/oa-public-status-job.service ~/.config/systemd/user/
cp ops/public-status-job/oa-public-status-job.timer ~/.config/systemd/user/
# Edit ~/.config/systemd/user/oa-public-status-job.service if your checkout path differs from ~/code/open-artifacts.
systemctl --user daemon-reload
systemctl --user enable --now oa-public-status-job.timer
systemctl --user list-timers oa-public-status-job.timer
```

## Verify locally

Test the pre-publish checker directly:

```sh
node ops/public-status-job/check-publish.mjs --file candidate.html --prev-file previous.html --json
```

Trigger a manual run via systemd:

```sh
systemctl --user start oa-public-status-job.service
journalctl --user -u oa-public-status-job.service -n 50 --no-pager
```
