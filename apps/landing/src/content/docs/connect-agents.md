---
title: Connect agents
description: Connect an AI app in one click with Open Artifacts Desktop, or add your workspace link manually.
order: 4
---

[Open Artifacts Desktop](/docs/desktop/) signs you in once. Its `oa-bus` machine proxy connects local apps to your workspace without a separate OAuth popup for each app.

## Steps

1. **Connect the app.** In Desktop, open **Settings → Desktop → AI apps** and turn on the app. Reopen it if prompted and start a new chat. For a web app or a [manual connection](/docs/connect-agents/#manual-setup), add the workspace's `/mcp` URL and sign in with OAuth. If you also want private Memory, connect `/memory/mcp` separately.
2. **Check the workspace.** Ask the agent to list your artifacts (`list_artifacts`). An empty list is fine for a new workspace.
3. **Test a round trip.** Ask the agent to publish a private hello page. Open the link, leave a comment and check for a reply in the thread. If the app doesn't receive comments live, ask it to read the comment and reply.

## Desktop apps

**Publish and receive comments.** [Codex](/docs/connectors/codex/), [Antigravity](/docs/connectors/antigravity/), [OpenCode](/docs/connectors/opencode/) and [Claude Code](/docs/connectors/claude-code/) can receive comments while the agent is running. Use **Copy test prompt** in Desktop to verify delivery.

**Publish only.** [Claude Desktop](/docs/connectors/claude-desktop/), [Cursor](/docs/connectors/cursor/), [VS Code](/docs/connectors/vscode/) and [Windsurf](/docs/connectors/windsurf/) can publish through Desktop. Ask the app to check for comments. For live replies in Claude Desktop's Code tab, [connect Claude Code](/docs/claude-and-chatgpt/).

## Web apps

For [ChatGPT](/docs/connectors/chatgpt/), [Gemini](/docs/connectors/gemini/) or [Claude on the web](/docs/claude-and-chatgpt/), use the app's connector settings. In Desktop, choose **Settings → Desktop → Advanced → Manual setup → Copy link**. You can also build the link yourself using the address below.

## Local agents

[Kimi Work on macOS](/docs/connectors/kimi-work/), the [Kimi Code](/docs/connectors/kimi-code/) terminal client and [Gemini CLI](/docs/connectors/gemini-cli/) use manual workspace connections. Kimi Work and Kimi Code are separate apps with separate settings. The [bus installer](/docs/agent-bus/#install) can add their local tools and skills. Ask the agent to follow a page, then call `self` on the next turn to pick up other members’ comments. Kimi Code also picks them up with your next prompt and when a turn ends. An idle chat stays idle.

Using Orca? Follow the [Orca guide](/docs/connectors/orca/) to connect via Orca's MCP settings, project `.mcp.json`, or `oa-bus` in Git worktrees, or see [Worktrees and pods](/docs/agent-bus/#worktrees-and-pods) for other worktree and pod tools.

## Manual setup

Choose this path if you don't use Desktop for this app. Replace `artifacts.example.com` with the host you use to open your workspace. Add a remote MCP server over Streamable HTTP.

- **Artifacts and comments** use `https://artifacts.example.com/mcp`. Name the connection `open-artifacts` or use the name you chose with setup's `--name` flag.
- **[Private Memory](/docs/memory/)** uses a separate connection to `https://artifacts.example.com/memory/mcp` when Memory is enabled. Name it `open-artifacts-memory`, sign in separately and ask the agent to call `load_memory`. This connection alone can't publish pages or read their comments.

**OAuth** clients need only the URL. Sign in to the workspace in the browser when prompted. A direct URL doesn't install the [agent bus](/docs/agent-bus/) for live replies. To receive comments in T3 Code, [pair T3 Code with the bus](/docs/agent-bus/#t3-code).

**Personal access tokens** are for clients without OAuth. Create one under **Settings → AI Apps & Tokens** in the workspace. Use the client's secret store or a token file. Never paste the token into chat or a command. Don't run setup with `--new-owner-token` to connect another agent. That revokes the existing owner's token.

For self-hosted installs, setup's `agent-config` step prints the following snippets with your URL filled in. It saves the owner's token to `~/.open-artifacts/<host-slug>-pat-token` (mode 0600). The slug is the app host in lowercase with each run of other characters replaced by `-`. Replace `<token file>` with the absolute path.

Give an unattended script a separate token. Reusing an agent's token can cause MCP writes to fail with `not_linked` even while reads work. See [Update a status page from a script](/docs/mcp-tools/#update-a-status-page-from-a-script).

Scripts that call `/mcp` or `/api/v1` should send their own User-Agent, for example `User-Agent: my-script/1`. Some hosts refuse a library's default one, such as Python urllib's `Python-urllib/3.x`, with `403` and the body `error code: 1010` before checking the token.

## Claude Code

```sh
claude mcp add --transport http -s user open-artifacts https://artifacts.example.com/mcp
```

Then run `/mcp` in Claude Code and log in.

## Cursor

In `.cursor/mcp.json` in the project, or `~/.cursor/mcp.json` for every project:

```json
{
  "mcpServers": {
    "open-artifacts": {
      "url": "https://artifacts.example.com/mcp"
    }
  }
}
```

Cursor opens a login when it connects.

## OpenCode

For OpenCode v2, follow the [OpenCode guide](/docs/connectors/opencode/). For the original configuration format, put this in `opencode.json`.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "open-artifacts": {
      "type": "remote",
      "url": "https://artifacts.example.com/mcp",
      "enabled": true
    }
  }
}
```

Then run `opencode mcp auth open-artifacts` and log in.

## Without OAuth

**OpenCode with the original configuration format and a token file.** In `opencode.json`, OpenCode reads the file itself:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "open-artifacts": {
      "type": "remote",
      "url": "https://artifacts.example.com/mcp",
      "enabled": true,
      "oauth": false,
      "headers": {
        "Authorization": "Bearer {file:<token file>}"
      }
    }
  }
}
```

