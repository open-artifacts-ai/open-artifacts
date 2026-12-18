---
title: Claude Desktop
description: Connect Claude Desktop in one click with Open Artifacts Desktop and publish from Chat.
order: 5
section: Connectors
---

In [Open Artifacts Desktop](/docs/desktop/), go to **Settings → Desktop → AI apps** and turn on **Claude Desktop** under **Publish only**. If Claude is already running, choose **Reopen Claude** or quit and reopen it. Start a new chat after the status changes to **Connected**.

## Verify publishing and comments

1. Ask Claude to “Publish a private welcome page on Open Artifacts and send me the link.”
2. Open the artifact and comment “Please add a second greeting.”
3. In the same chat, ask Claude to read your latest comment and update the page. Check for both greetings at the original link.

Regular Chat checks comments on request. For live delivery, turn on [Claude Code](/docs/connectors/claude-code/) and use Claude Desktop's **`</>` Code** tab.

## Manual setup

In Claude, open **Settings → Connectors** and add a custom web connector. Name it **Open Artifacts**, use your workspace address with `/mcp` appended (for example `https://artifacts.example.com/mcp`) and sign in with OAuth. Select the connector in a new chat. See [Claude and ChatGPT](/docs/claude-and-chatgpt/) for the differences between Chat and Code.
