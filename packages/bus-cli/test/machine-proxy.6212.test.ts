import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { saveInstance } from "@oa/bus-daemon";
import { describe, expect, it } from "vitest";
import { doctor } from "../src/commands/doctor.ts";
import { install } from "../src/commands/install.ts";
import { agyEntryIo } from "../src/steps/adapters.ts";
import { agyPagesState, installAgyEntries } from "../src/steps/agy-proof.ts";
import { mcpNamespace } from "../src/steps/claude-plugins.ts";
import {
  isMemoryProxy,
  isProxy,
  parseProxyArgs,
  proxyOwnedBy,
} from "../src/steps/machine-proxy.ts";
import { memoryCoverage } from "../src/steps/memory.ts";
import {
  proxyEntries,
  proxyProgramMissing,
} from "../src/steps/opencode-proof.ts";
import {
  installPluginProxy,
  pluginProxyConfigured,
  restorePluginProxy,
} from "../src/steps/plugin-proxy.ts";
import { fakeCtx, HUB, LABEL, status, TOKEN } from "./fake.ts";

const HQ = "https://hq.open-artifacts.app";
const WORK = "https://work.example.com";

const writeJson = (file: string, data: unknown) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
};

const desktopEntry = (
  busHome: string,
  origin: string,
  client = "claude-code",
) => ({
  type: "stdio",
  command: join(busHome, "runtime", "desktop", "node"),
  args: [
    join(busHome, "runtime", "desktop", "oa-bus.mjs"),
    "mcp",
    "open-artifacts",
    "--instance",
    origin,
  ],
  env: {
    OA_BUS_HOME: busHome,
    OA_DESKTOP_CLIENT: client,
  },
});

const cliEntry = (origin: string, busHome?: string) => ({
  type: "stdio",
  command: "oa-bus",
  args: ["mcp-artifacts", "--instance", origin],
  ...(busHome ? { env: { OA_BUS_HOME: busHome } } : {}),
});

function setupClaudeFixture(
  mcpServers: Record<string, unknown>,
  opts: { hub?: string; extraInstances?: { name: string; hub: string }[] } = {},
) {
  const hub = opts.hub ?? HQ;
  const ctx = fakeCtx({
    status: async () => status(),
    which: (cmd) => cmd === "oa-bus" || cmd === "claude",
    exec: async (_cmd, args) => {
      if (args[0] === "--version")
        return { code: 0, stdout: "2.1.400 (Claude Code)\n", stderr: "" };
      return { code: 1, stdout: "", stderr: "unavailable" };
    },
  });
  const baseFetch = ctx.fetch;
  ctx.fetch = (url, init) =>
    String(url).endsWith("/healthz")
      ? Promise.resolve(Response.json({ ok: true, memory: true }))
      : baseFetch(url, init);
  writeJson(join(ctx.home, "machine.json"), {
    hub,
    label: LABEL,
    machine_id: "m-6212",
    machine_token: TOKEN,
  });
  for (const inst of opts.extraInstances ?? []) {
    saveInstance(
      {
        name: inst.name,
        hub: inst.hub,
        label: LABEL,
        machine_id: `m-${inst.name}`,
        machine_token: TOKEN,
      },
      ctx.home,
    );
  }
  const claudeFile = join(ctx.userHome, ".claude.json");
  writeJson(claudeFile, {
    mcpServers: {
      oa_bus: {
        type: "stdio",
        command: "oa-bus",
        args: ["mcp", "claude"],
      },
      ...mcpServers,
    },
  });
  return {
    ctx,
    claudeFile,
    readClaude: () => JSON.parse(readFileSync(claudeFile, "utf8")),
  };
}

