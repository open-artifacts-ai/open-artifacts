// #2793 S4: one sign-in proof per instance. A scratch HOME holds a fake
// ~/.claude.json; nothing real is read or written. The daemon half (a proof
// binds only on its own hub) is in packages/bus-daemon/test.
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { daemonSocketPath } from "@oa/bus-adapter-claude-code";
import {
  claudePendingDir,
  readPendingProofs,
  saveInstance,
} from "@oa/bus-daemon";
import { describe, expect, it, vi } from "vitest";
import { add } from "../src/commands/add.ts";
import { mcpProof, type ProofDeps } from "../src/commands/mcp-proof.ts";
import { parse } from "../src/index.ts";
import {
  type AdapterDeps,
  installAdapters,
  reapplyClaudeProof,
} from "../src/steps/adapters.ts";
import {
  helperInstance,
  isProofHelper,
  proofHelper,
} from "../src/steps/claude-proof.ts";
import {
  claudeProofChecks,
  instanceProofChecks,
} from "../src/steps/claude-proof-check.ts";
import { CODE, fakeCtx, TOKEN } from "./fake.ts";

const MAIN = "https://main.example.com";
const B = "https://b.example.com";
const BIN = "/usr/local/bin/oa-bus";
const MAIN_TOKEN = `oa_machine_${"c".repeat(28)}7f3a`;

const tree: Record<number, { ppid: number; name: string }> = {
  50: { ppid: 40, name: "sh" },
  40: { ppid: 30, name: "claude" },
  30: { ppid: 1, name: "zsh" },
};
const proofDeps = (over: Partial<ProofDeps> = {}): ProofDeps => ({
  proc: (pid) => tree[pid] ?? null,
  link: async () => true,
  random: () => Buffer.alloc(32, 7),
  ppid: 50,
  ...over,
});
const PROOF = Buffer.alloc(32, 7).toString("base64url");
const HASH = createHash("sha256").update(PROOF).digest("hex");

describe("oa-bus mcp-proof --instance", () => {
  it("parses the flag; without it the command is as it was", () => {
    expect(parse(["mcp-proof", "--instance", "b"])).toMatchObject({
      cmd: "mcp-proof",
      instance: "b",
    });
    expect(parse(["mcp-proof"])).not.toHaveProperty("instance");
  });

  it("tells the daemon the instance with the hash, never the proof", async () => {
    const link = vi.fn(async () => true);
    const ctx = fakeCtx();
    await mcpProof({ instance: "b" }, ctx, proofDeps({ link }));
    expect(link).toHaveBeenCalledWith(40, HASH, "b");
    expect(JSON.parse(ctx.raw())).toEqual({ "X-OA-Agent-Proof-Token": PROOF });
  });

  it("no flag, or main, is today's call exactly", async () => {
    for (const opts of [{}, { instance: "main" }]) {
      const link = vi.fn(async () => true);
      await mcpProof(opts, fakeCtx(), proofDeps({ link }));
      expect(link.mock.calls).toEqual([[40, HASH]]);
    }
  });

  it("a name that is not a valid instance name mints nothing and is not main", async () => {
    const link = vi.fn(async () => true);
    const ctx = fakeCtx();
    await mcpProof({ instance: "B/../x" }, ctx, proofDeps({ link }));
    expect(link).not.toHaveBeenCalled();
    expect(JSON.parse(ctx.raw())).toEqual({});
  });

  it("emits X-OA-Agent-Link-Why (no proof, no retry spool) when daemon reports not_added or revoked (#3290, #3289)", async () => {
    for (const reason of ["not_added", "revoked"] as const) {
      const link = vi.fn(async () => ({ bound: false, reason }));
      const ctx = fakeCtx();
      mkdirSync(ctx.home, { recursive: true });
      writeFileSync(
        join(ctx.home, "machine.json"),
        JSON.stringify({
          hub: MAIN,
          machine_id: "m1",
          label: "laptop",
          machine_token: MAIN_TOKEN,
        }),
        { mode: 0o600 },
      );
      await mcpProof(
        { instance: "b" },
        ctx,
        proofDeps({ link, procStart: () => "t0" }),
      );
      expect(JSON.parse(ctx.raw())).toEqual({
        "X-OA-Agent-Link-Why": reason,
      });
      expect(readPendingProofs(claudePendingDir(ctx.home))).toEqual([]);
    }
  });
});

