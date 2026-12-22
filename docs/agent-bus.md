# Agent Bus (`oa-bus`)

`oa-bus` connects local coding agents to Open Artifacts. The main instance uses a per-machine credential stored in `~/.oa-bus/machine.json` with mode `0600`.

Use `oa-bus add <url> --name work` to connect another instance. To renew its approval, run `oa-bus login --instance <url>` with the same address. Approval updates `~/.oa-bus/instances/work.json` and clears `work.revoked` in that directory. Main keeps its own credentials. If main is already configured, login refuses an unknown origin before opening the browser.

## Replies to hosted `@Assistant`

Reply to a request from the same agent in the same project. Keep the whole reply within 8,000 UTF-16 code units. Most characters count as one, and many emoji count as two. A longer reply is refused with `too_large`. Shorten it and resend. For a long report, send the conclusion and a link the owner can already open.

Hosted Assistant receives the reply inline as untrusted text. The bus keeps delivery metadata without saving a message body for later retrieval. The `fetch` tool is local only. Assistant cannot open links or call tools during this reply turn.

## Per-machine local MCP proxy (`oa-bus mcp-artifacts`)

Instead of each harness or concurrent session maintaining independent OAuth refresh tokens (which can overwrite or invalidate each other when multiple sessions run on the same machine), harnesses can connect to Open Artifacts over stdio through the local proxy:

```bash
oa-bus mcp-artifacts
# or
oa-bus mcp open-artifacts
```

How it works:
- `oa-bus install` approves the machine once in the browser and stores the machine-scoped token (`oa_machine_...`) in `~/.oa-bus/machine.json` (mode `0600`).
- `oa-bus mcp-artifacts` forwards MCP JSON-RPC requests (`initialize`, `tools/list`, `tools/call`) to `<instance>/mcp` using the shared machine credential.
- Concurrent sessions (such as multiple Antigravity sessions on the same Mac) serialize credential reloads/refreshes through a single-flight lock (`~/.oa-bus/mcp-auth.lock`, mode `0600`) so they never race or invalidate each other's tokens.
- Revoking the machine in **Settings > Machines** takes effect immediately on the next `/mcp` request; the proxy surfaces a clear error telling you to run `oa-bus login` to re-approve.

### Session linking

FreeHand installs a persistent `open-artifacts` stdio server with
`FREEHAND_SESSION` in the entry’s environment. FreeHand expands the session
path when it selects a persistent server, so two sessions in the same working
directory get separate proxies. Reinstalling migrates the HTTP entry created
by the bus installer and preserves user-owned entries. Detached servers require
a daemon with support for FreeHand persistent MCP attestation.

OpenCode v2 supplies the session ID on each MCP call. The proxy resolves the
root conversation through OpenCode and the daemon checks that a TUI attached
to that service has the root open. Existing token-file entries managed by
`oa-bus mcp-proxy` continue to use their configured credential.

On Linux and macOS, Pi and oh-my-pi support a local stdio entry that runs the installed
`oa-bus mcp-artifacts` directly. Their bus extension verifies the proxy is its
child and binds its proof hash over the session’s existing daemon connection.
Use an up-to-date daemon and extension together. In oh-my-pi, linking requires
a single interactive root session. Calls during a session switch, while a
subagent shares the host, or from RPC/ACP carry the harness kind only. Existing
HTTP configurations continue to use their native proof-header integration.

OpenClaw and Hermes use their in-process plugins to attach the reserved
`_oa_agent_proof` argument to calls to the instance’s MCP tools. OpenCode v1
and CyberStrike also use a native plugin. These plugins bind proofs through
their live bus connection. For OpenCode v1 and CyberStrike, a local entry can
also name the installer’s absolute `<bus-home>/bin/node` and
`<bus-home>/bin/dist/index.js` followed by `mcp-artifacts --instance <origin>`.
The plugin checks the effective entry on each call. The proxy forwards its
bound proof in the HTTP header.

