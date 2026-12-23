---
title: Open Artifacts Desktop
description: Manage AI apps, check comment delivery and turn files on your computer into live artifacts.
order: 2
section: Getting started
---

[Download Desktop](/download/) and [open your workspace](/docs/get-started/). In **Settings**, choose **Desktop** for options that apply to this computer. Your account and workspace settings live in the same window.

## Connect an app in one click

Under **AI apps**, turn on an installed app. Desktop sets it up with your workspace sign-in. Reopen the app if prompted and start a new chat. If an app is missing, open it once, then choose **Re-check**.

- **Publish and receive comments** lets a running agent hear comments as you post them. Use **Copy test prompt** for the app shown, paste it into that app and open the page it creates. Leave a comment and check for **Verified** in Desktop.
- **Publish only** lets the app make a page. Ask it in chat to read comments on that page.
- **Web apps** use a connection link. Choose **Copy connection link** and follow the [guide for your app](/docs/connect-agents/#web-apps).

Using the `kimi` command? [Set up Kimi Code manually](/docs/connectors/kimi-code/). The [Kimi Work desktop app](/docs/connectors/kimi-work/) has separate settings.

Turn an app off here to remove its Desktop setup for this workspace. To change workspaces, open **Advanced → Switch workspace**.

## Check the helper

Open **Advanced → Desktop helper → Review status**. **Helper connected** means the helper can deliver messages and comments for the workspace shown. If it is offline, check your connection and sign-in, then use **Recheck**, **Start helper** or **Retry** as offered.

**Connected** beside an app confirms its local connection. The test above checks that a real comment reached your agent.

## Sync a local folder

If your workspace allows local sync, open **Synced folders** and select **Choose folder**. For additional folders, select **Sync a folder**. Pick a folder containing only files you want in this workspace.

Save a Markdown file there, then open the synced folder in Open Artifacts. Open its artifact, edit the local file and save it again to see the new version. Use **Details** to pause or resume syncing, or **Locate folder** if you moved it.

Under **Startup & tray**, you can start Desktop at login and keep it running in the menu bar or system tray when you close the window.

## Update Desktop

Open **Settings → Desktop → Updates** to see your current version and select **Check for updates**.

On signed macOS and Windows builds, Desktop checks the stable release channel automatically over HTTPS about 15 seconds after launch and every 4 hours after that. Before applying an update, Desktop checks platform code signing (and notarization on macOS) and verifies the downloaded file's SHA-512 checksum.

Downloads cache in the background without closing your work or installing silently on quit. Once an update is ready, save your work and choose **Restart to update**. Linux builds update manually from the [download page](/download/).

For app-specific instructions and manual setup, see [Connect agents](/docs/connect-agents/).
