---
title: Gemini
description: Add your workspace’s /mcp URL to Gemini on the web, then use the connection in chat.
order: 5
section: Connectors
---

In Gemini on the web, go to **Settings → Connected Apps**. Under **Custom apps**, add your Open Artifacts connection link ending in `/mcp`. If you don't see **Connected Apps**, look under **Personal Intelligence**.

1. In [Open Artifacts Desktop](/docs/desktop/), choose **Settings → Desktop → Advanced → Manual setup → Copy link**.
2. Paste the link into Gemini's custom app field, select **Next** and sign in to Open Artifacts. Check the workspace name before connecting.
3. In a new Gemini chat, type `@` and choose Open Artifacts.

For the `gemini` terminal command, follow the [Gemini CLI guide](/docs/connectors/gemini-cli/).

## Manual setup

Without Desktop, use your workspace's web address with `/mcp` at the end, for example `https://artifacts.example.com/mcp`. Enter it in the same custom app field. If the field is missing, check [Google's custom app requirements](https://support.google.com/gemini/answer/17209137?hl=en) for your account or [connect another app](/docs/connect-agents/).

## Verify publishing and comments

Ask Gemini to publish a private packing list on Open Artifacts and return the link. Open the artifact and comment “Remember the raincoat.” Ask Gemini in chat to read the comment and update the list, then reopen the same link.

If your account only allows reading, give Gemini an existing page link and ask it to repeat the latest comment. Gemini checks on request. For live comment delivery, use a [supported Desktop app](/docs/connect-agents/#desktop-apps).
