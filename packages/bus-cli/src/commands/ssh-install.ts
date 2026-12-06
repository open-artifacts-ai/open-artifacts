import { spawn } from "node:child_process";
import {
  BUS_ROUTES,
  DeviceCodeRequestSchema,
  DeviceCodeResponseSchema,
  DeviceTokenRequestSchema,
  DeviceTokenResponseSchema,
  MAX_BATCH_HOSTS,
  newMachineLabel,
  type ProvisionedMachine,
  verificationUriMatches,
} from "@oa/bus-protocol";
import { type Ctx, say, sayErr } from "../context.ts";
import { originOf, readMachine } from "../machine.ts";

/**
 * Strict SSH target validation (#3995):
 * Accepts `host` or `user@host` (alphanumeric, dots, hyphens, underscores in user).
 * Rejects leading `-` (SSH option injection), whitespace, shell metacharacters,
 * control chars, and `..` path sequences.
 */
const USER_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;

export function validateSshTarget(raw: string): string {
  const target = raw.trim();
  if (!target) throw new Error("SSH target cannot be empty");
  if (target.startsWith("-"))
    throw new Error(`Invalid SSH target "${target}": must not start with '-'`);
  const parts = target.split("@");
  if (parts.length > 2)
    throw new Error(`Invalid SSH target "${target}": too many '@' characters`);
  if (parts.length === 2) {
    const [user, host] = parts as [string, string];
    if (!USER_RE.test(user))
      throw new Error(`Invalid SSH username in "${target}"`);
    if (!HOST_RE.test(host) || host.includes(".."))
      throw new Error(`Invalid SSH hostname in "${target}"`);
    return `${user}@${host}`;
  }
  if (!HOST_RE.test(target) || target.includes(".."))
    throw new Error(`Invalid SSH hostname "${target}"`);
  return target;
}

/**
 * Parses a comma-separated `--ssh host1,host2` flag into validated, unique targets.
 * Fails fast if any target is malformed or attempts option/command injection.
 */
export function parseSshTargets(raw: string): string[] {
  const items = raw.split(",");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const valid = validateSshTarget(item);
    if (!seen.has(valid)) {
      seen.add(valid);
      out.push(valid);
    }
  }
  if (out.length === 0) throw new Error("--ssh requires at least one host");
  return out;
}

/**
 * Static remote probe script wrapped in `sh -c` (safe for non-POSIX login
 * shells like fish/csh/tcsh, zero interpolated values). Emits a unique
 * `OA_BUS_PROBE=...` sentinel line immune to remote MOTD/profile stdout noise
 * and reports the configured `hub` so callers verify origin match. Never prints
 * the token.
 */
export const SSH_PROBE_SCRIPT = `sh -c 'if [ -f "$HOME/.oa-bus/machine.json" ] && grep -q "\\"machine_token\\"[[:space:]]*:[[:space:]]*\\"oa_machine_" "$HOME/.oa-bus/machine.json" 2>/dev/null; then if [ -f "$HOME/.oa-bus/revoked" ]; then printf "OA_BUS_PROBE=REVOKED\\n"; else hub=$(sed -n "s/.*\\"hub\\"[[:space:]]*:[[:space:]]*\\"\\([^\\"]*\\)\\".*/\\1/p" "$HOME/.oa-bus/machine.json" 2>/dev/null | head -n 1); printf "OA_BUS_PROBE=SIGNED_IN:%s\\n" "$hub"; fi; else printf "OA_BUS_PROBE=UNSIGNED\\n"; fi'`;

/**
 * Static remote write script wrapped in `sh -c` (safe for non-POSIX login
 * shells, zero interpolated values): reads `machine.json` from stdin, writes
 * atomically with mode 0600 inside 0700 `~/.oa-bus`, cleans up temp files on
 * exit via `trap`, and replaces atomically with `mv -f`.
 */
export const SSH_WRITE_MACHINE_SCRIPT = `sh -c 'umask 077 && mkdir -p "$HOME/.oa-bus" && chmod 700 "$HOME/.oa-bus" && tmp="$(mktemp "$HOME/.oa-bus/.machine.json.XXXXXX")" && trap "rm -f \\"$tmp\\"" EXIT && cat > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$HOME/.oa-bus/machine.json" && rm -f "$HOME/.oa-bus/revoked"'`;

export type SshProbeState =
  | { state: "signed_in"; hub: string }
  | { state: "revoked" }
  | { state: "unsigned" }
  | { state: "unknown" };

/**
 * Parses the unique `OA_BUS_PROBE=...` sentinel line from SSH stdout,
 * ignoring any remote MOTD or login profile output.
 */
