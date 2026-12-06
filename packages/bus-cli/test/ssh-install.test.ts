import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyFor } from "../src/bus-cmd.ts";
import { doctor } from "../src/commands/doctor.ts";
import { install } from "../src/commands/install.ts";
import {
  parseSshTargets,
  provisionSshHosts,
  SSH_PROBE_SCRIPT,
  SSH_WRITE_MACHINE_SCRIPT,
  type SshExec,
  validateSshTarget,
} from "../src/commands/ssh-install.ts";
import type { Ctx } from "../src/context.ts";
import { parse } from "../src/index.ts";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "oa-ssh-install-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const LOCAL_TOKEN = "oa_machine_22222222222222222222222222222222";
const REMOTE_TOKEN_1 = "oa_machine_33333333333333333333333333333333";

function makeCtx(
  home: string,
  fetchFn: typeof fetch,
): { ctx: Ctx; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const ctx: Ctx = {
    home,
    userHome: home,
    cwd: home,
    version: "0.354.2",
    nodeVersion: "v22.0.0",
    platform: "linux",
    env: {},
    busCmd: "oa-bus",
    style: { color: false, utf8: false, width: 80 } as unknown as Ctx["style"],
    copy: undefined as unknown as Ctx["copy"],
    stdout: {
      isTTY: false,
      write: (s: string) => {
        out.push(s);
        return true;
      },
    } as unknown as NodeJS.WriteStream,
    stderr: {
      isTTY: false,
      write: (s: string) => {
        err.push(s);
        return true;
      },
    } as unknown as NodeJS.WriteStream,
    fetch: fetchFn,
    openBrowser: async () => false,
    sleep: async () => {},
    now: () => 1_700_000_000_000,
    print: (s: string) => out.push(`${s}\n`),
    which: () => false,
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
    service: {
      kind: undefined,
      fallback: undefined,
      cli: () => ["oa-bus"],
      argv: () => [],
      install: async () => {},
      uninstall: async () => {},
      start: async () => {},
      stop: async () => {},
      restart: async () => {},
      status: async () => "stopped",
      logs: () => "",
    } as unknown as Ctx["service"],
  } as unknown as Ctx;
  ctx.copy = copyFor(ctx);
  return { ctx, out, err };
}

function writeLocalMachine(home: string, mode = 0o600): void {
  const file = join(home, "machine.json");
  writeFileSync(
    file,
    JSON.stringify({
      hub: "https://artifacts.example.com",
      label: "local-mac",
      machine_token: LOCAL_TOKEN,
    }),
    { mode },
  );
  chmodSync(file, mode);
}

describe("CLI parsing for mcp-artifacts and install --ssh (#3995)", () => {
  it("parses oa-bus mcp-artifacts and oa-bus mcp open-artifacts", () => {
    expect(parse(["mcp-artifacts"])).toMatchObject({ cmd: "mcp-artifacts" });
    expect(
      parse(["mcp-artifacts", "--instance", "https://oa.example.com"]),
    ).toMatchObject({
      cmd: "mcp-artifacts",
      hub: "https://oa.example.com",
    });
    expect(parse(["mcp", "open-artifacts"])).toMatchObject({
      cmd: "mcp-artifacts",
    });
    expect(
      parse(["mcp", "open-artifacts", "--instance", "https://oa.example.com"]),
    ).toMatchObject({
      cmd: "mcp-artifacts",
      hub: "https://oa.example.com",
    });
  });

  it("parses oa-bus install --ssh host1,user@host2 and rejects injection", () => {
    expect(parse(["install", "--ssh", "host1,user@host2"])).toMatchObject({
      cmd: "install",
      ssh: ["host1", "user@host2"],
    });
    expect(() => parse(["install", "--ssh=-oProxyCommand=id"])).toThrow(
      /must not start with '-'/,
    );
    expect(() => parse(["install", "--ssh", "host1;rm -rf /"])).toThrow(
      /Invalid SSH hostname/,
    );
  });
});

