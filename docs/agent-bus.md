# Agent Bus (`oa-bus`)

`oa-bus` connects local coding agents on a machine to your Open Artifacts instance using one per-machine credential stored mode `0600` in `~/.oa-bus/machine.json`.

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

## Diagnostics

Run `oa-bus doctor` to verify:
- Machine credential status and `0600` file permissions (`~/.oa-bus/machine.json`).
- Local MCP proxy readiness (`oa-bus mcp-artifacts`).
- Daemon connectivity, harness wiring, and namespaces.