describe("the --instance helper form", () => {
  it("is one of ours and names its instance", () => {
    const h = proofHelper([BIN], { instance: "b" });
    expect(h).toBe(`${BIN} mcp-proof --instance b`);
    expect(isProofHelper(h)).toBe(true);
    expect(helperInstance(h)).toBe("b");
    expect(helperInstance(proofHelper([BIN], {}))).toBeUndefined();
    const t = proofHelper([BIN], { instance: "b", tokenFile: "/t" });
    expect(helperInstance(t)).toBe("b");
  });
});

const claudeJson = (over: Record<string, unknown> = {}) =>
  `${JSON.stringify(
    {
      numStartups: 3,
      mcpServers: {
        "open-artifacts": { type: "http", url: `${MAIN}/mcp` },
        "open-artifacts-b": { type: "http", url: `${B}/mcp` },
        other: { type: "stdio", command: "x" },
        elsewhere: { type: "http", url: "https://else.example.com/mcp" },
      },
      projects: {
        "/work/p": {
          hasTrustDialogAccepted: true,
          mcpServers: { b2: { type: "http", url: `${B}/mcp/` } },
        },
      },
      ...over,
    },
    null,
    2,
  )}\n`;

const approval = (host: string) =>
  vi.fn(async (url: string | URL | Request) => {
    if (String(url).endsWith("/bus/device"))
      return Response.json({
        device_code: "d".repeat(43),
        user_code: CODE,
        verification_uri: `${host}/bus/approve`,
        expires_in: 600,
        interval: 5,
      });
    return Response.json({ status: "approved", machine_token: TOKEN });
  }) as unknown as typeof fetch;

/** A bus home whose daemon runs: it holds its socket. */
function liveHome(): string {
  const h = mkdtempSync(join(tmpdir(), "oa-live-"));
  const sock = daemonSocketPath(h);
  mkdirSync(dirname(sock), { recursive: true });
  writeFileSync(sock, "");
  return realpathSync(h);
}
/** A bus home left behind by a bus that stopped: no socket. */
const stoppedHome = (): string =>
  realpathSync(mkdtempSync(join(tmpdir(), "oa-gone-")));

function world(json: string | undefined) {
  const ctx = fakeCtx(
    { fetch: approval(B), stdinIsTTY: true, which: (cmd) => cmd === "claude" },
    true,
  );
  mkdirSync(ctx.home, { recursive: true });
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({ hub: MAIN, label: "m", machine_token: MAIN_TOKEN }),
    { mode: 0o600 },
  );
  const file = join(ctx.userHome, ".claude.json");
  if (json !== undefined) writeFileSync(file, json);
  return { ctx, file, read: () => readFileSync(file, "utf8") };
}
const parsed = (t: string) =>
  JSON.parse(t) as {
    mcpServers: Record<string, { headersHelper?: string }>;
    projects: Record<
      string,
      { mcpServers: Record<string, { headersHelper?: string }> }
    >;
  };

const proxy = {
  type: "stdio",
  command: "oa-bus",
  args: ["mcp-artifacts", "--instance", B],
};

