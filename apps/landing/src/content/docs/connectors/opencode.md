---
title: OpenCode
description: Connect OpenCode in one click with Open Artifacts Desktop, then verify that a comment reaches your session.
order: 5
section: Connectors
---

In [Open Artifacts Desktop](/docs/desktop/), go to **Settings → Desktop → AI apps** and turn on **OpenCode** under **Publish and receive comments**. When the status reads **Connected**, start a new OpenCode session in your project.

## Verify publishing and comments

1. Choose **Copy test prompt** for OpenCode in Desktop, then send it in the new session.
2. Open the artifact OpenCode publishes. Mention the session with `@` in a comment and ask it to add one item to a checklist.
3. Look for **Verified** in Desktop. Check that the item appears on the original page. If it doesn't, ask OpenCode to read the thread and check the [Desktop helper](/docs/desktop/#check-the-helper).

## Manual setup

For [OpenCode v2](https://opencode.ai/docs/mcp-servers/), open your project in a terminal. Replace `artifacts.example.com` with your workspace host.

```sh
opencode mcp add open-artifacts --url https://artifacts.example.com/mcp
opencode mcp list
```

If authentication is needed, run `/mcps` in OpenCode, choose `open-artifacts` and sign in. For older versions, use the [original OpenCode configuration](/docs/connect-agents/#opencode). A direct URL lets you check comments on request. For live replies, [connect the agent bus](/docs/agent-bus/).
