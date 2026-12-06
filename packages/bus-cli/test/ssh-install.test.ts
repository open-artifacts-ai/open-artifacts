import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyFor } from "../src/bus-cmd.ts";
import { doctor } from "../src/commands/doctor.ts";
import { install } from "../src/commands/install.ts";
import {
  parseSshProbe,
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
const REMOTE_TOKEN_2 = "oa_machine_44444444444444444444444444444444";
const DEVICE_CODE = "a".repeat(43);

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

describe("SSH target validation & hardened remote scripts (#3995)", () => {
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

  it("wraps remote scripts in sh -c with cleanup trap and mv -f", () => {
    expect(SSH_PROBE_SCRIPT.startsWith("sh -c '")).toBe(true);
    expect(SSH_WRITE_MACHINE_SCRIPT.startsWith("sh -c '")).toBe(true);
    expect(SSH_WRITE_MACHINE_SCRIPT).toContain("trap ");
    expect(SSH_WRITE_MACHINE_SCRIPT).toContain("mv -f");
  });

  it("parses OA_BUS_PROBE sentinel lines cleanly despite MOTD/profile noise", () => {
    expect(
      parseSshProbe(
        "Welcome to Ubuntu 24.04!\nLast login: Mon Dec 6\nOA_BUS_PROBE=SIGNED_IN:https://artifacts.example.com\n",
      ),
    ).toEqual({ state: "signed_in", hub: "https://artifacts.example.com" });
    expect(parseSshProbe("MOTD\nOA_BUS_PROBE=UNSIGNED\n")).toEqual({
      state: "unsigned",
    });
    expect(parseSshProbe("OA_BUS_PROBE=REVOKED\n")).toEqual({
      state: "revoked",
    });
  });
});

describe("oa-bus install --ssh batch browser-approved provisioning (#3995)", () => {
  it("skips hosts signed into the same hub, re-provisions wrong-hub and unsigned hosts via one batch device flow, and never leaks tokens", async () => {
    const home = makeTmpDir();
    writeLocalMachine(home);

    const sshCalls: Array<{ target: string; cmd: string; stdin?: string }> = [];
    const sshExec: SshExec = async (target, remoteCmd, stdin) => {
      sshCalls.push({ target, cmd: remoteCmd, stdin });
      if (remoteCmd === SSH_PROBE_SCRIPT) {
        if (target === "already-box") {
          return {
            code: 0,
            stdout:
              "Welcome banner\nOA_BUS_PROBE=SIGNED_IN:https://artifacts.example.com\n",
            stderr: "",
          };
        }
        if (target === "other-hub-box") {
          return {
            code: 0,
            stdout:
              "OA_BUS_PROBE=SIGNED_IN:https://different-instance.example.com\n",
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: "MOTD noise\nOA_BUS_PROBE=UNSIGNED\n",
          stderr: "",
        };
      }
      if (remoteCmd === SSH_WRITE_MACHINE_SCRIPT) {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected command" };
    };

    const fetchCalls: Array<{
      url: string;
      auth: string | null;
      body: unknown;
    }> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      fetchCalls.push({
        url,
        auth: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)),
      });
      if (url === "https://artifacts.example.com/bus/device") {
        return new Response(
          JSON.stringify({
            device_code: DEVICE_CODE,
            user_code: "ABCD-EFGH",
            verification_uri: "https://artifacts.example.com/bus/approve",
            expires_in: 600,
            interval: 5,
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://artifacts.example.com/bus/device/token") {
        return new Response(
          JSON.stringify({
            status: "approved",
            machine_token: REMOTE_TOKEN_1,
            machines: [
              {
                machine_id: "m_remote_1",
                label: "fresh-box",
                machine_token: REMOTE_TOKEN_1,
              },
              {
                machine_id: "m_remote_2",
                label: "other-hub-box",
                machine_token: REMOTE_TOKEN_2,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch URL: ${url}`);
    };

    const { ctx, out, err } = makeCtx(home, fetchFn);
    const code = await install(
      { ssh: ["already-box", "leo@fresh-box", "other-hub-box"], sshExec },
      ctx,
    );

    expect(code).toBe(0);
    // One batch device-flow request with ZERO bearer machine token sent
    expect(fetchCalls).toEqual([
      {
        url: "https://artifacts.example.com/bus/device",
        auth: null,
        body: { hosts: ["fresh-box", "other-hub-box"] },
      },
      {
        url: "https://artifacts.example.com/bus/device/token",
        auth: null,
        body: { device_code: DEVICE_CODE },
      },
    ]);

    // Tokens were passed ONLY over stdin, never in remoteCmd argv
    const writeCalls = sshCalls.filter(
      (c) => c.cmd === SSH_WRITE_MACHINE_SCRIPT,
    );
    expect(writeCalls).toHaveLength(2);
    expect(writeCalls[0]?.target).toBe("leo@fresh-box");
    expect(writeCalls[0]?.cmd).not.toContain(REMOTE_TOKEN_1);
    expect(JSON.parse(writeCalls[0]?.stdin ?? "{}")).toEqual({
      hub: "https://artifacts.example.com",
      label: "fresh-box",
      machine_token: REMOTE_TOKEN_1,
    });
    expect(writeCalls[1]?.target).toBe("other-hub-box");
    expect(JSON.parse(writeCalls[1]?.stdin ?? "{}")).toEqual({
      hub: "https://artifacts.example.com",
      label: "other-hub-box",
      machine_token: REMOTE_TOKEN_2,
    });

    // Neither local nor remote tokens ever appear on stdout or stderr
    const allOutput = [...out, ...err].join("");
    expect(allOutput).not.toContain(LOCAL_TOKEN);
    expect(allOutput).not.toContain(REMOTE_TOKEN_1);
    expect(allOutput).not.toContain(REMOTE_TOKEN_2);
    expect(allOutput).toContain("already-box: already signed in (skipped)");
    expect(allOutput).toContain(
      'leo@fresh-box: provisioned machine "fresh-box"',
    );
    expect(allOutput).toContain(
      'other-hub-box: provisioned machine "other-hub-box"',
    );
  });

  it("refuses to provision over SSH if no instance is configured", async () => {
    const home = makeTmpDir();
    const { ctx, err } = makeCtx(home, async () => new Response("ok"));
    const res = await provisionSshHosts(["host1"], ctx, {
      sshExec: async () => {
        throw new Error("should not call ssh");
      },
    });
    expect(res.ok).toBe(false);
    expect(err.join("")).toContain("No Open Artifacts instance configured");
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