export function parseSshProbe(stdout: string): SshProbeState {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("OA_BUS_PROBE=")) continue;
    const val = line.slice("OA_BUS_PROBE=".length);
    if (val === "UNSIGNED") return { state: "unsigned" };
    if (val === "REVOKED") return { state: "revoked" };
    if (val.startsWith("SIGNED_IN:")) {
      return { state: "signed_in", hub: val.slice("SIGNED_IN:".length) };
    }
  }
  return { state: "unknown" };
}

export type SshExecResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export type SshExec = (
  target: string,
  remoteCmd: string,
  stdin?: string,
) => Promise<SshExecResult>;

const SSH_TIMEOUT_MS = 30_000;
const POLL_MAX_BACKOFF_MS = 30_000;

/**
 * Runs a single command on `target` via `ssh -T -o BatchMode=yes ... -- <target> <remoteCmd>`.
 * Always disables PTY allocation (`-T` / `RequestTTY=no`) so remote PTYs can
 * never echo piped machine tokens, separates options from the target with `--`,
 * and handles stdin `EPIPE` cleanly.
 */
export function defaultSshExec(
  target: string,
  remoteCmd: string,
  stdin?: string,
): Promise<SshExecResult> {
  const safeTarget = validateSshTarget(target);
  return new Promise((resolve) => {
    const child = spawn(
      "ssh",
      [
        "-T",
        "-o",
        "RequestTTY=no",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        "--",
        safeTarget,
        remoteCmd,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGTERM");
        resolve({
          code: 124,
          stdout,
          stderr: `${stderr}\nssh timed out`.trim(),
        });
      }
    }, SSH_TIMEOUT_MS);
    timer.unref?.();

    child.stdin.on("error", () => {});
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (stdin !== undefined) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

export type SshHostOutcome = {
  target: string;
  status: "skipped" | "provisioned" | "failed";
  machineId?: string;
  label?: string;
  error?: string;
};

export type SshProvisionResult = {
  ok: boolean;
  hosts: SshHostOutcome[];
};

function labelForTarget(target: string): string {
  const host = target.includes("@") ? (target.split("@")[1] ?? target) : target;
  return newMachineLabel(host);
}

function hubMatchesOrigin(remoteHub: string, expectedOrigin: string): boolean {
  if (!remoteHub) return false;
  try {
    return originOf(remoteHub) === expectedOrigin;
  } catch {
    return false;
  }
}

async function batchApproveHosts(
  hubOrigin: string,
  labels: string[],
  ctx: Ctx,
  noOpen: boolean,
): Promise<ProvisionedMachine[]> {
  const startRes = await ctx.fetch(`${hubOrigin}${BUS_ROUTES.device}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(DeviceCodeRequestSchema.parse({ hosts: labels })),
    redirect: "manual",
  });
  if (
    startRes.type === "opaqueredirect" ||
    (startRes.status >= 300 && startRes.status < 400)
  ) {
    throw new Error("hub redirected unexpectedly during device approval");
  }
  if (!startRes.ok) {
    throw new Error(`hub answered HTTP ${startRes.status}`);
  }
  const device = DeviceCodeResponseSchema.parse(await startRes.json());
  if (!verificationUriMatches(device.verification_uri, hubOrigin)) {
    throw new Error(
      "bus/device returned a verification_uri that is not the instance's approval page",
    );
  }
  const opened = noOpen
    ? false
    : await ctx.openBrowser(device.verification_uri);
  say(ctx, [
    `Approving ${labels.length} remote host${labels.length === 1 ? "" : "s"}: ${labels.join(", ")}`,
    opened
      ? `Opened ${device.verification_uri} in your browser.`
      : `Open ${device.verification_uri}`,
    `Type this code to approve: ${device.user_code}`,
  ]);

  const deadline = ctx.now() + device.expires_in * 1000;
  const baseMs = device.interval * 1000;
  const maxPolls = Math.ceil(device.expires_in / device.interval) * 2;
  let waitMs = baseMs;
  for (let n = 0; n < maxPolls && ctx.now() < deadline; n++) {
    await ctx.sleep(waitMs);
    let res: Response;
    try {
      res = await ctx.fetch(`${hubOrigin}${BUS_ROUTES.deviceToken}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          DeviceTokenRequestSchema.parse({ device_code: device.device_code }),
        ),
        redirect: "manual",
      });
    } catch {
      continue;
    }
    if (
      res.type === "opaqueredirect" ||
      (res.status >= 300 && res.status < 400)
    ) {
      throw new Error("hub redirected unexpectedly during device approval");
    }
    if (res.status === 429) {
      waitMs = Math.min(waitMs * 2, POLL_MAX_BACKOFF_MS);
      continue;
    }
    if (res.status >= 500) continue;
    waitMs = baseMs;
    if (!res.ok) {
      throw new Error(`hub answered HTTP ${res.status}`);
    }
    const poll = DeviceTokenResponseSchema.parse(await res.json());
    if (poll.status === "pending") continue;
    if (poll.status === "denied") {
      throw new Error("approval denied in browser");
    }
    if (poll.status === "expired") {
      throw new Error("device code expired; rerun --ssh to try again");
    }
    if (!poll.machines || poll.machines.length !== labels.length) {
      throw new Error("hub returned an unexpected batch machine count");
    }
    return poll.machines;
  }
  throw new Error("device approval timed out; rerun --ssh to try again");
}

