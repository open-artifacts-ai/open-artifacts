import { spawn } from "node:child_process";
import {
  BUS_ROUTES,
  MachineProvisionRequestSchema,
  MachineProvisionResponseSchema,
  newMachineLabel,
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
 * Static remote probe script (zero interpolated values):
 * Reports whether `$HOME/.oa-bus/machine.json` already has a live machine key.
 * Never prints the token.
 */
export const SSH_PROBE_SCRIPT =
  'if [ -f "$HOME/.oa-bus/machine.json" ] && grep -q \'"machine_token"[[:space:]]*:[[:space:]]*"oa_machine_\' "$HOME/.oa-bus/machine.json" 2>/dev/null; then if [ -f "$HOME/.oa-bus/revoked" ]; then printf "REVOKED\\n"; else printf "SIGNED_IN\\n"; fi; else printf "UNSIGNED\\n"; fi';

/**
 * Static remote write script (zero interpolated values):
 * Reads `machine.json` from stdin and writes it atomically with mode 0600 inside 0700 `~/.oa-bus`.
 */
export const SSH_WRITE_MACHINE_SCRIPT =
  'umask 077 && mkdir -p "$HOME/.oa-bus" && chmod 700 "$HOME/.oa-bus" && tmp="$(mktemp "$HOME/.oa-bus/.machine.json.XXXXXX")" && cat > "$tmp" && chmod 600 "$tmp" && mv "$tmp" "$HOME/.oa-bus/machine.json" && rm -f "$HOME/.oa-bus/revoked"';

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

/**
 * Runs a single command on `target` via `ssh -o BatchMode=yes -- <target> <remoteCmd>`.
 * Always separates options from the target with `--`. Optional `stdin` is piped
 * directly to the remote command and never appears in argv.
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

/**
 * Provisions one or more remote Linux/macOS machines over SSH (#3995):
 * 1. Validates all SSH targets up-front (fail fast on injection).
 * 2. Requires the local machine to already be signed in (`~/.oa-bus/machine.json`).
 * 3. For each remote host:
 *    - Checks whether `~/.oa-bus/machine.json` already holds a live machine key (idempotent skip).
 *    - Otherwise mints a dedicated revocable machine key via `POST /api/v1/bus/machines/provision`.
 *    - Pipes the `machine.json` payload over SSH stdin into mode `0600` `~/.oa-bus/machine.json`
 *      (never printed to stdout/stderr, never passed in argv).
 */
export async function provisionSshHosts(
  targets: string[],
  ctx: Ctx,
  opts: {
    sshExec?: SshExec;
  } = {},
): Promise<SshProvisionResult> {
  const validated = targets.map(validateSshTarget);
  const machine = readMachine(ctx.home);
  if (machine.state !== "ok" || machine.revoked) {
    sayErr(ctx, [
      "This machine must be signed in before provisioning remote hosts over SSH.",
      `Run ${ctx.busCmd} install first, then rerun with --ssh.`,
    ]);
    return { ok: false, hosts: [] };
  }

  const hubOrigin = originOf(machine.hub);
  const ssh = opts.sshExec ?? defaultSshExec;
  const hosts: SshHostOutcome[] = [];

  for (const target of validated) {
    const probe = await ssh(target, SSH_PROBE_SCRIPT);
    if (probe.code !== 0) {
      const err = probe.stderr.trim() || `ssh exited with code ${probe.code}`;
      sayErr(ctx, [`${target}: failed to connect (${err})`]);
      hosts.push({ target, status: "failed", error: err });
      continue;
    }
    const state = probe.stdout.trim();
    if (state === "SIGNED_IN") {
      say(ctx, [`${target}: already signed in (skipped)`]);
      hosts.push({ target, status: "skipped" });
      continue;
    }

    const label = labelForTarget(target);
    let provisioned: {
      machine_id: string;
      label: string;
      machine_token: string;
    };
    try {
      const res = await ctx.fetch(`${hubOrigin}${BUS_ROUTES.provision}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${machine.token}`,
        },
        body: JSON.stringify(
          MachineProvisionRequestSchema.parse({ machine_label: label }),
        ),
        redirect: "manual",
      });
      if (!res.ok) {
        const err = `hub answered HTTP ${res.status}`;
        sayErr(ctx, [`${target}: failed to provision machine key (${err})`]);
        hosts.push({ target, status: "failed", error: err });
        continue;
      }
      provisioned = MachineProvisionResponseSchema.parse(await res.json());
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      sayErr(ctx, [`${target}: failed to provision machine key (${err})`]);
      hosts.push({ target, status: "failed", error: err });
      continue;
    }

    const payload = `${JSON.stringify(
      {
        hub: machine.hub,
        label: provisioned.label,
        machine_token: provisioned.machine_token,
      },
      null,
      2,
    )}\n`;

    const write = await ssh(target, SSH_WRITE_MACHINE_SCRIPT, payload);
    if (write.code !== 0) {
      const err = write.stderr.trim() || `ssh exited with code ${write.code}`;
      sayErr(ctx, [
        `${target}: failed to write ~/.oa-bus/machine.json (${err})`,
      ]);
      hosts.push({ target, status: "failed", error: err });
      continue;
    }

    say(ctx, [
      `${target}: provisioned machine "${provisioned.label}" (revocable in Settings > Machines)`,
    ]);
    hosts.push({
      target,
      status: "provisioned",
      machineId: provisioned.machine_id,
      label: provisioned.label,
    });
  }

  return {
    ok: hosts.every((h) => h.status !== "failed"),
    hosts,
  };
}
