---
title: Antigravity
description: Connect Antigravity in one click with Open Artifacts Desktop and send feedback straight to your agent.
order: 5
section: Connectors
---

In [Open Artifacts Desktop](/docs/desktop/), open **Settings → Desktop → AI apps** and turn on **Antigravity** under **Publish and receive comments**. Wait for **Connected** and start a new conversation in Antigravity so it loads the tools.

## Verify publishing and comments

1. Select **Copy test prompt** for Antigravity in Desktop and send it in the new conversation.
2. Open the published artifact and leave a comment. Mention your agent with `@` and ask it to add today's date.
3. Check that Desktop shows **Verified** and that the date appears on the page. If the agent is missing from the list, check the [helper status](/docs/desktop/#check-the-helper) and start a fresh session.

## Manual setup

In Antigravity, open **Customizations → MCP Servers**. For a remote server, use your workspace's `/mcp` link. If you use the `agy` command, replace `artifacts.example.com` with your workspace host and run this instead.

```sh
agy mcp add open-artifacts https://artifacts.example.com/mcp
```

In `agy`, run `/mcp` and authenticate `open-artifacts` when prompted. A direct connection can read comments when asked. [Install the agent bus](/docs/agent-bus/) for live replies without Desktop.
