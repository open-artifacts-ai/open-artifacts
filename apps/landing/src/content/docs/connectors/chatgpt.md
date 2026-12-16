---
title: ChatGPT
description: Add your workspace’s /mcp URL in ChatGPT on the web to work with artifacts and comments.
order: 5
section: Connectors
---

In ChatGPT on the web, add your workspace's `/mcp` link under **Settings → Apps & Connectors**. If you see **Plugins** instead, open it, select the plus button and choose **Add custom MCP server**.

1. In [Open Artifacts Desktop](/docs/desktop/), choose **Settings → Desktop → AI apps → Web apps → Copy connection link** next to ChatGPT.
2. In ChatGPT, name the connection **Open Artifacts**, paste the link and choose **OAuth**. Review the tools and sign in to your workspace.
3. Start a chat and select Open Artifacts. Your plan and workspace permissions determine which tools you can use.

## Manual setup

Without Desktop, copy the address you use to open your workspace and append `/mcp`, for example `https://artifacts.example.com/mcp`. Use that URL in the custom server form. Some versions show **Settings → Apps → Create**. If you can't add a server, check [OpenAI's workspace requirements](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) or ask your administrator about access.

## Verify publishing and comments

Ask ChatGPT to publish a private page called “Weekend plans” and send you the link. If you only have read access, open an existing artifact you can comment on and give ChatGPT its link.

Leave a comment on the page suggesting a bike ride. Ask ChatGPT to read your latest comment and tell you which activity you suggested. ChatGPT checks on request. For live comment delivery, use a [supported Desktop app](/docs/connect-agents/#desktop-apps).