describe("isProxy / isMemoryProxy Desktop and CLI arg shapes (#6212)", () => {
  it("recognizes CLI and Desktop pages proxy shapes, normalized origins, and trailing flags", () => {
    const valid: Record<string, unknown>[] = [
      { command: "oa-bus", args: ["mcp-artifacts", "--instance", HQ] },
      {
        command: "/usr/bin/node",
        args: ["/opt/oa-bus.js", "mcp-artifacts", "--instance", HQ],
      },
      {
        command: "/Users/leo/.oa-bus/runtime/desktop/node",
        args: [
          "/Users/leo/.oa-bus/runtime/desktop/oa-bus.mjs",
          "mcp",
          "open-artifacts",
          "--instance",
          HQ,
        ],
      },
      {
        command: "oa-bus",
        args: ["mcp", "open-artifacts", "--instance", `${HQ}/`],
      },
      {
        command: "oa-bus",
        args: [
          "mcp",
          "open-artifacts",
          "--instance",
          "https://HQ.Open-Artifacts.App:443/",
        ],
      },
      {
        command: "oa-bus",
        args: ["mcp", "open-artifacts", `--instance=${HQ}`, "--no-color"],
      },
      {
        command: "/usr/bin/node",
        args: [
          "/opt/oa-bus.mjs",
          "mcp",
          "open-artifacts",
          "--instance",
          HQ,
          "--home",
          "/tmp/bus",
        ],
      },
      {
        command: "/usr/bin/node",
        args: [
          "/opt/oa-bus.mjs",
          "--home",
          "/tmp/bus",
          "mcp",
          "open-artifacts",
          "--instance",
          HQ,
        ],
      },
      {
        command: "oa-bus",
        args: ["--instance", HQ, "mcp-artifacts"],
      },
      {
        command: "/usr/bin/node",
        args: [
          "/opt/oa-bus.mjs",
          `--instance=${HQ}/`,
          "--no-color",
          "mcp",
          "open-artifacts",
        ],
      },
    ];
    for (const entry of valid) {
      expect(isProxy(entry, HQ), JSON.stringify(entry)).toBe(true);
      expect(isProxy(entry, `${HQ}/`), JSON.stringify(entry)).toBe(true);
      expect(isProxy(entry, WORK), JSON.stringify(entry)).toBe(false);
      expect(isMemoryProxy(entry, HQ), JSON.stringify(entry)).toBe(false);
    }
  });

  it("recognizes CLI and Desktop memory proxy shapes without confusing them with pages", () => {
    const valid: Record<string, unknown>[] = [
      { command: "oa-bus", args: ["mcp-memory", "--instance", HQ] },
      {
        command: "/Users/leo/.oa-bus/runtime/desktop/node",
        args: [
          "/Users/leo/.oa-bus/runtime/desktop/oa-bus.mjs",
          "mcp-memory",
          "--instance",
          HQ,
        ],
      },
      {
        command: "/Users/leo/.oa-bus/runtime/desktop/node",
        args: [
          "/Users/leo/.oa-bus/runtime/desktop/oa-bus.mjs",
          "mcp",
          "open-artifacts-memory",
          "--instance",
          "https://HQ.Open-Artifacts.App/",
          "--no-color",
        ],
      },
    ];
    for (const entry of valid) {
      expect(isMemoryProxy(entry, HQ), JSON.stringify(entry)).toBe(true);
      expect(isProxy(entry, HQ), JSON.stringify(entry)).toBe(false);
      expect(isMemoryProxy(entry, WORK), JSON.stringify(entry)).toBe(false);
    }
  });

  it("rejects missing --instance, unknown flags, non-root URLs, and non-proxy subcommands", () => {
    const invalid: Record<string, unknown>[] = [
      { command: "oa-bus", args: ["mcp-artifacts"] },
      { command: "oa-bus", args: ["mcp", "open-artifacts"] },
      { command: "oa-bus", args: ["mcp", "claude", "--instance", HQ] },
      {
        command: "oa-bus",
        args: ["mcp-proxy", "--instance", HQ, "--for", "codex"],
      },
      {
        command: "oa-bus",
        args: ["mcp", "open-artifacts", "--instance", HQ, "--unknown"],
      },
      {
        command: "oa-bus",
        args: ["mcp", "open-artifacts", "--instance", `${HQ}/mcp`],
      },
      {
        command: "oa-bus",
        args: ["mcp", "open-artifacts", "--instance", `${HQ}/?token=x`],
      },
      {
        command: "oa-bus",
        args: ["mcp", "open-artifacts", "--instance", ""],
      },
      { command: "oa-bus", args: ["mcp", "open-artifacts", "--instance"] },
    ];
    for (const entry of invalid) {
      expect(isProxy(entry, HQ), JSON.stringify(entry)).toBe(false);
      expect(isMemoryProxy(entry, HQ), JSON.stringify(entry)).toBe(false);
    }
    expect(parseProxyArgs(["mcp", "open-artifacts"])).toEqual({
      start: 0,
      launcherEnd: 0,
    });
  });

  it("matches Desktop explicit default OA_BUS_HOME against the default bus home", () => {
    const defaultHome = "/home/tester/.oa-bus";
    const otherHome = "/home/tester/second-bus";
    const cliDefault = cliEntry(HQ);
    const desktopDefault = desktopEntry(defaultHome, HQ);
    const desktopOther = desktopEntry(otherHome, HQ);

    expect(proxyOwnedBy(cliDefault, undefined, defaultHome)).toBe(true);
    expect(proxyOwnedBy(desktopDefault, undefined, defaultHome)).toBe(true);
    expect(proxyOwnedBy(desktopOther, undefined, defaultHome)).toBe(false);
    expect(proxyOwnedBy(cliDefault, otherHome, defaultHome)).toBe(false);
    expect(proxyOwnedBy(desktopDefault, otherHome, defaultHome)).toBe(false);
    expect(proxyOwnedBy(desktopOther, otherHome, defaultHome)).toBe(true);
  });
});

