---
title: Orca
description: Connect Orca (orca.dev) worktrees and agents to Open Artifacts via Settings, project .mcp.json, and oa-bus.
order: 5
section: Connectors
---

Use this guide for [Orca](https://orca.dev/) (`stablyai/orca`), the open-source desktop IDE that runs CLI coding agents such as Claude Code, Codex, OpenCode, Antigravity, and Cursor CLI side by side in isolated Git worktrees. For Orca container pods (`itsorca.dev`) or Orca Desktop (`orca-desktop.com`), see [Worktrees and pods](/docs/agent-bus/#worktrees-and-pods).

## Connect in Orca (Settings → MCP servers)

For workspace page tools across agents running on an Orca host, add Open Artifacts once in Orca:

1. Open **Settings → MCP servers** in Orca and choose **Add a server → Custom server**.
2. Paste your workspace MCP URL (replace `artifacts.example.com` with your workspace host) and choose **Add**:

```text
https://artifacts.example.com/mcp
```

3. Sign in once in the browser when prompted. Orca shares that sign-in across enabled agents on the host.
4. Click the server row to choose which **Agents** and **Workspaces** receive it.

To inspect the host's MCP inventory from a terminal, run `orca mcp list --json` on macOS or Windows. On Linux, use `orca-ide mcp list --json` outside Orca's own terminals, because `/usr/bin/orca` belongs to the GNOME screen reader.

## Project-level `.mcp.json`

Orca also reads repository-level `.mcp.json` (and `.cursor/mcp.json`) files and shows them read-only under **Settings → Repository → MCP servers → From this repo's files**. To share a workspace URL with a repository, add this entry under `mcpServers` in `.mcp.json` (replacing `artifacts.example.com` with your workspace host):

```json
{
  "mcpServers": {
    "open-artifacts": {
      "type": "http",
      "url": "https://artifacts.example.com/mcp"
    }
  }
}
```

Keep only one Open Artifacts connection per workspace host so agents do not load duplicate tools.

## Live comments and agent bus in Orca worktrees

Adding `/mcp` in Orca's settings gives agents page tools, while live comment delivery and agent-to-agent messaging come from installing the [agent bus](/docs/agent-bus/#install) (or enabling the underlying agent in [Open Artifacts Desktop](/docs/desktop/)) on the host running Orca:

- **Wire the underlying agent.** Follow the [Claude Code](/docs/connectors/claude-code/), [Codex](/docs/connectors/codex/), [OpenCode](/docs/connectors/opencode/), or [Antigravity](/docs/connectors/antigravity/) guide on the host. New Orca worktrees on that host reuse the installed bus tools.
- **Automatic Git worktree resolution.** Because Orca creates standard registered Git worktrees, each worktree automatically inherits its primary checkout's `oa-bus` instance mapping (`folders.json`) and `.oa-bus.json` namespace and approval, even when Orca stores the worktree outside the primary checkout.
- **Avoid duplicate Open Artifacts tools.** If an underlying agent such as Claude Code, Codex, or OpenCode already connects to Open Artifacts through Desktop or `oa-bus`, open **Settings → MCP servers** in Orca, select Open Artifacts, and switch off that agent under **Agents**. Leaving both enabled can expose two copies of Open Artifacts tools, and Orca's direct URL bypasses `oa-bus` session linking. Run `oa-bus doctor` inside an Orca worktree to check for duplicates.
- **Hot-swapped accounts.** Orca's System default accounts use `~/.claude` and `~/.codex` directly. Extra hot-swapped accounts run with per-account homes (`CLAUDE_CONFIG_DIR` or `CODEX_HOME` via `ORCA_CODEX_HOME`). Run `oa-bus doctor` inside an Orca terminal after switching accounts to confirm `oa_bus` is wired for that account home.

## Optional `orca.yaml` worktree check

In a repository root `orca.yaml`, you can verify worktree routing in `scripts.setup` when Orca provisions a new worktree (see [Orca's `orca.yaml` reference](https://orca.dev/docs/model/orca-yaml)):

```yaml
scripts:
  setup: |
    pnpm install
    command -v oa-bus >/dev/null && oa-bus status --instances || true
setupAgentStartupPolicy: wait-for-setup
```

## Verify publishing and comments

1. Open a terminal inside an Orca worktree and run `oa-bus status --instances` and `oa-bus doctor`. Confirm the worktree resolves the expected instance and namespace with no duplicate MCP warnings.
2. Start an underlying agent session in that worktree (or a chat tab in Orca) and ask it to call `self` and publish a private test page.
3. Open the published page, mention the session with `@` in a comment, and confirm the reply arrives.
