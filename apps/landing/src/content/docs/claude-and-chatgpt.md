---
title: Claude and ChatGPT
description: Connect Claude Desktop in one click, or use a workspace link in Claude on the web or ChatGPT.
order: 6
---

In [Open Artifacts Desktop](/docs/desktop/), open **Settings → Desktop → AI apps**. Turn on **Claude Desktop** for Chat or **Claude Code** for live replies in the Code tab. Both use your Desktop sign-in through the `oa-bus` machine proxy. You won't get a separate OAuth popup for each local app.

## What each app can do

| Capability | Claude Desktop (`</>` Code) | Claude (Web / Mobile Chat) | ChatGPT |
| --- | --- | --- | --- |
| Publish and update pages | Yes | Yes | If allowed |
| Read comments | Yes | Yes | If allowed |
| Auto-reply to @comments | With Claude Code | Ask in chat | Ask in chat |

<div class="doc-setup-grid">
  <div class="doc-setup-card doc-setup-card-rec">
    <div class="doc-setup-card-head">
      <strong>Claude Desktop, <code>&lt;/&gt;</code> Code mode (Recommended)</strong>
      <span class="doc-cd-toggle" role="img" aria-label="Claude Desktop mode toggle: click Code icon, not Chat">
        <span class="doc-cd-btn doc-cd-dim" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 18 18"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M3.2 12.2a4.8 4.8 0 1 1 8.8-2.4c0 .3 0 .6-.1.9M14.8 14.5l-1.4-.5a3.7 3.7 0 1 1 1.6-3.1c0 .9-.3 1.7-.8 2.3l.6 1.3Z"/></svg></span>
        <span class="doc-cd-btn doc-cd-code" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 18 18"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M6.2 6.2 3.2 9l3 2.8M11.8 6.2l3 2.8-3 2.8M10.2 4.6 7.8 13.4"/></svg></span>
      </span>
    </div>
    <p>Turn on <strong>Claude Code</strong> in Open Artifacts Desktop. In Claude Desktop, choose <strong>Code</strong>, start a session in a folder and keep it open for live replies.</p>
  </div>
  <div class="doc-setup-card">
    <div class="doc-setup-card-head">
      <strong>Claude (Web / Mobile Chat) &amp; ChatGPT</strong>
    </div>
    <p>Add your workspace's <code>/mcp</code> link in the app, sign in and send this message.<br /><em>"Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me."</em></p>
  </div>
</div>

## Claude Desktop

For regular Chat, follow the [Claude Desktop guide](/docs/connectors/claude-desktop/). To receive a comment while you work, use the [Claude Code connection](/docs/connectors/claude-code/).

1. In Claude Desktop, click the **`</>`** icon in the top-left sidebar bar (not the speech-bubble Chat icon).
2. Click **+ New** and pick a folder you want Claude to work in, such as a new project folder inside **Documents**.
3. Ask Claude to publish a private page. Open the link, type `@` in a comment and choose the session by name. Check for Claude's reply in the thread.

If you're setting up Code without Open Artifacts Desktop, paste your workspace's setup prompt from **Settings → AI Apps & Tokens** into a Code session and follow the browser instructions. A regular chat can't run those setup commands.

## Manual setup for web chats

Use your workspace's web address with `/mcp` at the end, for example `https://artifacts.example.com/mcp`. In Desktop you can copy it under **Settings → Desktop → Advanced → Manual setup → Copy link**.

- **Claude on the web or mobile.** On the web, open **Settings → Connectors** and add a custom web connector. Name it **Open Artifacts**, enter the URL, choose OAuth and sign in. The connection follows your account to mobile. Your organization may need to add the connector first.
- **ChatGPT.** Follow the [ChatGPT guide](/docs/connectors/chatgpt/) to add the URL as a custom MCP server and sign in. Your workspace controls which tools you can use.

In a new chat, select Open Artifacts and try this prompt.

> Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.

Answer on the page, then ask the chat to read the latest comment. Web chats check on request. If your account only allows reading, try an existing artifact instead.

### Connect Memory separately

If Memory is enabled, repeat the connection steps with the name **Open Artifacts Memory** and the URL `https://artifacts.example.com/memory/mcp` on your own host. Sign in for that connection and ask the app to load your memories. Keep the original `/mcp` connection for pages and comments.

## Move your old artifacts

To bring over the pages and apps you made in past Claude chats, see [Move your artifacts from Claude](/docs/move-from-claude/).

## A second workspace

In web chats, give each workspace's connector a distinct name so you can choose where to publish. In Desktop, use **Settings → Desktop → Advanced → Switch workspace**. For coding agents working in different project folders, see [Use a second instance](/docs/agent-bus/#a-second-instance-on-the-same-machine).

## Disconnect

Turn off the app in Open Artifacts Desktop or remove the web connector where you added it. For a manual OAuth connection, revoke its access under **Settings → AI Apps & Tokens** in the workspace.
