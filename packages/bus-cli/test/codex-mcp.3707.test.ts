import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveInstance } from "@oa/bus-daemon";
import { parse, stringify } from "smol-toml";
import { describe, expect, it, vi } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { install } from "../src/commands/install.ts";
import { uninstall } from "../src/commands/uninstall.ts";
import { desktopBusServer } from "../src/steps/desktop.ts";
import { fakeCtx, HUB, LABEL, status, TOKEN } from "./fake.ts";

const approved = { default_tools_approval_mode: "approve" };
const bus = { command: "oa-bus", args: ["mcp", "codex"], ...approved };
const pages = { command: "oa-bus", args: ["mcp-artifacts", "--instance", HUB] };
const remote = { url: `${HUB}/mcp`, ...approved };
const other = "https://work.example.com";
const secret = "private-test-value";

function setup(servers: Record<string, unknown> = {}, list = "[]") {
  const exec = vi.fn(async (_cmd: string, args: string[]) => ({
    code: 0,
    stdout: args[0] === "--version" ? "codex-cli 0.177.4" : list,
    stderr: secret,
  }));
  const ctx = fakeCtx({
    status: async () => status(),
    which: (cmd) => cmd === "oa-bus" || cmd === "codex",
    exec,
  });
  const fetch = ctx.fetch;
  ctx.fetch = (url, opts) =>
    String(url).endsWith("/healthz")
      ? Promise.resolve(Response.json({}))
      : fetch(url, opts);
  const dir = join(ctx.userHome, "codex-home");
  ctx.env = { CODEX_HOME: dir, PATH: "" };
  mkdirSync(dir);
  mkdirSync(ctx.home, { mode: 0o700 });
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({
      hub: HUB,
      label: LABEL,
      machine_token: TOKEN,
      machine_id: "id",
    }),
    { mode: 0o600 },
  );
  const config = join(dir, "config.toml");
  const write = (entries: Record<string, unknown>) =>
    writeFileSync(
      config,
      stringify({ mcp_servers: { oa_bus: bus, ...entries } }),
    );
  write(servers);
  const read = () => readFileSync(config, "utf8");
  return { ctx, exec, write, read, config };
}

