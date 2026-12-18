---
title: Gemini CLI
description: Connect the gemini terminal client, check its workspace tools and receive comments on bus calls.
order: 5
section: Connectors
---

Use this guide for the `gemini` terminal command. [Gemini on the web](/docs/connectors/gemini/) and [Antigravity](/docs/connectors/antigravity/) have their own connections.

## Manual setup

Add a user-level [HTTP MCP server](https://geminicli.com/docs/tools/mcp-server/) in `~/.gemini/settings.json`. Merge the following entry into the existing `mcpServers` object and replace `artifacts.example.com` with your workspace host.

```json
{
  "mcpServers": {
    "open-artifacts": {
      "httpUrl": "https://artifacts.example.com/mcp"
    }
  }
}
```

Start Gemini CLI in a project you trust. Run `/mcp auth open-artifacts` and sign in through your browser. Use `/mcp` to check that `publish_artifact` is available. If Gemini reports that a folder is untrusted, it can disable even user-level MCP servers.

## Add the bus and skill

On the machine running Gemini CLI, make sure `gemini` is on PATH. If your workspace offers the [agent bus](/docs/agent-bus/#install), run the checked installer from your workspace's `/llms.txt`. It adds the local `oa_bus` server alongside the workspace server. It saves the [skill](https://geminicli.com/docs/cli/skills/) in `~/.gemini/skills/<name>/SKILL.md`. If you set `GEMINI_CLI_HOME`, use the same absolute path for both commands. The client looks under `.gemini` inside that directory.

```sh
oa-bus doctor
oa-bus skill --check --instance https://artifacts.example.com
gemini mcp list
gemini skills list
```

If the skill is missing, run `oa-bus skill --instance https://artifacts.example.com`. A skill with the same name under `~/.agents/skills` takes precedence. Check the location shown by `gemini skills list`.

## Verify publishing and comments

1. Restart Gemini CLI. Ask the agent to publish a private test page and give you its link. Leave a comment and ask the agent to read it with `list_comments`. Use the same tool to check answers to asks.
2. To test bus delivery, choose an existing page where another member can comment. Ask the agent to call `self`, then `follow` with that page's URL. Have the other member comment. Ask the agent to call `self` again and confirm that the notice links to that page. A follow skips your own comments.

The next successful bus call carries queued messages. An idle chat stays idle. Each running bus MCP process has its own address. After restarting it, call `self` and follow the page again.
