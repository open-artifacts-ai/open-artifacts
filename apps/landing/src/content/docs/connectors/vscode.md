---
title: VS Code
description: Connect VS Code in one click with Open Artifacts Desktop to publish from Copilot Chat.
order: 5
section: Connectors
---

In [Open Artifacts Desktop](/docs/desktop/), open **Settings → Desktop → AI apps**. Turn on **VS Code** under **Publish only** and wait for **Connected**. Reopen VS Code, open a project and start an agent chat with Copilot.

## Verify publishing and comments

1. Ask Copilot to publish a private Open Artifacts page with three steps for trying a new feature. Ask for the link.
2. Open the artifact and comment “Add a final step for reporting a bug.”
3. Ask Copilot in chat to read the latest comment and revise the page. Open the same link to check for a fourth step.

Copilot checks for comments on request. For live delivery, choose an [app that receives comments](/docs/connect-agents/#desktop-apps).

## Manual setup

1. Open the VS Code Command Palette and run **MCP: Add Server**. Select the HTTP option.
2. Enter your workspace address followed by `/mcp`, for example `https://artifacts.example.com/mcp`. Name the server `open-artifacts` and choose your user configuration.
3. Sign in when prompted. Run **MCP: List Servers** and check that the server is running. In chat, check the tools picker for Open Artifacts.

If you can't add servers, check your organization's [MCP settings for VS Code](https://code.visualstudio.com/docs/agent-customization/mcp-servers).