describe("oa-bus add sets the instance proxy", () => {
  it("only in the entries at the new address, at user and local scope", async () => {
    const w = world(claudeJson());
    const before = parsed(w.read());
    expect(await add({ address: B, name: "b", noOpen: true }, w.ctx)).toBe(0);
    const after = parsed(w.read());
    expect(after.mcpServers["open-artifacts-b"]).toEqual(proxy);
    expect(after.projects["/work/p"]?.mcpServers.b2).toEqual(proxy);
    // Main's entry, the stdio entry and the other host's are as they were.
    for (const k of ["open-artifacts", "other", "elsewhere"])
      expect(after.mcpServers[k]).toEqual(before.mcpServers[k]);
    // The record keeps the originals for uninstall; main's marker is not set.
    const rec = JSON.parse(
      readFileSync(join(w.ctx.home, "install.json"), "utf8"),
    );
    expect(rec.claudeConfig).toBeUndefined();
    expect(rec.claudeProof).toHaveLength(2);
    expect(statSync(join(w.ctx.home, "install.json")).mode & 0o077).toBe(0);
  });

  it("a symlinked ~/.claude.json stays a symlink and its target gets the helper", async () => {
    const w = world(claudeJson());
    const real = `${w.file}.real`;
    renameSync(w.file, real);
    symlinkSync(real, w.file);
    expect(await add({ address: B, name: "b", noOpen: true }, w.ctx)).toBe(0);
    expect(lstatSync(w.file).isSymbolicLink()).toBe(true);
    expect(
      parsed(readFileSync(real, "utf8")).mcpServers["open-artifacts-b"],
    ).toEqual(proxy);
  });

  it("a foreign helper is left alone, with the usual note", async () => {
    const text = claudeJson();
    const j = JSON.parse(text);
    j.mcpServers["open-artifacts-b"].headersHelper = "my-own-helper";
    const w = world(`${JSON.stringify(j, null, 2)}\n`);
    const before = w.read();
    expect(await add({ address: B, name: "b", noOpen: true }, w.ctx)).toBe(0);
    expect(parsed(w.read()).mcpServers["open-artifacts-b"]?.headersHelper).toBe(
      "my-own-helper",
    );
    expect(w.ctx.out().join("\n")).toMatch(
      /left the headersHelper of open-artifacts-b \(user scope\).*not one oa-bus knows/,
    );
    // Only the local entry changed.
    expect(w.read()).not.toBe(before);
    expect(parsed(w.read()).projects["/work/p"]?.mcpServers.b2).toEqual(proxy);
  });

  it("a running bus's helper is left alone, as claude-proof does today", async () => {
    const other = liveHome();
    const helper = `OA_BUS_HOME=${other} oa-bus mcp-proof`;
    const j = JSON.parse(claudeJson());
    j.mcpServers["open-artifacts-b"].headersHelper = helper;
    const w = world(`${JSON.stringify(j, null, 2)}\n`);
    await add({ address: B, name: "b", noOpen: true }, w.ctx);
    expect(parsed(w.read()).mcpServers["open-artifacts-b"]?.headersHelper).toBe(
      helper,
    );
    expect(w.ctx.out().join("\n")).toContain(`belongs to the bus at ${other}`);
  });

  it("#3075: a stopped bus's helper is taken over, keeping a token entry's Authorization", async () => {
    const other = stoppedHome();
    const j = JSON.parse(claudeJson());
    j.mcpServers["open-artifacts-b"].headersHelper =
      `OA_BUS_HOME=${other} oa-bus mcp-proof`;
    j.projects["/work/p"].mcpServers.b2.headersHelper =
      `T=$(cat /t/tok) && { OA_BUS_HOME=${other} oa-bus mcp-proof --token-file /t/tok 2>/dev/null || printf '{"Authorization":"Bearer %s"}' "$T"; }`;
    const w = world(`${JSON.stringify(j, null, 2)}\n`);
    await add({ address: B, name: "b", noOpen: true }, w.ctx);
    const after = parsed(w.read());
    expect(after.mcpServers["open-artifacts-b"]).toEqual(proxy);
    expect(after.projects["/work/p"]?.mcpServers.b2).toEqual(proxy);
    expect(w.ctx.out().join("\n")).toContain(
      `the bus at ${other} no longer runs`,
    );
  });

  it.each([undefined, '{"mcpServers":{}}'])(
    "creates a named entry for an installed Claude harness",
    async (text) => {
      const w = world(text);
      expect(await add({ address: B, name: "b", noOpen: true }, w.ctx)).toBe(0);
      expect(parsed(w.read()).mcpServers).toEqual({
        "open-artifacts-b": proxy,
      });
    },
  );
});

