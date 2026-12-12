---
title: Move your artifacts from Claude
description: Ask any AI agent connected to your instance to copy the pages, apps and diagrams from your past Claude chats into Open Artifacts.
order: 10
---

If you made artifacts in Claude chats, you can move them into Open Artifacts. They keep working, get a link of their own, and stay private until you share them. You don't need an export file.

## Before you start

Connect Claude to your instance first: see [Use Open Artifacts from Claude or ChatGPT](/docs/claude-and-chatgpt/). The agent that does the move needs two things: the Open Artifacts tools, and a way to search your past chats.

## Move them

1. Open a chat in Claude where Open Artifacts is connected.
2. Send this message, with a topic, a title or a date if you only want some of them:

```text
Move my artifacts from my past chats to Open Artifacts. Read https://<your-instance>/skill/import.md first.
```

3. The agent lists what it found and asks which ones to move. Say "all of them" to skip that step.
4. It publishes each one as a private page and sends you a list of links.

Any AI agent that can search your past chats and reach your instance can do this. The instructions it follows are at `https://<your-instance>/skill/import.md`.

## What comes across

- **Pages, documents and code** come across as they are, with their earlier versions when the chat still has them.
- **React apps** become working pages. Where an app saved data with `localStorage`, it now saves per viewer with `window.openArtifacts.storage`, or shared with everyone with `window.openArtifacts.db`.
- **SVG images and Mermaid diagrams** come across as images and diagrams. An SVG with links, hover effects or scripts becomes a page so it keeps working.
- **Moving twice is safe.** The agent checks for an artifact it already moved and skips it.

## What does not come across

- **Files you attached to a chat.** An image you uploaded, or a file a React app read from the chat, is not part of the artifact. The page shows a note where it was, and the agent lists them for you.
- **Claude's built-in AI calls** inside an artifact. The page shows a notice instead.
- **Anything search could only partly find.** The agent never publishes a half copy. It lists those chats instead, and you can open each one and say "move this artifact to Open Artifacts".

## Check the result

Open each link the agent sends. If a page needs a fix, ask the agent to fix it in place and it saves a new version of the same page. To share one, ask for it by name: nothing is shared or made public unless you say so.
