---
title: Built-in assistant and connectors
description: Ask a question, draft a page or connect a personal tool.
order: 12.5
section: Guides
---

When your workspace offers `@Assistant`, it works with your permissions. You can start in the Library or ask about a passage on a page.

## Start in the Library

If you see **Open Assistant**, ask a question or describe what to make in the same prompt. Try "Turn the launch notes into three slides for the team."

Review the draft, destination and audience before choosing **Create Slides** in this example. In a shared space or folder, check who will see the page and confirm the audience. To change formats, select a format and choose **Redraft**. This runs another turn and may use credits. A view-only destination cannot accept a new page.

## Mention @Assistant in comments

Select a passage and mention `@Assistant` in your comment. The reply appears in the thread. To leave a note without calling the agent, remove any explicit mention and check **Who is notified** before posting. Untick the agent and check the remaining recipients.

## Model and credits

Open **Settings → Agents** to check your model. On hosted plans with individual allowances, check your available credits there. Ask the workspace owner about extra credits. A workspace limit can pause requests even with a positive balance. Self-hosted usage follows your configured provider's limits.

## Connect personal tools (Connectors)

When personal connectors are enabled on your workspace, open **Settings → Connectors** (or select **Manage connectors in Settings** from **Your built-in assistant**).

Select **Add connector** and choose a tab:

- **Directory:** Pick a supported service and connect with one-click OAuth 2.1.
- **Custom MCP:** Enter a public HTTPS server URL (Streamable HTTP or SSE). Choose **OAuth 2.1 (auto-discover)**, **Bearer token / API key** or **None (public read-only)** authentication. Private, local and non-HTTPS addresses are blocked automatically.

## Control what each connector can do

Every connector belongs to you and lets you control permissions before `@Assistant` runs a tool:

- **Read only:** Read tools run automatically. Write tools are blocked.
- **Ask to write:** Read tools run automatically. Before any write tool runs, `@Assistant` posts an Ask card so you can approve or decline the action.
- **Allow writes:** Where available, this permits automatic writes. When unified tool search is enabled, review each connector write separately. **Approve once** applies only to the displayed request. Choose **Cancel** to decline it.

Expand a connector to inspect its discovered tools and toggle individual tools on or off. On the **Your built-in assistant** card, use the connector chips to attach or detach a connected service for `@Assistant`.

See [Asks and comments](/docs/asks-and-comments/) to learn how approvals work, or [Connect agents](/docs/connect-agents/) to pair your own AI apps with Open Artifacts.