describe("install and doctor with an added instance", () => {
  const deps = (home: string): AdapterDeps => ({
    home,
    env: {},
    hub: MAIN,
    busBin: [BIN],
    assets: { pi: "PI", opencodePlugin: "JS" },
    which: (c) => c === "claude",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  });

  it.each([false, true])(
    "reinstall migrates only enrolled secondary HTTP entries (registered: %s)",
    async (registered) => {
      const w = world(claudeJson());
      if (registered)
        saveInstance(
          {
            name: "b",
            hub: B,
            machine_id: "",
            label: "m",
            machine_token: TOKEN,
          },
          w.ctx.home,
        );
      const expected = JSON.parse(w.read());
      expected.mcpServers["open-artifacts"] = {
        type: "stdio",
        command: BIN,
        args: ["mcp-artifacts", "--instance", MAIN],
      };
      if (registered) {
        expected.mcpServers["open-artifacts-b"] = { ...proxy, command: BIN };
        expected.projects["/work/p"].mcpServers.b2 = { ...proxy, command: BIN };
      }
      for (let i = 0; i < 2; i++) {
        await installAdapters(deps(w.ctx.userHome));
        expect(JSON.parse(w.read())).toEqual(expected);
        expect(claudeProofChecks(w.ctx, MAIN)[0]).toMatchObject({
          level: "pass",
        });
      }
    },
  );

  it("#3075: daemon start takes over a stopped bus's helper on an added instance's entry, never a running one's", () => {
    const gone = stoppedHome();
    const live = liveHome();
    const j = JSON.parse(claudeJson());
    j.mcpServers["open-artifacts-b"].headersHelper =
      `OA_BUS_HOME=${gone} oa-bus mcp-proof`;
    j.projects["/work/p"].mcpServers.b2.headersHelper =
      `OA_BUS_HOME=${live} oa-bus mcp-proof`;
    const w = world(`${JSON.stringify(j, null, 2)}\n`);
    saveInstance(
      { name: "b", hub: B, machine_id: "", label: "m", machine_token: TOKEN },
      w.ctx.home,
    );
    // Doctor names the exact cause before the fix.
    const before = instanceProofChecks(w.ctx);
    expect(before[0]).toMatchObject({ level: "fail" });
    expect(before[0]?.lines[0]).toContain("a bus that no longer runs");
    expect(before[1]).toMatchObject({ level: "warn" });
    const wrote: string[] = [];
    reapplyClaudeProof(
      {
        home: w.ctx.userHome,
        busHome: w.ctx.home,
        env: {},
        busBin: [BIN],
        hub: MAIN,
        config: w.file,
      },
      (c) => wrote.push(c.entry),
    );
    const after = parsed(w.read());
    expect(after.mcpServers["open-artifacts-b"]?.headersHelper).toBe(
      `${BIN} mcp-proof --instance b`,
    );
    expect(after.projects["/work/p"]?.mcpServers.b2?.headersHelper).toBe(
      `OA_BUS_HOME=${live} oa-bus mcp-proof`,
    );
    expect(wrote).toContain("open-artifacts-b");
    expect(instanceProofChecks(w.ctx)[0]).toMatchObject({ level: "pass" });
  });

  it("#3075: daemon start leaves the entry of a bus that is still installed but not running (a restart); explicit install adopts the secondary entry", async () => {
    const home = stoppedHome();
    writeFileSync(join(home, "install.json"), "{}");
    const helper = `OA_BUS_HOME=${home} oa-bus mcp-proof`;
    const j = JSON.parse(claudeJson());
    j.mcpServers["open-artifacts-b"].headersHelper = helper;
    const w = world(`${JSON.stringify(j, null, 2)}\n`);
    saveInstance(
      { name: "b", hub: B, machine_id: "", label: "m", machine_token: TOKEN },
      w.ctx.home,
    );
    reapplyClaudeProof(
      {
        home: w.ctx.userHome,
        busHome: w.ctx.home,
        env: {},
        busBin: [BIN],
        hub: MAIN,
        config: w.file,
      },
      () => {},
    );
    expect(parsed(w.read()).mcpServers["open-artifacts-b"]?.headersHelper).toBe(
      helper,
    );
    await installAdapters(deps(w.ctx.userHome));
    expect(parsed(w.read()).mcpServers["open-artifacts-b"]).toEqual({
      ...proxy,
      command: BIN,
    });
  });

  it("main's entries keep today's rule: a stopped bus's helper there is left alone", () => {
    const gone = stoppedHome();
    const j = JSON.parse(claudeJson());
    j.mcpServers["open-artifacts"].headersHelper =
      `OA_BUS_HOME=${gone} oa-bus mcp-proof`;
    const w = world(`${JSON.stringify(j, null, 2)}\n`);
    const text = w.read();
    reapplyClaudeProof(
      {
        home: w.ctx.userHome,
        busHome: w.ctx.home,
        env: {},
        busBin: [BIN],
        hub: MAIN,
        config: w.file,
      },
      () => {},
    );
    expect(w.read()).toBe(text);
  });

  it("a home with only main has no instance checks", () => {
    const w = world(claudeJson());
    expect(instanceProofChecks(w.ctx)).toEqual([]);
  });
});