describe("Claude Code doctor & install with CLI and Desktop entries (#6212)", () => {
  it.each(["desktop", "cli"] as const)(
    "single-instance %s entry passes doctor without false missing warnings and install creates no open-artifacts-2",
    async (shape) => {
      const preCtx = fakeCtx({});
      const entry =
        shape === "desktop" ? desktopEntry(preCtx.home, HQ) : cliEntry(HQ);
      const { ctx, readClaude } = setupClaudeFixture({
        "open-artifacts":
          shape === "desktop" ? desktopEntry(preCtx.home, HQ) : entry,
      });
      // Re-align OA_BUS_HOME to the fixture's actual temp default home.
      if (shape === "desktop") {
        const doc = readClaude();
        doc.mcpServers["open-artifacts"] = desktopEntry(ctx.home, HQ);
        writeJson(join(ctx.userHome, ".claude.json"), doc);
      }

      await doctor(ctx);
      const docOut = ctx.all().join("\n");
      expect(docOut).toContain(
        "Claude Code: the open-artifacts entry (user scope) uses the machine MCP proxy.",
      );
      expect(docOut).toContain("claude: /mcp wired, memory wired.");
      expect(docOut).not.toContain("No Claude Code entry for");
      expect(docOut).not.toContain("claude: /mcp missing");
      expect(docOut).not.toContain("another bus");

      // Idempotent install: never creates duplicate open-artifacts-2.
      for (let i = 0; i < 2; i++) {
        expect(await install({}, ctx)).toBe(0);
        const servers = readClaude().mcpServers;
        expect(Object.keys(servers).sort()).toEqual([
          "oa_bus",
          "open-artifacts",
        ]);
        expect(servers["open-artifacts-2"]).toBeUndefined();
      }
    },
  );

  it("multi-instance Desktop entries pass doctor and stay deduplicated across install", async () => {
    const { ctx, claudeFile, readClaude } = setupClaudeFixture(
      {},
      { extraInstances: [{ name: "work", hub: WORK }] },
    );
    const doc = readClaude();
    doc.mcpServers["open-artifacts"] = desktopEntry(ctx.home, HQ);
    doc.mcpServers["open-artifacts-work"] = desktopEntry(ctx.home, WORK);
    writeJson(claudeFile, doc);

    await doctor(ctx);
    const out = ctx.all().join("\n");
    expect(out).toContain(
      "Claude Code: the open-artifacts entry (user scope) uses the machine MCP proxy.",
    );
    expect(out).toContain(
      "Claude Code (work): the open-artifacts-work entry (user scope) uses the machine MCP proxy.",
    );
    expect(out).toContain("claude: /mcp wired, memory wired.");
    expect(out).not.toContain("No Claude Code entry for");
    expect(out).not.toContain("claude: /mcp missing");
    expect(out).not.toContain("another bus");

    expect(await install({}, ctx)).toBe(0);
    const servers = readClaude().mcpServers;
    expect(Object.keys(servers).sort()).toEqual([
      "oa_bus",
      "open-artifacts",
      "open-artifacts-work",
    ]);
  });

  it("multi-instance mixed config keeps Desktop primary and installs missing CLI secondary", async () => {
    const { ctx, claudeFile, readClaude } = setupClaudeFixture(
      {},
      { extraInstances: [{ name: "work", hub: WORK }] },
    );
    const doc = readClaude();
    doc.mcpServers["open-artifacts"] = desktopEntry(ctx.home, HQ);
    writeJson(claudeFile, doc);

    expect(await install({}, ctx)).toBe(0);
    const servers = readClaude().mcpServers;
    expect(Object.keys(servers).sort()).toEqual([
      "oa_bus",
      "open-artifacts",
      "open-artifacts-work",
    ]);
    expect(servers["open-artifacts"]).toEqual(desktopEntry(ctx.home, HQ));
    expect(servers["open-artifacts-work"].args.slice(-3)).toEqual([
      "mcp-artifacts",
      "--instance",
      WORK,
    ]);

    const docCtx = fakeCtx({
      userHome: ctx.userHome,
      home: ctx.home,
      status: async () => status(),
      which: (cmd) => cmd === "oa-bus" || cmd === "claude",
      exec: ctx.exec,
      fetch: ctx.fetch,
    });
    await doctor(docCtx);
    const out = docCtx.all().join("\n");
    expect(out).toContain(
      "Claude Code: the open-artifacts entry (user scope) uses the machine MCP proxy.",
    );
    expect(out).toContain(
      "Claude Code (work): the open-artifacts-work entry (user scope) uses the machine MCP proxy.",
    );
    expect(out).not.toContain("No Claude Code entry for");
    expect(out).not.toContain("claude: /mcp missing");
  });

  it("does not accept a Desktop entry pinned to a different bus home", async () => {
    const { ctx, claudeFile, readClaude } = setupClaudeFixture({});
    const doc = readClaude();
    doc.mcpServers["open-artifacts"] = desktopEntry("/tmp/other-bus-home", HQ);
    writeJson(claudeFile, doc);

    await doctor(ctx);
    const out = ctx.all().join("\n");
    expect(out).toContain("another bus");
    expect(out).toContain("claude: /mcp missing");
  });
});