describe("SSH target validation (#3995)", () => {
  it("accepts valid hostnames and user@host targets", () => {
    expect(validateSshTarget("prod-1")).toBe("prod-1");
    expect(validateSshTarget("leo@mac-studio.local")).toBe(
      "leo@mac-studio.local",
    );
    expect(validateSshTarget("ubuntu@10.0.0.42")).toBe("ubuntu@10.0.0.42");
    expect(parseSshTargets("host1, host2, host1")).toEqual(["host1", "host2"]);
  });

  it.each([
    "",
    "   ",
    "-oProxyCommand=evil",
    "--config=/etc/passwd",
    "-i/tmp/key",
    "host;id",
    "host$(id)",
    "host`id`",
    "host | cat",
    "host && whoami",
    "host\nid",
    "user@-host",
    "-user@host",
    "a@b@c",
    "host..name",
    "host name",
  ])("rejects malicious or malformed SSH target: %j", (bad) => {
    expect(() => validateSshTarget(bad)).toThrow();
  });
});

describe("oa-bus install --ssh provisioning (#3995)", () => {
  it("skips already-signed-in hosts and provisions unsigned hosts via stdin without leaking tokens", async () => {
    const home = makeTmpDir();
    writeLocalMachine(home);

    const sshCalls: Array<{ target: string; cmd: string; stdin?: string }> = [];
    const sshExec: SshExec = async (target, remoteCmd, stdin) => {
      sshCalls.push({ target, cmd: remoteCmd, stdin });
      if (remoteCmd === SSH_PROBE_SCRIPT) {
        return {
          code: 0,
          stdout: target === "already-box" ? "SIGNED_IN\n" : "UNSIGNED\n",
          stderr: "",
        };
      }
      if (remoteCmd === SSH_WRITE_MACHINE_SCRIPT) {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected command" };
    };

    const provisionCalls: Array<{ auth: string | null; body: unknown }> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      expect(url).toBe(
        "https://artifacts.example.com/api/v1/bus/machines/provision",
      );
      provisionCalls.push({
        auth: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(
        JSON.stringify({
          machine_id: "m_remote_1",
          label: "fresh-box",
          machine_token: REMOTE_TOKEN_1,
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    };

    const { ctx, out, err } = makeCtx(home, fetchFn);
    const code = await install(
      { ssh: ["already-box", "leo@fresh-box"], sshExec },
      ctx,
    );

    expect(code).toBe(0);
    // Only fresh-box minted a new machine key (already-box was skipped idempotently)
    expect(provisionCalls).toEqual([
      {
        auth: `Bearer ${LOCAL_TOKEN}`,
        body: { machine_label: "fresh-box" },
      },
    ]);

    // Token was passed ONLY over stdin, never in remoteCmd argv
    const writeCall = sshCalls.find((c) => c.cmd === SSH_WRITE_MACHINE_SCRIPT);
    expect(writeCall?.target).toBe("leo@fresh-box");
    expect(writeCall?.cmd).not.toContain(REMOTE_TOKEN_1);
    expect(JSON.parse(writeCall?.stdin ?? "{}")).toEqual({
      hub: "https://artifacts.example.com",
      label: "fresh-box",
      machine_token: REMOTE_TOKEN_1,
    });

    // Neither local nor remote token ever appears on stdout or stderr
    const allOutput = [...out, ...err].join("");
    expect(allOutput).not.toContain(LOCAL_TOKEN);
    expect(allOutput).not.toContain(REMOTE_TOKEN_1);
    expect(allOutput).toContain("already-box: already signed in (skipped)");
    expect(allOutput).toContain(
      'leo@fresh-box: provisioned machine "fresh-box"',
    );
  });

  it("refuses to provision over SSH if the local machine is not signed in", async () => {
    const home = makeTmpDir();
    const { ctx, err } = makeCtx(home, async () => new Response("ok"));
    const res = await provisionSshHosts(["host1"], ctx, {
      sshExec: async () => {
        throw new Error("should not call ssh");
      },
    });
    expect(res.ok).toBe(false);
    expect(err.join("")).toContain("must be signed in");
  });

  it("reports local MCP proxy readiness in oa-bus doctor", async () => {
    const home = makeTmpDir();
    writeLocalMachine(home, 0o600);
    const { ctx, out } = makeCtx(
      home,
      async () =>
        new Response(JSON.stringify({ ok: true, version: "0.354.2" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    await doctor(ctx);
    const output = out.join("");
    expect(output).toContain("Local MCP proxy: oa-bus mcp-artifacts");
    expect(output).toContain("artifacts.example.com");
  });
});
