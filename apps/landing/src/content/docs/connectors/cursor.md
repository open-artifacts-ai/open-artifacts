---
title: Cursor
description: Connect Cursor in one click with Open Artifacts Desktop and publish a project summary from your editor.
order: 5
section: Connectors
---

In [Open Artifacts Desktop](/docs/desktop/), open **Settings → Desktop → AI apps** and turn on **Cursor** under **Publish only**. When it shows **Connected**, reopen Cursor and start a new agent chat.

## Verify publishing and comments

1. Ask Cursor to publish a private Open Artifacts page with a short checklist for a code review and return its link.
2. Open the artifact and leave a comment asking for a test step.
3. In Cursor, ask the agent to read the latest comment, update the same page and reply in the thread. Check the link for the test step.

Cursor checks for comments when asked. For live delivery, use an [app that receives comments](/docs/connect-agents/#desktop-apps).

## Manual setup

Open `~/.cursor/mcp.json` for all your projects or `.cursor/mcp.json` for one project. Add this entry under `mcpServers`, keeping any other servers. Replace `artifacts.example.com` with your workspace host.

```json
{
  "mcpServers": {
    "open-artifacts": {
      "url": "https://artifacts.example.com/mcp"
    }
  }
}
```

Save the file, sign in when Cursor opens the browser and check that Open Artifacts tools are available in a new chat.
