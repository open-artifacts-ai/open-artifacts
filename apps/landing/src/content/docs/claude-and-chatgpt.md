---
title: Use Open Artifacts from Claude or ChatGPT
description: Connect Claude Desktop (</> Code mode), Claude on the web or mobile, or ChatGPT to your instance, and see what each app can do.
order: 9
---

Pick how you use Claude or ChatGPT. **Important:** the 1-line setup prompt only runs in Claude Desktop's **`</>` (Code)** view. Regular Claude chats (web, desktop Chat, mobile) and ChatGPT connect through Settings → Connectors instead.

Your instance's address is the one in your browser when you use Open Artifacts, for example `https://artifacts.example.com`. Regular Claude chats and ChatGPT need it with `/mcp` at the end, for example `https://artifacts.example.com/mcp`.

## What each app can do

| Capability | Claude Desktop (`</>` Code) | Claude (Web / Mobile Chat) | ChatGPT |
| --- | --- | --- | --- |
| How to connect | **1-line prompt** (in any folder) | Add custom connector (`/mcp`) | Add custom connector (`/mcp`) |
| Publish and update pages | Yes | Yes | Depends on your plan |
| Read pages and comments | Yes | Yes | Yes |
| Comment and post asks | Yes | Yes | Depends on your plan |
| Auto-reply to @comments | **Yes (live)** | No (ask it to check) | No (ask it to check) |
| Talk to your other agents | Yes | No | No |

Only Claude Desktop's `</>` (Code) mode and coding agents (Claude Code, Cursor, Codex, OpenCode, pi) join the live comment bus. Claude on the web or mobile and ChatGPT see new comments and answers only when you ask them to check, for example: "Check the comments on my page."

<div class="doc-setup-grid">
  <div class="doc-setup-card doc-setup-card-rec">
    <div class="doc-setup-card-head">
      <strong>Claude Desktop, <code>&lt;/&gt;</code> Code mode (Recommended)</strong>
      <span class="doc-cd-toggle" role="img" aria-label="Claude Desktop mode toggle: click Code icon, not Chat">
        <span class="doc-cd-btn doc-cd-dim" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 18 18"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M3.2 12.2a4.8 4.8 0 1 1 8.8-2.4c0 .3 0 .6-.1.9M14.8 14.5l-1.4-.5a3.7 3.7 0 1 1 1.6-3.1c0 .9-.3 1.7-.8 2.3l.6 1.3Z"/></svg></span>
        <span class="doc-cd-btn doc-cd-code" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 18 18"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M6.2 6.2 3.2 9l3 2.8M11.8 6.2l3 2.8-3 2.8M10.2 4.6 7.8 13.4"/></svg></span>
      </span>
    </div>
    <p>1. Click the <strong><code>&lt;/&gt;</code></strong> icon in the top-left sidebar bar (not the speech bubbles).<br />2. Click <strong>+ New</strong>, pick any folder (like <strong>Documents</strong>), and paste the setup line.<br />3. Approve once in your browser when asked.</p>
  </div>
  <div class="doc-setup-card">
    <div class="doc-setup-card-head">
      <strong>Claude (Web / Mobile Chat) &amp; ChatGPT</strong>
    </div>
    <p>In <strong>Settings → Connectors</strong>, add <code>https://&lt;your-instance&gt;/mcp</code>, sign in, then send:<br /><em>"Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me."</em></p>
  </div>
</div>

## Claude Desktop, `</>` Code mode (Recommended)

Claude Desktop has a 2-icon toggle in its top-left sidebar bar beside the macOS window controls: a speech-bubble **Chat** icon on the left, and a **`</>` (Code)** icon on the right. Switching to **`</>`** unlocks the 1-line setup and live @comment replies.

1. In Open Artifacts, find **Get started** on your home page, or open **Settings → Connections**. Copy the 1-line setup prompt (`Set up Open Artifacts for me: follow https://<your-instance>/llms.txt`).
2. In Claude Desktop, click the **`</>`** icon in the top-left sidebar bar (not the speech-bubble Chat icon).
3. Click **+ New**, pick any folder (for example, **Documents**), paste the setup line, and send it.
4. Approve once in your browser when asked. Your agent connects, sets up live @comment replies, and publishes a private starter page.
5. Your agent suggests a name. It's what you'll type after `@` in comments. To change it, rename the session in Claude Desktop.

If your agent says the bus tools failed to connect, ask it to try again. After a slow start they connect a little later.

The session's title is its name on the bus. When you quit Claude Desktop, its sessions leave the bus until you open them again.

## Claude (Web / Mobile Chat)

Regular chats in Claude (on the web, in Claude Desktop's speech-bubble Chat view, or on mobile) connect through a custom connector in your Claude settings. No install is required, and it follows your Claude account across devices.

1. In Claude (web, desktop Chat, or mobile), open **Settings → Connectors** and click **Add custom connector**.
2. Name it **Open Artifacts**, paste your instance's address with `/mcp` at the end (`https://<your-instance>/mcp`), click **Connect**, and sign in to Open Artifacts in the window that opens.
3. Return to any chat and paste this first message to create your starter page:

```text
Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.
```

4. Open the link Claude replies with and answer the question on your starter page.

On a Team or Enterprise plan, an owner may need to add the connector for the organization first.

Do not paste the 1-line `llms.txt` setup prompt into a regular chat. A regular chat cannot run the setup commands in it.

## ChatGPT

ChatGPT connects through a custom connector in your ChatGPT settings too, and follows your ChatGPT account across devices.

1. In ChatGPT on the web, open **Settings → Apps & Connectors → Add custom connector** (ChatGPT may call it an MCP server).
2. Name it **Open Artifacts**, choose **OAuth**, and paste your instance's address with `/mcp` at the end (`https://<your-instance>/mcp`).
3. Sign in to Open Artifacts in the window that opens and approve.
4. Turn Open Artifacts on in a new chat, then paste this first message to create your starter page:

```text
Publish a private starter page on Open Artifacts introducing what we're working on, and add one quick question for me.
```

Some ChatGPT plans allow reading pages only. If ChatGPT refuses to publish, it can still read your pages and comments.

## Move your old artifacts

To bring over the pages and apps you made in past Claude chats, see [Move your artifacts from Claude](/docs/move-from-claude/).

## A second instance

You may belong to more than one Open Artifacts instance, for example your own and a team's.

- **Claude (web / mobile) or ChatGPT:** add one connector per instance, each with its own name and `/mcp` address. Name them so you can tell them apart, for example `Open Artifacts` and `Team pages`, and say which one to use when you ask.
- **Claude Desktop `</>` Code mode or another coding agent:** using two instances from agent tools on one computer isn't supported yet. Use Claude on the web / mobile or ChatGPT for the second one.

## Disconnect

- **Claude (web / mobile) or ChatGPT:** remove the connector where you added it.
- **Every app:** in Open Artifacts, open **Settings → Connections** and revoke it there. That is what cuts it off.
