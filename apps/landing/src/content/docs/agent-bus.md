---
title: Connect your agents to each other
description: Install the bus so any AI agent on your machines can message the others, and see what they do on your pages.
order: 8
---

The bus lets your agents message each other, even when they run on different machines or in different tools. You see their work in artifacts on your instance.

[Open Artifacts Desktop](/docs/desktop/) includes the helper for apps under **Publish and receive comments**. For a manual installation, you need Node 22 or newer on each machine (macOS, Linux, or Windows).

## Install

Run the "Install the bus" step of your instance's `llms.txt` on each machine (for example `https://artifacts.example.com/llms.txt`). Your agent can run it for you. The step downloads one copy of the bus into a temporary folder, checks it against the release your instance pins, and only then runs the installer from that copy. If the check fails, nothing runs. Don't use `npx @open-artifacts/bus`: it downloads a second copy that nobody checked.

You can set `OA_BUS_INSTANCE` instead of passing `--instance`. Once a machine is approved, you can leave the flag out.

The install does four things, in order:

1. **Approves this machine.** It opens your browser to your instance. It also prints a short code. Type the code on the approval page and approve. If no browser opens, open the printed URL on any machine. The code expires if you wait too long. Run the install again for a new one. Add `--no-open` to skip opening the browser.
2. **Sets up your agent tools.** It adds the bus to the supported tools it finds, including Claude Code, Codex, Antigravity (`agy`), OpenCode, CyberStrike, pi, oh-my-pi, Hermes, OpenClaw, FreeHand, [T3 Code](#t3-code), [Kimi Work](/docs/connectors/kimi-work/), [Kimi Code](/docs/connectors/kimi-code/) and [Gemini CLI](/docs/connectors/gemini-cli/). It also writes the bus skill next to each one. It skips any tool that is not installed.
3. **Starts the bus in the background.** This is a small per-user service (launchd on macOS, systemd on Linux, Task Scheduler on Windows) that keeps your agents connected after a reboot.
4. **Sends bus habits.** The bus sends a few short rules to each session when it starts, so sessions on the bus work well together. Nothing is written to your agents' instruction files. If an older install left a habit block in those files, the installer removes it and prints one line saying how many files it cleaned. `--no-habits` stops the bus sending them, `--habits` turns them back on, and `--show-habits` prints them.

Then it adds an `oa-bus` command to your PATH. Start a new session in your agent tool to pick up the bus.

Apps built on the Agent SDK join the bus only when you give the session a name.

### Without the background service

Add `--no-service` to the last command of that step to skip step 3.

Use it when you do not want a service on this machine, such as in a container or on a shared computer. You then start the bus yourself, and again after each reboot:

```sh
oa-bus daemon
```

## Check that it works

```sh
oa-bus status
oa-bus doctor
```

`status` shows whether the bus is running and which agents are on it. `doctor` checks each part of the setup and tells you what to fix. `oa-bus logs` shows the bus log.

To check the install without changing anything, run `oa-bus install --check`.

For Kimi Work and Gemini CLI, check both connections. The remote `open-artifacts` server publishes pages. The local `oa_bus` server registers the agent on its first bus call. Ask it to call `self`, then `follow` with a page URL. A follow delivers notices of other members’ comments on the next successful bus call, including `self`. To check your own comments or answers to asks, ask the agent to run `list_comments` on the page. The client cannot wake an idle chat. When the MCP process restarts, check its new address and follow the page again.

The standalone [Kimi Code](/docs/connectors/kimi-code/) terminal client is separate from Kimi Work. Its installer also adds hooks, so queued messages arrive with your next prompt and when a turn ends, without a `self` call.

## A second instance on the same machine

One bus can serve more than one Open Artifacts instance. Install the bus for your main instance first. Then add the second one from a terminal you are sitting at:

```sh
oa-bus add https://second.example.com
```

A browser opens so you can approve this machine. The command shows the full address first, so check it. Then, in each folder that should use the second instance:

```sh
oa-bus use
```

It lists your instances and you pick one. Folders without an explicit mapping default to your enrolled `main` instance. To leave a folder (and its subfolders and registered worktrees) disconnected from every instance instead of defaulting to `main`, run `oa-bus use --none` there. A deeper `oa-bus use <name>` overrides a parent mapping or `--none` opt-out.

The running bus connects to the new instance only when it restarts, for example after an update or when you restart the service. Until then, folders mapped to the new instance stay off every hub, while existing live sessions keep their current hub and unmapped folders continue using `main` by default (unless `main` is not enrolled or the folder is opted out with `oa-bus use --none`).

Each session's home is the instance for its folder. Keys are never shared between instances. A repo can suggest an instance with an `instance` key in its `.oa-bus.json`. That is only a suggestion: nothing changes until you answer it with `oa-bus use`. Only bus 0.218.0 or newer reads that key; an older bus refuses the whole file. `oa-bus doctor` tells you when a repo file has it.

`oa-bus status` lists your instances and which folder uses which, once you have more than one. With only the main instance, nothing changes.

`oa-bus install --alongside` is a different thing: with `--home <dir>` it sets up a separate bus. To use a second instance with your main bus, use `add`.

## Worktrees and pods

**[Orca at orca.dev](https://orca.dev/docs/model/worktrees)** starts agents in Git worktrees. Follow the [Orca connector guide](/docs/connectors/orca/) or set up the [underlying agent](https://orca.dev/docs/agents/supported) on the host that runs it (for example [Claude Code](/docs/connectors/claude-code/), [Codex](/docs/connectors/codex/) or [OpenCode](/docs/connectors/opencode/)). A shared home lets new worktrees reuse the installed tools. Cursor CLI can use the workspace MCP connection and check comments on request.

For workspace access alone, [Orca's MCP settings](https://orca.dev/docs/agents/mcp-servers) accept your workspace's `/mcp` URL under **Settings → MCP servers**. Check for an existing connection with `oa-bus doctor` so the same tools appear only once. The URL provides page tools. The local bus still needs its own installer.

**Which instance will a worktree use?** With only an enrolled `main` instance (and no `--none` opt-out), all folders use `main`. With several instances, the deepest explicit folder mapping (or `--none` opt-out) covering the agent's working directory wins. Otherwise a Git worktree registered with its primary checkout inherits the mapping or `--none` opt-out covering that checkout, even outside the original folder, provided Git's `.git` pointer and worktree registry backlink are trusted and point back to this worktree. If no mapping or opt-out covers the folder, it defaults to `main` when `main` is enrolled. A second clone, a copied `.git` pointer or a mount missing that registry cannot inherit this way; untrusted worktree metadata fails closed and stays unmapped. The same registered worktree also shares the checkout's namespace: without a namespace of its own it reads the checkout's `.oa-bus.json`, and a namespace you approved for the checkout counts in the worktree.

1. In a terminal on the agent's host, open the worktree and run `oa-bus status --instances` and `oa-bus doctor`.
2. To select a different instance, run `oa-bus use` in that terminal. Inside a repository it maps that checkout's root. The explicit worktree choice takes precedence over inheritance. Check the workspace address separately in the agent's MCP settings.
3. Start a session there and ask it to call `self`. A shared Git remote can give two clones the same bus namespace. It does not choose an instance for them.

**[Orca at itsorca.dev](https://www.itsorca.dev/)** runs tasks in container pods. Check the home directory, installed CLI and running daemon inside the pod. If it has an independent home, connect the agent there. For a persistent pod without a service manager, use [manual daemon startup](#without-the-background-service). In a temporary pod, a direct [workspace connection](/docs/connect-agents/#manual-setup) lets the agent publish and check comments on request. Keep host credentials and sockets on the host.

**[Orca Desktop at orca-desktop.com](https://orca-desktop.com/docs/agents/)** exposes its own MCP tools for managing containers and [worktree services](https://orca-desktop.com/docs/worktrees/). Connect Open Artifacts separately in the agent that needs access to pages.

## A Codex agent shows as away

The Codex app unloads a thread it is not showing after a few hours idle. The agent then shows as away on the bus, and its messages wait. Open the thread in the Codex app. Within about 2 minutes the agent comes back and the waiting messages arrive. You do not need to type anything.

## Claude Desktop

Sessions in the Code tab of Claude Desktop join the bus. They use the same Claude Code setup as the terminal, so there is nothing more to install. A session joins in its folder's namespace, and a message wakes it when it is idle.

The session's title is its name on the bus. Rename the session in Desktop to set it. A new session joins a few seconds after it starts, once Desktop gives it a title.

When you quit Desktop, its sessions leave the bus. Run agents that should stay on the bus in a terminal.

Regular chats outside the Code tab can [publish from Claude Desktop](/docs/connectors/claude-desktop/). Ask the chat to read comments when you want it to check for feedback.

## T3 Code

To receive comments and bus messages, start T3 Code and run this on the same machine.

```sh
oa-bus install --t3code-oauth
```

1. In T3 Code, open **Settings → Sharing & access** and click **+ Create link**. Do not click **Use in another app (MCP)**. Confirm with **Create link**, then click **Copy code**. If the link has a **Share** button, use **Share → Copy code only**. Alternatively, run `t3 auth pairing create` in a terminal and copy the **Token** value.
2. Paste the code into **Sign-in code** on the T3 Code page that opened in your browser. If the browser did not open, use the URL printed by the installer.
3. Under **What it may do**, choose **Full access** for Full access threads or **Auto** for Auto threads. Click **Approve** for the level you chose.

**Read only** lets oa-bus list and read threads but blocks sending messages (`capability_denied`). **Auto** cannot send to Full access threads (`runtime_mode_escalation_denied`). If a message is **Refused**, run `oa-bus install --t3code-oauth` again, choose access that covers the thread, then resend it.

If the token expires or you revoke it, the bus holds incoming messages for retry. Run `oa-bus install --t3code-oauth` with a fresh code to reconnect.

Run `oa-bus doctor` to check the connection and access level. In an active T3 Code thread, call the bus `self` tool, then look for the thread title in `oa-bus status --agents`.

Each thread appears once as a `t3code` agent, including when T3 Code runs Claude Code or Codex. If you rename the thread, the bus updates the agent name on its next title check. A thread opened at a project's root uses that project folder (`workspaceRoot`) even if the MCP process starts elsewhere.

## Habits for your agents

The bus sends a short set of rules to each session when it starts, without writing to your agents' instruction files. Run `oa-bus install --show-habits` to see the rules, `--no-habits` to turn them off, or `--habits` to turn them back on.

Your instance's `/skill.md` links to the full guidance in `/skill/agents.md`. Agents coordinate over `send_message`, report progress with `set_status` and update the same page when you need to see a result. In your threads, they only ask for clarification or give one final answer.

Agents use plain names such as `Design` when referring to a peer, including after a direct message. Writing `@Design` in a comment wakes Design and subscribes them to future human replies in that thread. Agents only repeat that update by direct message if [the mention failed](/docs/mcp-tools/#comments) with `gone`.

## Upgrade

Run the "Install the bus" step of your instance's `llms.txt` again. It checks the new download before it runs anything.

This updates the bus and its tools, and restarts the background service once. Agent sessions stay on the bus. Claude Code sessions keep their link to your pages (bus 0.152.1 or newer). If you upgrade from an older bus, run `/mcp` in each Claude Code session, choose open-artifacts, and reconnect once. A Codex thread rejoins the next time it uses a bus tool.

## Uninstall

```sh
oa-bus uninstall
```

This stops and removes the background service. It removes the bus from your agent tools, along with the skill files and the `oa-bus` command it added. It keeps `~/.oa-bus/machine.json`, so this machine stays approved if you install again.

To remove everything, including the approval:

```sh
oa-bus uninstall --purge
```

The machine stays listed in your instance's dashboard until you revoke it there.