/**
 * Provisions one or more remote Linux/macOS machines over SSH (#3995):
 * 1. Validates all SSH targets up-front (fail fast on injection).
 * 2. Probes all remote hosts first (matching unique `OA_BUS_PROBE=` sentinel
 *    and verifying hub origin match; already signed-in hosts are skipped).
 * 3. For all unsigned hosts, triggers ONE browser-approved device flow showing
 *    the exact hostnames, minting 1 independent revocable machine key per host.
 * 4. Pipes each host's `machine.json` over SSH stdin (with `-T`, no PTY) into
 *    mode `0600` `~/.oa-bus/machine.json` (never printed or passed in argv).
 */
export async function provisionSshHosts(
  targets: string[],
  ctx: Ctx,
  opts: {
    hub?: string;
    noOpen?: boolean;
    sshExec?: SshExec;
  } = {},
): Promise<SshProvisionResult> {
  const validated = targets.map(validateSshTarget);
  if (validated.length > MAX_BATCH_HOSTS) {
    sayErr(ctx, [
      `At most ${MAX_BATCH_HOSTS} hosts may be provisioned in one --ssh batch.`,
    ]);
    return { ok: false, hosts: [] };
  }

  const localMachine = readMachine(ctx.home);
  const hub =
    opts.hub ??
    ctx.env.OA_BUS_INSTANCE ??
    (localMachine.state === "ok" ? localMachine.hub : undefined);
  if (!hub) {
    sayErr(ctx, [
      "No Open Artifacts instance configured for --ssh.",
      `Run ${ctx.busCmd} install first, or pass --instance <url>.`,
    ]);
    return { ok: false, hosts: [] };
  }

  const hubOrigin = originOf(hub);
  const ssh = opts.sshExec ?? defaultSshExec;
  const hosts: SshHostOutcome[] = [];
  const toProvision: Array<{ target: string; label: string }> = [];

  for (const target of validated) {
    const probe = await ssh(target, SSH_PROBE_SCRIPT);
    if (probe.code !== 0) {
      const err = probe.stderr.trim() || `ssh exited with code ${probe.code}`;
      sayErr(ctx, [`${target}: failed to connect (${err})`]);
      hosts.push({ target, status: "failed", error: err });
      continue;
    }
    const parsed = parseSshProbe(probe.stdout);
    if (
      parsed.state === "signed_in" &&
      hubMatchesOrigin(parsed.hub, hubOrigin)
    ) {
      say(ctx, [`${target}: already signed in (skipped)`]);
      hosts.push({ target, status: "skipped" });
      continue;
    }
    toProvision.push({ target, label: labelForTarget(target) });
  }

  if (toProvision.length === 0) {
    return {
      ok: hosts.every((h) => h.status !== "failed"),
      hosts,
    };
  }

  let minted: ProvisionedMachine[];
  try {
    minted = await batchApproveHosts(
      hubOrigin,
      toProvision.map((h) => h.label),
      ctx,
      Boolean(opts.noOpen),
    );
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    for (const item of toProvision) {
      sayErr(ctx, [`${item.target}: failed to provision machine key (${err})`]);
      hosts.push({ target: item.target, status: "failed", error: err });
    }
    return { ok: false, hosts };
  }

  for (let i = 0; i < toProvision.length; i++) {
    const item = toProvision[i];
    const key = minted[i];
    if (!item || !key) continue;
    const payload = `${JSON.stringify(
      {
        hub: hubOrigin,
        label: key.label,
        machine_token: key.machine_token,
      },
      null,
      2,
    )}\n`;

    const write = await ssh(item.target, SSH_WRITE_MACHINE_SCRIPT, payload);
    if (write.code !== 0) {
      const err = write.stderr.trim() || `ssh exited with code ${write.code}`;
      sayErr(ctx, [
        `${item.target}: failed to write ~/.oa-bus/machine.json (${err})`,
      ]);
      hosts.push({ target: item.target, status: "failed", error: err });
      continue;
    }

    say(ctx, [
      `${item.target}: provisioned machine "${key.label}" (revocable in Settings > Machines)`,
    ]);
    hosts.push({
      target: item.target,
      status: "provisioned",
      machineId: key.machine_id,
      label: key.label,
    });
  }

  return {
    ok: hosts.every((h) => h.status !== "failed"),
    hosts,
  };
}
