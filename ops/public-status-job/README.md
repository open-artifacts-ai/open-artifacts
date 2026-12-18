# Daily public Status & Shipped job

Keeps the two public Open Artifacts pages current every day from a scheduled job host:

- **Status:** [`tDY13CesmimwWyyf`](https://artifacts.leourbina.com/a/tDY13CesmimwWyyf) (current release, what is being built now, what shipped recently)
- **Shipped:** [`3BXTbgBYex262cSq`](https://artifacts.leourbina.com/a/3BXTbgBYex262cSq) (full day-by-day history; comments stay open to everyone)

## Security & privacy boundary

1. **Deterministic shell pipeline, zero-tool LLM:** `run.sh` acquires an exclusive `flock`, creates a private `mktemp -d` workspace with an `EXIT` cleanup trap, fetches public-only `gh` data from `open-artifacts-ai/open-artifacts`, and fetches the current HTML of only the two hardcoded public artifact IDs. It invokes the LLM with `--setting-sources ""`, `--tools ""`, `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`, and `settings.template.json` (zero allowed tools, all shell/file/MCP tools denied). All GitHub and HTML inputs are fenced as untrusted data.
2. **Deterministic pre-publish gate (`check-publish.mjs`):** `run.sh` runs `check-publish.mjs` on each generated HTML candidate **before** publishing:
   - Scans raw HTML, HTML-entity-decoded text (named, decimal, and hex entities), and tag-stripped text for private repo references (`open-artifacts-cloud`), staging/hosted install hostnames (`open-artifacts-staging.app`, `*.open-artifacts.app`, `oa-s-*`, `oa-p-*`), and secret/token patterns (`oa_pat_`, `oa_machine_`, `ghp_`, `gho_`, `ghs_`, `ghu_`, `github_pat_`, `sk_live_`, `sk-ant-`, `sk-proj-`, `qf_`).
   - Supports an optional operator-local blocklist file via `--blocklist <path>` or `OA_STATUS_JOB_BLOCKLIST_FILE` (one case-insensitive literal or `/regex/` per line; `#` comments ignored) so private or customer names stay strictly on the job host and never enter git.
   - Validates that the HTML includes a real `YYYY-MM-DD HH:MM UTC` timestamp in a sane year range (`2024..2099`) and rejects malformed timestamps (such as `2026-12-06T08:00 UTC`).
   - Computes a normalized SHA-256 hash (ignoring UTC timestamps and whitespace) so publishing is skipped when nothing changed.
   - Exit codes: `0` = clean and changed (publish only to the hardcoded ID), `2` = clean and unchanged (skip), `1` = leak detected, invalid timestamp, or error (abort loudly without publishing).

## Files

- `prompt.md` — read-only generation instructions for the zero-tool LLM step.
- `run.sh` — deterministic wrapper invoked by systemd, logging to `~/.local/state/oa-public-status-job/`.
- `check-publish.mjs` — standalone Node >= 22 pre-publish leak scanner, timestamp validator, and change detector.
- `settings.template.json` — deny-all Claude Code permission template (`allow: []`).
- `oa-public-status-job.service` / `oa-public-status-job.timer` — systemd user unit templates.

## Install on the job host

### 1. Copy the deny-all settings file

```sh
mkdir -p ~/.config/oa-public-status-job
cp ops/public-status-job/settings.template.json ~/.config/oa-public-status-job/settings.json
```

### 2. Configure host credentials and optional local blocklist

Before enabling the timer, the operator sets up the job host's credentials manually:

1. **GitHub CLI (read-only public access):** sign in with `gh auth login` (or configure a read-only public token) and verify `gh release list -R open-artifacts-ai/open-artifacts --limit 1` succeeds.
2. **Open Artifacts publish token:** save a personal access token with permission to publish new versions of `tDY13CesmimwWyyf` and `3BXTbgBYex262cSq` at `~/.config/oa-public-status-job/token` (`chmod 600`), or pass `OA_API_TOKEN` / `OA_STATUS_JOB_PUBLISH_CMD`.
3. **Optional local blocklist:** create `~/.config/oa-public-status-job/blocklist.txt` (`chmod 600`) with any private hostnames or customer names (one literal or `/regex/` per line) and set `OA_STATUS_JOB_BLOCKLIST_FILE` in the service unit. Never commit this file to git.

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
node ops/public-status-job/check-publish.mjs \
  --file candidate.html \
  --prev-file previous.html \
  --blocklist ~/.config/oa-public-status-job/blocklist.txt \
  --json
```

Trigger a manual run via systemd:

```sh
systemctl --user start oa-public-status-job.service
journalctl --user -u oa-public-status-job.service -n 50 --no-pager
```
