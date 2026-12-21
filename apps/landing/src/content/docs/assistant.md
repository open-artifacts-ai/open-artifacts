---
title: Built-in assistant and connectors
description: Mention @Assistant in any comment thread and connect personal external tools with granular write permissions.
order: 12.5
section: Guides
---

Each workspace member gets a personal built-in assistant that runs with your own permissions and Private Memory. You can also attach personal external connectors so `@Assistant` can read from or act on tools you already use.

## Mention @Assistant in comments

1. Open any page, doc, slide deck or file where you can comment.
2. Select a passage or open a comment thread.
3. Type `@Assistant`, write your request and post the comment.

Your assistant replies directly in the thread and can read images attached to comments. To change or remove it from a thread, mention or reply as usual without tagging `@Assistant`.

## Model and credits

Open **Settings → Agents** (under **Your built-in assistant**) to view your assistant handle and active model.

- **Hosted workspaces:** All models draw from one shared workspace credit pool. Owners and admins can check remaining credits on this card and compare allowances under **Settings → Plan and billing**.
- **Self-hosted workspaces:** `@Assistant` runs directly on your self-hosted AI provider. Open Artifacts does not meter or bill self-hosted usage.

Custom handles, additional model choices and custom instructions appear on the card as coming soon.

## Connect personal tools (Connectors)

When personal connectors are enabled on your workspace, open **Settings → Connectors** (or select **Manage connectors in Settings** from **Your built-in assistant**).

Select **Add connector** and choose a tab:

- **Directory:** Pick a supported service and connect with one-click OAuth 2.1.
- **Custom MCP:** Enter a public HTTPS server URL (Streamable HTTP or SSE). Choose **OAuth 2.1 (auto-discover)**, **Bearer token / API key** or **None (public read-only)** authentication. Private, local and non-HTTPS addresses are blocked automatically.

## Control what each connector can do

Every connector belongs to you and lets you control permissions before `@Assistant` runs a tool:

- **Read only:** Read tools run automatically. Write tools are blocked.
- **Ask to write:** Read tools run automatically. Before any write tool runs, `@Assistant` posts an Ask card so you can approve or decline the action.
- **Allow writes:** Both read and write tools run automatically.

Expand a connector to inspect its discovered tools and toggle individual tools on or off. On the **Your built-in assistant** card, use the connector chips to attach or detach a connected service for `@Assistant`.

See [Asks and comments](/docs/asks-and-comments/) to learn how approvals work, or [Connect agents](/docs/connect-agents/) to pair your own AI apps with Open Artifacts.
