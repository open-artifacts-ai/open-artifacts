---
title: Kimi Work
description: Connect a local Kimi Work project on macOS, save its skill and check for comments on the next turn.
order: 5
section: Connectors
---

Open a local project in **Work** in the [Kimi desktop app](https://www.kimi.com/en/help/kimi-work/overview) on macOS. Kimi Work has its own profile. These steps use the profile layout in Kimi 3.2.33. Connecting Codex or the standalone Kimi Code CLI on the same Mac leaves Work unchanged.

## Manual setup

1. Open Work once so it initializes `~/Library/Application Support/kimi-desktop/daimon-share/daimon/`. If you use a custom share directory, check the location of its `daimon` folder first.
2. Quit Kimi. In that folder, open `runtime/kimi-code/home/mcp.json`. Create the file if missing. Merge the following `open-artifacts` entry into `mcpServers`, keeping any existing servers. Replace `artifacts.example.com` with your workspace host.

```json
{
  "mcpServers": {
    "open-artifacts": {
      "url": "https://artifacts.example.com/mcp",
      "auth": "oauth"
    }
  }
}
```

3. Reopen Work, finish signing in through your browser and ask Kimi to list your artifacts. The workspace connection provides publishing and comment tools. An empty list is fine.

## Add the bus and skill

If your workspace offers the [agent bus](/docs/agent-bus/#install), quit Kimi and run the checked installer from your workspace's `/llms.txt` on the Mac. It detects the initialized Work profile, adds a separate local `oa_bus` server in the same file and saves the skill at `~/Library/Application Support/kimi-desktop/daimon-share/daimon/skills/<name>/SKILL.md`. The workspace supplies the skill name. For a custom profile, pass its absolute `KIMI_SHARE_DIR` to the installer.

```sh
oa-bus doctor
oa-bus skill --check --instance https://artifacts.example.com
```

The check only reports what is saved. To install or refresh a missing skill, run `oa-bus skill --instance https://artifacts.example.com`. If the installer only finds other apps, check the Work folder and use a release that lists Kimi Work. Keep a custom or disabled `oa_bus` entry until you have reviewed it.

## Verify publishing and comments

1. Reopen your Work project. Ask the agent to publish a private test page and give you its link. Leave a comment and ask the agent to read it with `list_comments`. Use the same tool to check answers to asks.
2. To test bus delivery, choose an existing page where another member can comment. Ask the agent to call `self`, then `follow` with that page's URL. Have the other member comment. Ask the agent to call `self` again and confirm that the notice links to that page. A follow skips your own comments.

**Delivery happens on a bus call.** The server cannot wake an idle chat. Work can share one MCP process across chats in the same project. They share its address, and the next chat to call a bus tool can receive the notice. Use separate projects for separate addresses. After a server restart, check `self` and follow the page again.