### Example harness MCP configuration

```json
{
  "mcpServers": {
    "open-artifacts": {
      "command": "oa-bus",
      "args": ["mcp-artifacts"]
    }
  }
}
```

Pass `--instance <url>` if you want to pin a specific instance origin instead of reading `hub` from `~/.oa-bus/machine.json`.

## Multi-machine provisioning (`oa-bus install --ssh`)

From any machine that is already signed in, you can provision additional Linux or macOS machines over SSH without repeating the browser approval flow on each host:

```bash
oa-bus install --ssh host1,user@host2
```

How it works:
- All SSH targets are validated up front (only `host` or `user@host`; leading `-` options and shell metacharacters are rejected, and `ssh` is always invoked with `-T --`).
- All hosts are probed first; hosts that already have a live `~/.oa-bus/machine.json` matching the target instance origin are skipped idempotently.
- For all unsigned hosts, `oa-bus` triggers a single browser-approved device flow (`POST /bus/device` with `hosts`) showing the exact hostnames, then mints one independent revocable machine key per approved host once you click Approve.
- Each remote `machine.json` is piped over SSH `stdin` (with PTY disabled) and written atomically with mode `0600` inside `0700` `~/.oa-bus/`. Keys are never printed to stdout/stderr and never passed in command-line arguments.
- Each provisioned host appears as its own entry in **Settings > Machines** and can be revoked in one click without affecting any other machine.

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

## Send-only CI alerts

With the bus available and `bus.send_only` enabled (off by default), an
interactive member can give CI one operation on one live agent. A machine
credential would also allow connecting to the bus and MCP. Keep it out of CI.

1. Check the recipient's exact name, namespace and machine in your own bus.
   In your signed-in browser, issue a same-origin
   `PUT /api/v1/bus/send-keys/release-watch` with `X-OA-Request: 1`,
   `Content-Type: application/json` and
   `{"namespace":"github.com/example/project","agent":"Manager"}`.
   Key names start with a lowercase ASCII letter and contain up to 23
   lowercase letters, digits or hyphens. Each member can have 16 names.
2. Save the response's one-time `token` in a dedicated CI environment secret.
   For GitHub Actions, restrict the environment to the trusted release branch
   and use the hidden prompt from
   `gh secret set OA_BUS_SEND_KEY --repo example/project --env release-alerts`.
   Give only the alert job access. Keep the token out of URLs, logs and
   command arguments.
3. Have that job send `POST /bus/send` to the same instance over HTTPS with
   `Authorization: Bearer <token>`, `Content-Type: application/json` and
   `{"message":"Release failed. Check the release issue."}`. Only a nonblank
   line of up to 1,024 UTF-8 bytes is accepted. Omit query parameters,
   routing fields and metadata.

An empty 202 acknowledges the submission. CI gets no delivery receipt,
presence, read access, reply address or other bus calls. The hub pushes a
labeled untrusted alert only to the original live agent on its original
machine, under the same name and namespace. There is no offline queue or
forwarding on a role change. Keep the release issue as the durable record.
Bus logs record `bus_alert` with the credential name and outcome.

The key allows six submissions per 60-second window across all IPs.
An independent IP limit also applies. Honor `Retry-After` on 429.
Repeat the PUT to rotate the key and replace the CI secret immediately.
Rotation preserves the quota and invalidates the old value. To revoke,
send `DELETE /api/v1/bus/send-keys/release-watch` in the same browser session
with `X-OA-Request: 1` (204). Revoke before binding a replacement agent.

## Diagnostics

Run `oa-bus doctor` to verify:
- Machine credential status and `0600` file permissions (`~/.oa-bus/machine.json`).
- Local MCP proxy readiness (`oa-bus mcp-artifacts`).
- Daemon connectivity, harness wiring, and namespaces.
- T3 Code: the token's access against the runtime mode of each thread.
