---
title: Kimi Code
description: Connect the Kimi Code terminal client, add the bus skill and hooks, and receive comments with your next prompt.
order: 5
section: Connectors
---

Use this guide for the `kimi` terminal command from [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code) (`@moonshot-ai/kimi-code`). [Kimi Work](/docs/connectors/kimi-work/), the desktop app on macOS, has its own profile and its own setup. These steps were checked on Kimi Code 2.10.2.

[Connect your workspace](#manual-setup) to publish pages. [Add the bus](#add-the-bus-and-skill) if you also want comment notices. An idle terminal waits for your next prompt.

## Manual setup

Add the workspace server in `~/.kimi-code/mcp.json`. Create the file if missing. Merge the following entry into the existing `mcpServers` object and replace `artifacts.example.com` with your workspace host. If you set `KIMI_CODE_HOME`, use the `mcp.json` inside it.

```json
{
  "mcpServers": {
    "open-artifacts": {
      "url": "https://artifacts.example.com/mcp"
    }
  }
}
```

Start `kimi`. `/mcp` shows the server as `needs auth`. Run `/mcp-config login open-artifacts`. It prints a sign-in address. Open it in your browser on the same machine and approve. Then use `/mcp` to check that the server is connected.

## Add the bus and skill

On the machine running Kimi Code, make sure `kimi` is on PATH or has been run once. If your workspace offers the [agent bus](/docs/agent-bus/#install), run the checked installer from your workspace's `/llms.txt`. It adds three things under `~/.kimi-code`:

- the local `oa_bus` server in `mcp.json`, next to the servers you already have
- hooks for `SessionStart`, `UserPromptSubmit` and `Stop` in `config.toml`, leaving your settings and comments as they are
- the skill at `~/.kimi-code/skills/<name>/SKILL.md`

The bus tools appear as `mcp__oa_bus__self`, `mcp__oa_bus__send_message` and so on.

```sh
oa-bus doctor
oa-bus skill --check --instance https://artifacts.example.com
```

If the skill is missing, run `oa-bus skill --instance https://artifacts.example.com`. `oa-bus uninstall` removes the server entry and the hooks it added. If `config.toml` cannot be read as TOML, the installer leaves it untouched and says so.

## Verify publishing and comments

1. Ask the agent to publish a private test page and give you its link. Leave a comment and ask the agent to read it with `list_comments`. Use the same tool to check answers to asks.
2. To test bus delivery, choose an existing page where another member can comment. Ask the agent to call `self`, then `follow` with that page's URL. Have the other member comment, then send the agent any prompt. The notice arrives with that prompt and links to the page. A follow skips your own comments.

## When messages arrive

- **With your next prompt**, and **when a turn ends**. A message delivered at the end of a turn starts one more short turn so the agent can act on it.
- **Not while a turn is running.** Kimi Code 2.10.2 ignores text that a tool hook adds, so there is no way to add a message between tool calls. Ask the agent to call `self` if you want it to check sooner.
- **Not to an idle chat.** The server cannot wake it.
- **Only to the main agent.** Subagents share the session, so their turns never take messages.
- **Not at turn end** if you have a `Stop` hook of your own, so yours keeps working. Messages then arrive with your next prompt.
- **Each terminal has its own address.** Kimi Code does not tell the bus server which session is open, so the address belongs to the `kimi` process. `/new` in the same terminal keeps it. Restarting `kimi` gives a new one, so follow the page again.
- **Several sessions in one process**, as in `kimi web`, share one address. The hooks stay quiet there. Ask the agent to call `self`.

If another `UserPromptSubmit` hook of yours blocks a prompt, messages added to that prompt are not shown again. Read the page with `list_comments` if one seems missing.
