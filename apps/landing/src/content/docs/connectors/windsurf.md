---
title: Windsurf
description: Connect Windsurf in one click with Open Artifacts Desktop and publish a page from Cascade.
order: 5
section: Connectors
---

In [Open Artifacts Desktop](/docs/desktop/), choose **Settings → Desktop → AI apps** and turn on **Windsurf** under **Publish only**. Once it shows **Connected**, reopen Windsurf and start a new Cascade chat.

## Verify publishing and comments

1. Ask Cascade to publish a private project checklist on Open Artifacts and give you the link.
2. Open the artifact and comment “Please add a documentation task.”
3. Ask Cascade to read the comment and update that checklist. Check for the new task at the same link.

Cascade checks comments when asked. For live delivery, use an [app that receives comments](/docs/connect-agents/#desktop-apps).

## Manual setup

Open Cascade's MCP configuration file, `~/.codeium/windsurf/mcp_config.json`. Merge the following entry into `mcpServers`, keeping existing entries. Replace `artifacts.example.com` with your workspace host.

```json
{
  "mcpServers": {
    "open-artifacts": {
      "serverUrl": "https://artifacts.example.com/mcp"
    }
  }
}
```

Save the file, refresh the MCP servers in Cascade and sign in to your workspace when prompted.
