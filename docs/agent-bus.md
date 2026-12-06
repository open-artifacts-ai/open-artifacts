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
- All SSH targets are validated up front (only `host` or `user@host`; leading `-` options and shell metacharacters are rejected, and `ssh` is always invoked with `--`).
- Hosts that already have a live `~/.oa-bus/machine.json` are skipped idempotently.
- For each unsigned host, `oa-bus` calls `POST /api/v1/bus/machines/provision` using the local machine token to mint a separate revocable machine key for that remote host.
- The remote `machine.json` is piped over SSH `stdin` and written atomically with mode `0600` inside `0700` `~/.oa-bus/`. The key is never printed to stdout/stderr and never passed in command-line arguments.
- Each provisioned host appears as its own entry in **Settings > Machines** and can be revoked in one click without affecting any other machine.

## Diagnostics

Run `oa-bus doctor` to verify:
- Machine credential status and `0600` file permissions (`~/.oa-bus/machine.json`).
- Local MCP proxy readiness (`oa-bus mcp-artifacts`).
- Daemon connectivity, harness wiring, and namespaces.