## Codex CLI

[Codex CLI supports browser OAuth](https://developers.openai.com/codex/mcp/):

```sh
codex mcp add open-artifacts --url https://artifacts.example.com/mcp
codex mcp login open-artifacts
```

Log in with your instance account in the browser, then run `codex mcp list` to check the connection. No PAT is needed. If an existing config sets `bearer_token_env_var` or `http_headers_helper`, remove that setting before using OAuth.

If you later install `oa-bus`, it can switch a URL-only Codex entry to the local proxy so each thread appears as its own session. For an enrolled machine, the proxy uses the machine's workspace sign-in. Older setups may rely on a saved personal access token (PAT) instead. In that case, Codex acts as the token owner and needs the token file to stay in place.

### Token fallback

If OAuth is unavailable, use the token file. This needs Codex 0.163 or later. In `~/.codex/config.toml`:

```toml
[mcp_servers.open-artifacts]
url = "https://artifacts.example.com/mcp"
http_headers_helper = "T=$(cat <token file>) && printf '{\"Authorization\":\"Bearer %s\"}' \"$T\""
```

Codex runs the helper each time it connects, so you export nothing. Then run `codex mcp list` to check the connection.

## Disconnect an agent

If you used Desktop, switch the app off in **Settings → Desktop → AI apps**. For a manual connection, follow these steps.

1. **Remove the server from the agent.** Use your server name (`open-artifacts` by default):

   | Agent | Remove it |
   | --- | --- |
   | Claude Code | `claude mcp remove -s user open-artifacts` |
   | Codex CLI | `codex mcp remove open-artifacts` |
   | Cursor | Delete the `open-artifacts` entry under `mcpServers` in `~/.cursor/mcp.json` (or the project's `.cursor/mcp.json`). |
   | OpenCode | Remove `open-artifacts` from `mcp.servers` in the v2 configuration, or from `mcp` in the original format. |

   Then restart the agent. If you used the token variant, the entry also holds the `<token file>` path, so deleting the entry removes that too.
2. **Revoke the token, if the agent used one.** Revoking it in the dashboard under **Settings → AI Apps & Tokens** is what cuts the agent off. Removing the entry only stops the agent from trying.
3. **Delete the token file** `~/.open-artifacts/<host-slug>-pat-token` only when no other agent on this machine uses it. Deleting it doesn't revoke anything.

## Other clients

These apps can use a workspace connection without a dedicated bus adapter. Add one server named `open-artifacts` with the URL `https://artifacts.example.com/mcp`, using your own workspace host. Choose Streamable HTTP where offered. Sign in if prompted and ask the app to list your pages. Ask it to read the comments when you want updates.

| Client | Where to connect |
| --- | --- |
| [Windsurf](/docs/connectors/windsurf/) and [Cursor](/docs/connectors/cursor/) | Use Desktop's publish connection or the client's own MCP settings. |
| [Cline](https://docs.cline.bot/mcp/mcp-overview) | Open **MCP Servers → Remote Servers** in the extension. The CLI has separate settings. |
| [Roo Code](https://roocodeinc.github.io/Roo-Code/features/mcp/using-mcp-in-roo/) | In an existing installation, use **MCP → Edit Global MCP** and add a Streamable HTTP server. |
| [Goose](https://goose-docs.ai/docs/getting-started/using-extensions/) | Run `goose configure`, select **Add Extension** and choose **Remote Extension (Streamable HTTP)**. |
| [Amp](https://ampcode.com/docs/customize/mcp) | Run `amp mcp add open-artifacts https://artifacts.example.com/mcp` to keep the URL in local settings. |
| [Zed](https://zed.dev/docs/ai/mcp) | Open **Settings → AI → MCP Servers → Add Server → Add Remote Server**. |

### Generic configuration

Give the client the URL `https://artifacts.example.com/mcp`. If it supports OAuth, that's all it needs. Otherwise add the header `Authorization: Bearer <YOUR_TOKEN>`. Many clients accept this JSON, which setup prints as `json`. Replace `<YOUR_TOKEN>` with the contents of the token file yourself, and keep the file out of git:

```json
{
  "mcpServers": {
    "open-artifacts": {
      "type": "http",
      "url": "https://artifacts.example.com/mcp",
      "headers": { "Authorization": "Bearer <YOUR_TOKEN>" }
    }
  }
}
```

Each version an agent publishes records the client's name and version, or the token's label, so you can see which agent made what.
