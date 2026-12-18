import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { saveInstance } from "@oa/bus-daemon";
import { parse as toml } from "smol-toml";
import { expect, it } from "vitest";
import { parse as yaml } from "yaml";
import { add } from "../src/commands/add.ts";
import { doctor } from "../src/commands/doctor.ts";
import {
  type AdapterDeps,
  installAdapters,
  machineProxyStatus,
  ompAgentDir,
  paths,
  uninstallAdapters,
} from "../src/steps/adapters.ts";
import { freehandConfigFile } from "../src/steps/freehand.ts";
import { openclawPluginDir } from "../src/steps/openclaw.ts";
import {
  installPluginProxy,
  restorePluginProxy,
} from "../src/steps/plugin-proxy.ts";
import { CODE, fakeCtx, TOKEN } from "./fake.ts";

const put = (path: string, data: string) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, data);
};
const TEN_HARNESS_BINS = new Set([
  "claude",
  "codex",
  "agy",
  "opencode",
  "pi",
  "omp",
  "cyberstrike",
  "freehand",
  "hermes",
  "openclaw",
]);
const origin = "https://primary.test";
const other = { url: "https://secondary.test/mcp" };
const direct = { url: `${origin}/mcp` };
const read = (path: string) => readFileSync(path, "utf8");
it.each([
  "http",
  "fresh",
  "legacy",
  "enrolled",
  "enrolled-fresh",
  "add",
  "add-fresh",
])(
  "installs all ten harnesses and restores their entries (%s config)",
  async (source) => {
    const enrolled = source.startsWith("enrolled") || source.startsWith("add");
    const freshSecondary = source.endsWith("-fresh");
    const existing = source !== "fresh";
    const home = mkdtempSync(join(tmpdir(), "oa-all-proxy-"));
    const busHome = join(home, "isolated-bus");
    const env = {
      CLAUDE_CONFIG_DIR: join(home, "claude-profile"),
      CODEX_HOME: join(home, "codex-profile"),
    };
    const hermes = join(home, "assets", "hermes");
    const openclaw = join(home, "assets", "openclaw");
    put(join(hermes, "plugin.yaml"), "name: oa-bus");
    put(join(openclaw, "openclaw.plugin.json"), '{"id":"oa-bus"}');
    const dest = openclawPluginDir(home, env);
    const deps: AdapterDeps = {
      home,
      busHome,
      env,
      hub: origin,
      isolated: true,
      busBin: ["/path/to/node", "/path/to/oa-bus.js"],
      assets: {
        pi: "pi",
        opencodePlugin: "opencode",
        opencodeV1Plugin: "v1",
        hermes,
        openclaw,
      },
      which: (cmd) => TEN_HARNESS_BINS.has(cmd),
      exec: async (cmd, args) => {
        // Exercise the file fallback so doctor can inspect the wired Claude entry.
        if (cmd === "claude") return { code: 1, stdout: "", stderr: "no CLI" };
        let stdout = "";
        if (args[0] === "--version")
          stdout = cmd === "opencode" ? "2.2.5" : "0.149.0";
        if (cmd === "openclaw" && args[1] === "install")
          cpSync(openclaw, dest, { recursive: true });
        if (cmd === "openclaw" && args[1] === "inspect")
          stdout = JSON.stringify({
            plugin: {
              id: "oa-bus",
              rootDir: dest,
              enabled: true,
              status: "loaded",
              toolNames: ["oabus_self", "oabus_send_message", "oabus_fetch"],
            },
            typedHooks: [{ name: "before_prompt_build" }],
          });
        return { code: 0, stdout, stderr: "" };
      },
    };
    try {
      const p = paths(deps);
      put(
        join(busHome, "machine.json"),
        JSON.stringify({
          hub: origin,
          label: "test",
          machine_token: "oa_machine_" + "1".repeat(32),
        }),
      );
      chmodSync(join(busHome, "machine.json"), 0o600);
      const files = [
        [p.claude, ["mcpServers"]],
        [p.agyMcp, ["mcpServers"]],
        [p.opencodeConfigs[0], ["mcp", "servers"]],
        [join(home, ".config", "cyberstrike", "cyberstrike.json"), ["mcp"]],
        [freehandConfigFile(home), ["mcp_servers"]],
        [p.piMcp, ["mcpServers"]],
        [join(ompAgentDir(home, env), "mcp.json"), ["mcpServers"]],
        [join(home, ".hermes", "config.yaml"), ["mcp_servers"]],
        [join(home, ".openclaw", "openclaw.json"), ["mcp", "servers"]],
      ] as [string, string[]][];
      for (const [file, keys] of files) {
        const http = (url: string) =>
          file === p.agyMcp
            ? { serverUrl: url, type: "http", transport: "http", oauth: {} }
            : file.includes("opencode") || file.includes("cyberstrike")
              ? { type: "remote", url }
              : { url };
        let primary: Record<string, unknown> = http(direct.url);
        if (
          source === "legacy" &&
          (file === p.agyMcp || file === p.opencodeConfigs[0])
        ) {
          const argv = [
            ...(file === p.agyMcp ? deps.busBin : ["/old/oa-bus"]),
            "mcp-proxy",
            "--instance",
            origin,
            ...(file === p.agyMcp ? ["--for", "antigravity"] : []),
            "--token-file",
            join(home, "absent-pat"),
          ];
          primary =
            file === p.agyMcp
              ? {
                  command: argv[0],
                  args: argv.slice(1),
                  env: { OA_BUS_HOME: busHome },
                }
              : {
                  type: "local",
                  command: argv,
                  environment: { OA_BUS_HOME: busHome },
                };
        }
        put(
          file,
          JSON.stringify(
            keys.reduceRight<Record<string, unknown>>(
              (value, k) => ({ [k]: value }),
              {
                ...(existing ? { "open-artifacts": primary } : {}),
                ...(!freshSecondary ? { secondary: http(other.url) } : {}),
                third: http("https://third.example/mcp"),
                unrelated: http("https://other.example/service"),
              },
            ),
          ),
        );
      }
      const hermesFile = join(home, ".hermes", "config.yaml");
      const dotfile = join(home, "dotfiles", "hermes.yaml");
      put(dotfile, read(hermesFile));
      rmSync(hermesFile);
      symlinkSync(dotfile, hermesFile);
      const original = files.map(([f]) => yaml(read(f)));
      const codex =
        `[mcp_servers.third]\nurl = "https://third.example/mcp"\n` +
        (freshSecondary
          ? ""
          : `[mcp_servers.secondary]\nurl = "${other.url}"\n`) +
        (source === "legacy"
          ? [
              "[mcp_servers.open-artifacts]",
              `command = "${deps.busBin[0]}"`,
              `args = ${JSON.stringify([...deps.busBin.slice(1), "mcp-proxy", "--instance", origin, "--for", "codex", "--token-file", join(home, ".open-artifacts", "primary-test-pat-token")])}`,
              `env = { OA_BUS_HOME = "${busHome}" }`,
              "",
            ].join("\n")
          : existing
            ? `[mcp_servers.open-artifacts]\nurl = "${direct.url}"\n`
            : "");
      const secondaryPat =
        source === "enrolled"
          ? codex.replace(
              `url = "${other.url}"`,
              `url = "${other.url}"\nbearer_token_env_var = "SECOND_PAT"`,
            )
          : codex;
      const withAlias =
        source === "http"
          ? codex + `[mcp_servers.second_primary_name]\nurl = "${direct.url}"\n`
          : secondaryPat;
      put(p.codex, withAlias);
      const secondOrigin = new URL(other.url).origin;
      const secondName = freshSecondary ? "open-artifacts-second" : "secondary";
      if (source.startsWith("enrolled"))
        saveInstance(
          {
            name: "second",
            hub: "wss://secondary.test",
            machine_token: TOKEN,
            label: "second",
            machine_id: "",
          },
          busHome,
        );
      if (source.startsWith("add")) {
        const ctx = fakeCtx(
          {
            userHome: home,
            home: busHome,
            env,
            which: deps.which,
            exec: deps.exec,
            stdinIsTTY: true,
            fetch: async (url) =>
              Response.json(
                String(url).endsWith("/bus/device")
                  ? {
                      device_code: "d".repeat(43),
                      user_code: CODE,
                      verification_uri: secondOrigin + "/bus/approve",
                      expires_in: 600,
                      interval: 5,
                    }
                  : { status: "approved", machine_token: TOKEN },
              ),
          },
          true,
        );
        ctx.service = {
          ...ctx.service,
          cli: () => deps.busBin,
          argv: () => deps.busBin,
        };
        expect(
          await add(
            { address: secondOrigin, name: "second", noOpen: true },
            ctx,
          ),
        ).toBe(0);
        for (const [file, keys] of files) {
          const e = keys.reduce((d, k) => d[k], yaml(read(file)))[secondName];
          expect((e.args ?? e.command).at(-1), file).toBe(secondOrigin);
        }
        expect(
          (
            toml(read(p.codex)).mcp_servers as Record<
              string,
              { args: string[] }
            >
          )[secondName]?.args.at(-1),
        ).toBe(secondOrigin);
      }
      for (let i = 0; i < 2; i++) {
        const result = await installAdapters(deps);
        expect(result.skipped).toEqual([]);
        expect(result.installed).toHaveLength(10);
        for (const h of [
          "codex",
          "opencode",
          "pi",
          "omp",
          "freehand",
          "hermes",
          "openclaw",
          "cyberstrike",
        ] as const)
          expect(machineProxyStatus(h, deps), h).toBe("configured");
        for (const [file, keys] of files) {
          const entries = keys.reduce((d, k) => d[k], yaml(read(file)));
          const entry = entries["open-artifacts"];
          expect(entry, file).toBeDefined();
          if (file === p.agyMcp) {
            for (const key of ["type", "transport", "oauth"])
              expect(entry).not.toHaveProperty(key);
          }
          if (file === hermesFile) {
            expect(lstatSync(hermesFile).isSymbolicLink()).toBe(true);
            expect(yaml(read(dotfile)).mcp_servers["open-artifacts"]).toEqual(
              entry,
            );
          }
          expect(
            Array.isArray(entry.command)
              ? entry.command
              : [entry.command, ...entry.args],
            file,
          ).toEqual([...deps.busBin, "mcp-artifacts", "--instance", origin]);
          expect((entry.env ?? entry.environment).OA_BUS_HOME).toBe(busHome);
          if (enrolled) {
            const second = entries[secondName];
            expect((second.args ?? second.command).slice(-3)).toEqual([
              "mcp-artifacts",
              "--instance",
              secondOrigin,
            ]);
          } else
            expect(entries.secondary.url ?? entries.secondary.serverUrl).toBe(
              other.url,
            );
          const proxyOrigins = Object.values(entries).flatMap((e) => {
            const server = e as { args?: string[]; command?: string[] };
            const argv = server.args ?? server.command;
            return Array.isArray(argv) && argv.at(-3) === "mcp-artifacts"
              ? [argv.at(-1)]
              : [];
          });
          expect(proxyOrigins.sort(), file).toEqual(
            (enrolled ? [origin, secondOrigin] : [origin]).sort(),
          );
          const before = keys.reduce(
            (d, k) => d[k],
            original[files.findIndex(([f]) => f === file)],
          );
          expect(entries.third).toEqual(before.third);
          expect(entries.unrelated).toEqual(before.unrelated);
        }
        const cx = toml(read(p.codex)).mcp_servers as Record<
          string,
          { args?: string[]; url?: string }
        >;
        expect(cx["open-artifacts"]?.args).toEqual([
          ...deps.busBin.slice(1),
          "mcp-artifacts",
          "--instance",
          origin,
        ]);
        if (source === "http")
          expect(cx.second_primary_name?.args).toEqual(
            cx["open-artifacts"]?.args,
          );
        if (enrolled)
          expect(cx[secondName]?.args?.slice(-3)).toEqual([
            "mcp-artifacts",
            "--instance",
            secondOrigin,
          ]);
        else expect(cx.secondary?.url).toBe(other.url);
        expect(cx.third?.url).toBe("https://third.example/mcp");
        expect(
          JSON.parse(read(freehandConfigFile(home))).mcp_servers[
            "open-artifacts"
          ].args,
        ).toEqual(cx["open-artifacts"]?.args);
      }
      if (source.startsWith("enrolled")) {
        const ctx = fakeCtx({
          userHome: home,
          home: busHome,
          env,
          which: deps.which,
          exec: deps.exec,
        });
        ctx.service = {
          ...ctx.service,
          cli: () => deps.busBin,
          argv: () => deps.busBin,
        };
        await doctor(ctx);
        const output = ctx.all().join("\n");
        expect(output).toContain(
          "codex (https://secondary.test): local machine MCP proxy configured",
        );
        expect(output).toContain(
          `Antigravity: ${secondName} uses the local machine MCP proxy for https://secondary.test`,
        );
        expect(output).toContain(
          `Claude Code (second): the ${secondName} entry (user scope) uses the machine MCP proxy`,
        );
        expect(output).not.toContain("ready for third.example");
        expect(output).not.toContain(
          "local machine MCP proxy is missing or edited",
        );
      }
      expect((await uninstallAdapters(deps)).skipped).toEqual([]);
      expect(lstatSync(hermesFile).isSymbolicLink()).toBe(true);
      files.forEach(([file, keys], i) => {
        const entries = keys.reduce((d, k) => d[k], yaml(read(file)));
        expect(entries, file).toEqual(keys.reduce((d, k) => d[k], original[i]));
      });
      expect(toml(read(p.codex))).toEqual(toml(withAlias));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

it.each([
  "mcp_servers:\n",
  "mcp_servers: {alias: {command: /previous/oa-bus, args: [mcp-artifacts, --instance, https://primary.test], timeout: 15}}",
  "mcp_servers: {alias: {url: 'https://primary.test/mcp'}}\n",
])(
  "upgrades a Hermes proxy in place and restores its first configuration (%s)",
  (source) => {
    const home = mkdtempSync(join(tmpdir(), "oa-proxy-upgrade-"));
    try {
      const file = join(home, "config.yaml");
      const record = join(home, "journal.json");
      put(file, source);
      const options = {
        files: [file],
        record,
        format: "hermes" as const,
        origin,
        busBin: ["/old/oa-bus"],
        write: put,
      };
      expect(installPluginProxy(options)).toBe(true);
      const entries = yaml(read(file)).mcp_servers;
      const name = source.includes("alias") ? "alias" : "open-artifacts";
      expect(installPluginProxy(options)).toBe(false);
      expect(installPluginProxy({ ...options, busBin: ["/new/oa-bus"] })).toBe(
        true,
      );
      expect(yaml(read(file)).mcp_servers).toEqual({
        [name]: { ...entries[name], command: "/new/oa-bus" },
      });
      expect(restorePluginProxy(record, "hermes", put)).toBe(true);
      expect(yaml(read(file))).toEqual(yaml(source));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

it.each([undefined, false] as const)(
  "retains user edits across reinstall and uninstall (default name %s)",
  (defaultName) => {
    const home = mkdtempSync(join(tmpdir(), "oa-secondary-edit-"));
    try {
      const file = join(home, "mcp.json");
      put(file, JSON.stringify({ mcpServers: { second: other } }));
      const opts = {
        files: [file],
        record: join(home, "record.json"),
        write: put,
        format: "pi" as const,
        origin: new URL(other.url).origin,
        defaultName,
        busBin: ["oa-bus"],
      };
      expect(installPluginProxy(opts)).toBe(true);
      const edited = JSON.parse(read(file));
      edited.mcpServers.second.timeout = 90;
      put(file, JSON.stringify(edited));
      expect(installPluginProxy(opts)).toBe(false);
      expect(restorePluginProxy(opts.record, opts.format, put)).toBe(false);
      expect(JSON.parse(read(file))).toEqual(edited);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

it.each(["hermes", "flat"] as const)(
  "respects another bus home's %s proxy",
  (format) => {
    const home = mkdtempSync(join(tmpdir(), "oa-proxy-owner-"));
    try {
      const file = join(home, "config.json");
      const options = {
        files: [file],
        format,
        origin,
        busBin: ["oa-bus"],
        write: put,
      };
      const first = {
        ...options,
        record: join(home, "first.json"),
        busHome: "/bus/a",
      };
      const second = {
        ...options,
        record: join(home, "second.json"),
        busHome: "/bus/b",
      };
      expect(installPluginProxy(first)).toBe(true);
      const before = read(file);
      expect(installPluginProxy(second)).toBe(true);
      const map = format === "hermes" ? "mcp_servers" : "mcp";
      const entries = yaml(read(file))[map];
      expect(entries["open-artifacts"]).toEqual(
        yaml(before)[map]["open-artifacts"],
      );
      expect(entries["open-artifacts-2"]).toBeDefined();
      expect(installPluginProxy(second)).toBe(false);
      expect(restorePluginProxy(second.record, format, put)).toBe(true);
      expect(yaml(read(file))).toEqual(yaml(before));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

it("doctor reports private directory, credential modes and per-token revocation for added instances", async () => {
  const home = mkdtempSync(join(tmpdir(), "oa-proxy-doctor-"));
  try {
    const busHome = join(home, "bus");
    const dir = join(busHome, "instances");
    const file = join(dir, "second.json");
    put(
      file,
      JSON.stringify({ name: "second", hub: other.url, machine_token: TOKEN }),
    );
    chmodSync(dir, 0o755);
    const report = async () => {
      const ctx = fakeCtx({
        userHome: home,
        home: busHome,
        which: () => false,
      });
      await doctor(ctx);
      return ctx.all().join("\n");
    };
    expect(await report()).toContain("must have mode 0700");
    chmodSync(dir, 0o700);
    chmodSync(file, 0o400);
    put(
      join(dir, "second.revoked"),
      JSON.stringify({
        token_sha256: createHash("sha256").update(TOKEN).digest("hex"),
      }),
    );
    const output = await report();
    expect(output).toContain("must have mode 0600");
    expect(output).toContain("Instance second's credential is revoked");
    expect(output).not.toContain(TOKEN);
    put(
      join(dir, "second.revoked"),
      JSON.stringify({ token_sha256: "0".repeat(64) }),
    );
    chmodSync(file, 0o600);
    expect(await report()).not.toContain(
      "Instance second's credential is revoked",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("uses the explicit hub when the private machine credential belongs to another instance", async () => {
  const home = mkdtempSync(join(tmpdir(), "oa-hub-mismatch-"));
  try {
    const deps: AdapterDeps = {
      home,
      hub: "wss://secondary.test/api/bus/ws",
      env: {},
      isolated: true,
      busBin: ["oa-bus"],
      assets: { pi: "pi", opencodePlugin: "js" },
      which: (cmd) => cmd === "omp",
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    };
    const machine = join(home, ".oa-bus", "machine.json");
    put(
      machine,
      JSON.stringify({
        hub: origin,
        label: "test",
        machine_token: "oa_machine_" + "1".repeat(32),
      }),
    );
    chmodSync(machine, 0o600);
    const file = join(ompAgentDir(home, {}), "mcp.json");
    put(file, JSON.stringify({ mcpServers: { primary: direct } }));
    expect((await installAdapters(deps)).skipped).toEqual([]);
    expect(JSON.parse(read(paths(deps).ompOrigin))).toEqual({
      origin: "https://secondary.test",
    });
    expect(JSON.parse(read(file)).mcpServers.primary).toEqual(direct);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
