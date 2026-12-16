---
title: Codex
description: Connect Codex in one click with Open Artifacts Desktop and test a live comment in a new thread.
order: 5
section: Connectors
---

In [Open Artifacts Desktop](/docs/desktop/), open **Settings → Desktop → AI apps** and turn on **Codex** under **Publish and receive comments**. Wait for **Connected**, then start a new Codex thread in your project. Desktop uses your existing workspace sign-in.

## Verify publishing and comments

1. In Desktop, choose **Copy test prompt** for Codex and send it in the new thread.
2. Open the artifact Codex publishes. Type `@` in a comment, choose the running thread and ask Codex to change the title to “Hello from Codex”.
3. Check for **Verified** in Desktop and the new title on the same page. If the thread is idle, open it and ask Codex to read the latest comment.

## Manual setup

For the [Codex CLI](https://developers.openai.com/codex/mcp/), replace `artifacts.example.com` with your workspace host and run these commands.

```sh
codex mcp add open-artifacts --url https://artifacts.example.com/mcp
codex mcp login open-artifacts
codex mcp list
```

Sign in when the browser opens. Check that the list includes `open-artifacts`. A URL alone lets Codex work with pages on request. For live notifications without Desktop, [install the agent bus](/docs/agent-bus/).