describe("sibling proxy matchers recognize Desktop arg shapes (#6212)", () => {
  it("claude-plugins mcpNamespace recognizes Desktop mcp open-artifacts output", async () => {
    const exec = async () => ({
      code: 0,
      stderr: "",
      stdout: `open-artifacts:\n  Type: stdio\n  Command: /Users/Test User/.oa-bus/runtime/desktop/node\n  Args: /Users/Test User/.oa-bus/runtime/desktop/oa-bus.mjs mcp open-artifacts --instance ${HQ}/\n`,
    });
    expect(await mcpNamespace(exec, HQ)).toEqual({ name: "open-artifacts" });
    expect(await mcpNamespace(exec, WORK)).toEqual({ why: "none" });
  });

  it("plugin-proxy recognizes Desktop entries with explicit default OA_BUS_HOME and updates in place", () => {
    const home = mkdtempSync(join(tmpdir(), "oa-plugin-6212-"));
    try {
      const defaultBusHome = join(home, ".oa-bus");
      const file = join(home, "opencode.json");
      const record = join(home, "journal.json");
      const desktopOc = {
        type: "local",
        command: [
          join(defaultBusHome, "runtime", "desktop", "node"),
          join(defaultBusHome, "runtime", "desktop", "oa-bus.mjs"),
          "mcp",
          "open-artifacts",
          "--instance",
          HQ,
        ],
        environment: {
          OA_BUS_HOME: defaultBusHome,
          OA_DESKTOP_CLIENT: "opencode",
        },
      };
      writeJson(file, { mcp: { servers: { "open-artifacts": desktopOc } } });

      expect(
        pluginProxyConfigured([file], "nested", HQ, undefined, defaultBusHome),
      ).toBe(true);
      expect(
        pluginProxyConfigured(
          [file],
          "nested",
          HQ,
          "/tmp/other-bus",
          defaultBusHome,
        ),
      ).toBe(false);

      expect(
        installPluginProxy({
          files: [file],
          format: "nested",
          record,
          write: (f, t) => writeFileSync(f, t),
          busBin: ["/usr/local/bin/oa-bus"],
          busHome: undefined,
          defaultBusHome,
          origin: HQ,
        }),
      ).toBe(true);
      const after = JSON.parse(readFileSync(file, "utf8"));
      expect(Object.keys(after.mcp.servers)).toEqual(["open-artifacts"]);
      expect(after.mcp.servers["open-artifacts-2"]).toBeUndefined();

      expect(
        restorePluginProxy(record, "nested", (f, t) => writeFileSync(f, t)),
      ).toBe(true);
      expect(
        JSON.parse(readFileSync(file, "utf8")).mcp.servers["open-artifacts"],
      ).toEqual(desktopOc);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("opencode-proof proxyEntries and proxyProgramMissing recognize Desktop command vectors", () => {
    const entry = {
      type: "local",
      command: [
        "/missing/runtime/desktop/node",
        "/missing/runtime/desktop/oa-bus.mjs",
        "mcp",
        "open-artifacts",
        "--instance",
        HQ,
      ],
    };
    const text = JSON.stringify({
      mcp: { servers: { "open-artifacts": entry } },
    });
    expect(proxyEntries(text)).toEqual([{ name: "open-artifacts", entry }]);
    expect(proxyProgramMissing(entry, HQ, () => false)).toBe(
      "/missing/runtime/desktop/node",
    );
    expect(proxyProgramMissing(entry, WORK, () => false)).toBeUndefined();
  });

  it("agyPagesState and installAgyEntries recognize Desktop entries with explicit default OA_BUS_HOME", () => {
    const home = mkdtempSync(join(tmpdir(), "oa-agy-6212-"));
    try {
      const busHome = join(home, ".oa-bus");
      writeJson(join(busHome, "machine.json"), {
        hub: HQ,
        label: LABEL,
        machine_id: "m",
        machine_token: TOKEN,
      });
      const io = agyEntryIo({
        home,
        busHome,
        env: {},
        hub: HQ,
        busBin: ["/usr/local/bin/oa-bus"],
      });
      const desktopAgy = desktopEntry(busHome, HQ, "antigravity");
      writeJson(io.file, { mcpServers: { "open-artifacts": desktopAgy } });

      expect(agyPagesState(io, [{ origin: HQ }])).toEqual([
        { state: "linked", name: "open-artifacts", origin: HQ },
      ]);
      const res = installAgyEntries(io, [{ origin: HQ }]);
      expect(res.changed).toEqual([]);
      const servers = JSON.parse(readFileSync(io.file, "utf8")).mcpServers;
      expect(Object.keys(servers)).toEqual(["open-artifacts"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("memoryCoverage recognizes Desktop mcp open-artifacts and mcp open-artifacts-memory entries", () => {
    const ctx = fakeCtx({});
    writeJson(join(ctx.userHome, ".claude.json"), {
      mcpServers: {
        "open-artifacts": desktopEntry(ctx.home, HUB, "claude-code"),
      },
    });
    const claudeCov = memoryCoverage(ctx, "claude", HUB);
    expect(claudeCov?.pages).toBe(true);
    expect(claudeCov?.memory).toBe(true);
    expect(claudeCov?.line).toBe("claude: /mcp wired, memory wired.");

    writeJson(join(ctx.userHome, ".pi", "agent", "mcp.json"), {
      mcpServers: {
        "open-artifacts-memory": {
          command: join(ctx.home, "runtime", "desktop", "node"),
          args: [
            join(ctx.home, "runtime", "desktop", "oa-bus.mjs"),
            "mcp",
            "open-artifacts-memory",
            "--instance",
            HUB,
          ],
          env: { OA_BUS_HOME: ctx.home },
        },
      },
    });
    const piCov = memoryCoverage(ctx, "pi", HUB);
    expect(piCov?.pages).toBe(false);
    expect(piCov?.memory).toBe(true);
  });
});
