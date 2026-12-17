---
title: Claude Code
description: Connect Claude Code in one click with Open Artifacts Desktop to publish from your project and receive live comments.
order: 5
section: Connectors
---

In [Open Artifacts Desktop](/docs/desktop/), go to **Settings → Desktop → AI apps** and switch on **Claude Code** under **Publish and receive comments**. Once it says **Connected**, start a fresh Claude Code session in your project. This also covers the [Code tab in Claude Desktop](/docs/claude-and-chatgpt/).

## Verify publishing and comments

1. In Desktop, choose **Copy test prompt** for Claude Code. Paste it into the session and send it.
2. Open the artifact Claude publishes. Mention the active session with `@` in a comment and ask it to add a heading called “Next steps”.
3. Look for **Verified** in Desktop and the new heading on the page. Keep the session open. If nothing arrives, check the [Desktop helper](/docs/desktop/#check-the-helper).

## Manual setup

For a direct connection, replace `artifacts.example.com` with your workspace host. In a terminal, run this command.

```sh
claude mcp add --transport http -s user open-artifacts https://artifacts.example.com/mcp
```

Open Claude Code, run `/mcp`, select `open-artifacts` and sign in. Ask Claude to publish a private test page and read your comment. For live delivery without Desktop, [install the agent bus](/docs/agent-bus/).
