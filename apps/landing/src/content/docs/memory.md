---
title: Memory
description: Save preferences and project notes privately so your agents can pick up where you left off.
order: 11
section: Guides
---

<!-- Tutorial video goes here when the recording is ready. -->

Open **Memory** in the sidebar or go to `/memory` in your workspace. When Memory is enabled, your notes are private to your account, even on a team. Connecting another AI app to your Memory lets it use the same notes. Teammates have their own.

## Connect an agent

1. On the first visit to **Memory**, choose **Copy URL**. You can also add `/memory/mcp` to your workspace address, as in `https://artifacts.example.com/memory/mcp`.
2. In your AI app, [add a remote MCP connection](/docs/connect-agents/#manual-setup) named `open-artifacts-memory`. Paste that URL and sign in with your workspace account. Keep the separate `/mcp` connection for publishing pages and reading comments.
3. Start a new chat. Ask the agent to run `load_memory` and tell you which project it loaded. An empty list is fine the first time.

## Choose Global or Project

Use **Global** for preferences that apply across projects, such as how you like summaries written. Use **Project** for details that belong to one project, such as the day your team sends its weekly update. A project rule takes precedence when it conflicts with a global rule.

Try saving a project note.

> Save a regular memory for the project `picnic`. We order lunch on Thursdays.

Open **Memory** and look under **Projects** for `picnic`. Start a fresh chat and ask **Load the picnic project from Memory. When do we order lunch?**

An agent linked to the [agent bus](/docs/agent-bus/) can pick up the project from the repository it's working in. If the wrong project loads, give the agent the full project key shown in Memory. You can move a note between Global and a project from its menu.

## Approve an Always-on rule

Regular notes are available when an agent looks them up. An **Always-on** rule goes into the agent's instructions when a session starts. Try this with a connected agent.

> Propose a Global Always-on rule to start each weekly update with the next deadline.

Review the wording and scope on the Ask card. Choose **Add to Always-on**, **Save as regular memory** or **Don't save**. The rule only becomes active after you approve it. A Global rule loads across connected sessions. A Project rule loads automatically only when the linked session matches that project.

To keep a note without loading it every time, open its menu and choose **Remove from Always-on**. See [Memory tools](/docs/mcp-tools/#shared-memory) for how agents load, save, search and forget notes.