describe("Codex needs a usable Open Artifacts server as well as oa_bus (#3707)", () => {
  it("fails loudly for bus alone and provides both fallback commands without changing the config", async () => {
    const { ctx, exec, read } = setup();
    const before = read();
    expect(await doctor(ctx)).toBe(1);
    const err = ctx.err().join("\n");
    expect(err).toContain("×");
    expect(err).toContain(
      "Codex has no enabled Open Artifacts server for bus.example.com",
    );
    expect(err).toContain("oa-bus install");
    expect(err).toContain(`codex mcp add open-artifacts --url ${HUB}/mcp`);
    expect(err).toContain("codex mcp login open-artifacts");
    expect(err).toContain('default_tools_approval_mode = "approve"');
    expect(read()).toBe(before);
    expect(exec).not.toHaveBeenCalled();
  });

  it("install adds the machine proxy, offers approval explicitly, and doctor passes after the fix", async () => {
    const { ctx, read, config } = setup();
    writeFileSync(config, "# custom settings\n");
    expect(await install({}, ctx)).toBe(0);
    const text = read();
    expect(parse(text).mcp_servers).toEqual({
      oa_bus: bus,
      "open-artifacts": pages,
    });
    expect(ctx.raw()).toContain(
      'default_tools_approval_mode = "approve" under [mcp_servers.open-artifacts]',
    );
    expect(ctx.raw()).not.toContain("codex mcp login");
    expect(await doctor(ctx)).toBe(1);
    expect(ctx.err().join("\n")).toContain("-a never");
    writeFileSync(config, `${text}default_tools_approval_mode = "approve"\n`);
    const fixed = read();
    expect(await install({}, ctx)).toBe(0);
    expect(read()).toBe(fixed);
    expect(await doctor(ctx)).toBe(0);
    expect(ctx.all().join("\n")).not.toContain(TOKEN);
  });

  it("checks page access in install --check without writing a server or granting approval", async () => {
    const { ctx, write, read } = setup();
    const before = read();
    expect(await install({ check: true }, ctx)).toBe(1);
    expect(ctx.err().join("\n")).toContain("codex mcp add open-artifacts");
    expect(read()).toBe(before);
    write({ mine: { ...pages, ...approved } });
    const fixed = read();
    expect(await install({ check: true }, ctx)).toBe(0);
    expect(read()).toBe(fixed);
  });

  it.skipIf(process.platform === "win32")(
    "never counts a non-private machine file as a working proxy",
    async () => {
      const { ctx, write } = setup();
      chmodSync(join(ctx.home, "machine.json"), 0o644);
      expect(await doctor(ctx)).toBe(1);
      expect(ctx.err().join("\n")).toContain("codex mcp add open-artifacts");
      write({ mine: { ...pages, ...approved } });
      expect(await doctor(ctx)).toBe(1);
      expect(ctx.err().join("\n")).toContain("Make machine.json private");
    },
  );

  it("does not mistake Memory, a sibling, disabled or wrong-home entries for this server", async () => {
    const { ctx, exec } = setup({
      "open-artifacts": { ...remote, enabled: false },
      unrelated: { ...pages, command: process.execPath, ...approved },
      "open-artifacts-2": {
        ...pages,
        env: { OA_BUS_HOME: "/another-bus" },
        ...approved,
      },
      memory: { ...remote, url: `${HUB}/memory/mcp` },
      localMemory: {
        ...pages,
        args: ["mcp-memory", "--instance", HUB],
        ...approved,
      },
      sibling: { ...remote, url: `${other}/mcp` },
      lookalike: { ...remote, url: `${HUB}/mcp?token=${secret}` },
    });
    expect(await doctor(ctx)).toBe(1);
    expect(ctx.err().join("\n")).toContain(
      `codex mcp add open-artifacts-3 --url ${HUB}/mcp`,
    );
    expect(ctx.all().join("\n")).not.toContain(secret);
    expect(exec).not.toHaveBeenCalled();
  });

  it.each([{ args: ["mcp-artifacts"] }, { args: ["mcp", "open-artifacts"] }])(
    "recognizes %j as main only and preserves it across install and uninstall",
    async ({ args }) => {
      const mine = { ...pages, args, ...approved };
      const { ctx, read } = setup({ mine });
      expect(await doctor(ctx)).toBe(0);
      saveInstance(
        {
          name: "work",
          hub: other,
          label: LABEL,
          machine_id: "work",
          machine_token: TOKEN,
        },
        ctx.home,
      );
      expect(await doctor(ctx)).toBe(1);
      expect(ctx.err().join("\n")).toContain(
        `codex mcp add open-artifacts-work --url ${other}/mcp`,
      );
      expect(await install({}, ctx)).toBe(0);
      expect(parse(read()).mcp_servers).toEqual({
        oa_bus: bus,
        mine,
        "open-artifacts-work": {
          ...pages,
          args: ["mcp-artifacts", "--instance", other],
        },
      });
      expect(await uninstall({ purge: false }, ctx)).toBe(0);
      expect(parse(read()).mcp_servers).toEqual({ mine });
    },
  );

  it("checks each instance and uses the actual alias without overriding the user's policy", async () => {
    const { ctx, read } = setup({
      main: { ...pages, ...approved },
      "my-team": {
        ...pages,
        args: ["mcp-artifacts", "--instance", other],
        default_tools_approval_mode: "prompt",
      },
    });
    saveInstance(
      {
        name: "work",
        hub: other,
        label: LABEL,
        machine_id: "work",
        machine_token: TOKEN,
      },
      ctx.home,
    );
    const before = read();
    expect(await doctor(ctx)).toBe(1);
    const err = ctx.err().join("\n");
    expect(err).toContain("work.example.com");
    expect(err).not.toContain("bus.example.com");
    expect(err).toContain("[mcp_servers.my-team]");
    expect(err).toContain("codex-home");
    expect(read()).toBe(before);
    expect(await install({}, ctx)).toBe(0);
    expect(parse(read()).mcp_servers).toEqual(parse(before).mcp_servers);
    expect(ctx.raw()).toContain("[mcp_servers.my-team]");
  });

  it("keeps the Desktop Pages and Memory pair and never creates a duplicate (#4850, #4899)", async () => {
    const { ctx, write, read } = setup();
    const dir = join(ctx.home, "runtime", "desktop");
    mkdirSync(dir, { recursive: true });
    const command = join(
      dir,
      process.platform === "win32" ? "node.exe" : "node",
    );
    const script = join(dir, "oa-bus.mjs");
    writeFileSync(command, "");
    writeFileSync(script, "");
    const env = { OA_BUS_HOME: ctx.home, OA_DESKTOP_CLIENT: "codex" };
    const pair = {
      "open-artifacts": {
        command,
        args: [script, "mcp", "open-artifacts", "--instance", HUB],
        env,
      },
      "open-artifacts-memory": {
        command,
        args: [script, "mcp-memory", "--instance", HUB],
        env: { ...env, OA_DESKTOP_MEMORY: "a".repeat(64) },
      },
    };
    write({
      oa_bus: desktopBusServer("codex", {
        home: ctx.userHome,
        busHome: ctx.home,
        busBin: [command, script],
      }),
      ...pair,
    });
    const before = read();
    expect(await doctor(ctx)).toBe(1);
    expect(ctx.err().join("\n")).toContain("[mcp_servers.open-artifacts]");
    expect(ctx.err().join("\n")).not.toMatch(
      /not wired|memory|mcp add|mcp login/,
    );
    expect(read()).toBe(before);
    expect(await install({}, ctx)).toBe(0);
    expect(parse(read()).mcp_servers).toEqual({ oa_bus: bus, ...pair });
    expect(await uninstall({ purge: false }, ctx)).toBe(0);
    expect(parse(read()).mcp_servers).toEqual(pair);
  });

  it("uses a single read-only Codex query for direct OAuth connections, matching name and URL", async () => {
    const listed = (name: string, url: string) => ({
      name,
      enabled: true,
      transport: {
        type: "streamable_http",
        url,
        http_headers: { private: secret },
      },
      auth_status: "o_auth",
    });
    const second = `${other}/mcp/`;
    const { ctx, exec } = setup(
      { mine: remote, team: { ...remote, url: second } },
      JSON.stringify([listed("mine", remote.url), listed("team", second)]),
    );
    saveInstance(
      {
        name: "work",
        hub: other,
        label: LABEL,
        machine_id: "work",
        machine_token: TOKEN,
      },
      ctx.home,
    );
    expect(await doctor(ctx)).toBe(0);
    expect(exec).toHaveBeenCalledExactlyOnceWith("codex", [
      "mcp",
      "list",
      "--json",
    ]);
    expect(ctx.all().join("\n")).not.toContain(secret);
  });

  it.each([
    ["no token", "not_logged_in", true, remote.url],
    ["unknown status", "unknown", true, remote.url],
    ["disabled", "oauth", false, remote.url],
    ["wrong origin", "oauth", true, `${other}/mcp`],
  ])(
    "rejects a matching table with %s",
    async (_reason, auth_status, enabled, url) => {
      const { ctx } = setup(
        { my_alias: remote },
        JSON.stringify([
          { name: "my_alias", enabled, transport: { url }, auth_status },
          {
            name: "unrelated",
            enabled: true,
            transport: { url: remote.url },
            auth_status: "oauth",
          },
        ]),
      );
      expect(await doctor(ctx)).toBe(1);
      expect(ctx.err().join("\n")).toContain("codex mcp login my_alias");
      expect(ctx.all().join("\n")).not.toContain(secret);
    },
  );

  it("does not echo errors or turn an arbitrary TOML key into a command", async () => {
    const alias = "bad; echo forged\nline";
    const { ctx, exec } = setup({ [alias]: remote });
    exec.mockRejectedValue(new Error(secret));
    expect(await doctor(ctx)).toBe(1);
    expect(ctx.err().join("\n")).toContain("Can't confirm");
    expect(ctx.all().join("\n")).not.toMatch(
      /codex mcp login bad|forged\nline|private-test-value/,
    );
  });

  it.each([
    { bearer_token_env_var: "OA_TOKEN" },
    { env_http_headers: { Authorization: "OA_TOKEN" } },
  ])(
    "needs the bearer variable even when Codex reports bearer_token (%j)",
    async (auth) => {
      const { ctx } = setup(
        { mine: { ...remote, ...auth } },
        JSON.stringify([
          {
            name: "mine",
            enabled: true,
            transport: { url: remote.url },
            auth_status: "bearer_token",
          },
        ]),
      );
      expect(await doctor(ctx)).toBe(1);
      expect(ctx.err().join("\n")).toContain("credentials for mine");
      ctx.env.OA_TOKEN = secret;
      expect(await doctor(ctx)).toBe(0);
      expect(ctx.all().join("\n")).not.toContain(secret);
    },
  );

  it("checks a legacy proxy's token source without requesting OAuth", async () => {
    const { ctx, exec } = setup({
      mine: {
        ...pages,
        args: [
          "mcp-proxy",
          "--instance",
          HUB,
          "--for",
          "codex",
          "--token-env",
          "OA_TOKEN",
        ],
        env_vars: ["OA_TOKEN"],
        ...approved,
      },
    });
    expect(await doctor(ctx)).toBe(1);
    ctx.env.OA_TOKEN = secret;
    expect(await doctor(ctx)).toBe(0);
    expect(exec).not.toHaveBeenCalled();
    expect(ctx.all().join("\n")).not.toMatch(/mcp login|private-test-value/);
  });

  it("accepts a usable alias even when a different server for the same instance is unusable", async () => {
    const { ctx, exec } = setup({
      first: pages,
      second: { ...pages, ...approved },
      third: remote,
    });
    expect(await doctor(ctx)).toBe(0);
    expect(exec).not.toHaveBeenCalled();
  });

  it("uses an approved OAuth alias when the local proxy still needs approval", async () => {
    const { ctx, exec } = setup(
      { local: pages, mine: remote },
      JSON.stringify([
        {
          name: "mine",
          enabled: true,
          transport: { url: remote.url },
          auth_status: "oauth",
        },
      ]),
    );
    expect(await doctor(ctx)).toBe(0);
    expect(exec).toHaveBeenCalledOnce();
  });

  it("rejects an empty legacy token file and recognizes a populated one under ~", async () => {
    const { ctx, exec } = setup({
      mine: {
        ...pages,
        ...approved,
        args: [
          "mcp-proxy",
          "--instance",
          HUB,
          "--for",
          "codex",
          "--token-file",
          "~/token",
        ],
      },
    });
    const file = join(ctx.userHome, "token");
    writeFileSync(file, "", { mode: 0o600 });
    expect(await doctor(ctx)).toBe(1);
    writeFileSync(file, secret);
    expect(await doctor(ctx)).toBe(0);
    expect(exec).not.toHaveBeenCalled();
    expect(ctx.all().join("\n")).not.toContain(secret);
  });
});
