import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as toml } from "smol-toml";
import { expect, it } from "vitest";
import { parse as yaml } from "yaml";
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

const put = (path: string, data: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
};
const origin = "https://primary.test";
const other = { url: "https://secondary.test/mcp" };
const direct = { url: `${origin}/mcp` };
const read = (path: string) => readFileSync(path, "utf8");
it.each(["http", "fresh", "legacy"])(
  "installs all ten harnesses and restores their entries (%s config)",
  async (source) => {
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
      which: () => true,
      exec: async (cmd, args) => {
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
          machine_token: "oa_machine_test",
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
            ? { serverUrl: url }
            : file.includes("opencode") || file.includes("cyberstrike")
              ? { type: "remote", url }
              : { url };
        let primary: Record<string, unknown> = http(direct.url);
        if (
          source === "legacy" &&
          (file === p.agyMcp || file === p.opencodeConfigs[0])
        ) {
          const argv = [
            ...deps.busBin,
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
                secondary: http(other.url),
              },
            ),
          ),
        );
      }
      const original = files.map(([f]) => yaml(read(f)));
      const codex =
        `[mcp_servers.secondary]\nurl = "${other.url}"\n` +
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
      const withAlias =
        source === "http"
          ? codex + `[mcp_servers.second_primary_name]\nurl = "${direct.url}"\n`
          : codex;
      put(p.codex, withAlias);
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
          expect(
            Array.isArray(entry.command)
              ? entry.command
              : [entry.command, ...entry.args],
            file,
          ).toEqual([...deps.busBin, "mcp-artifacts", "--instance", origin]);
          expect((entry.env ?? entry.environment).OA_BUS_HOME).toBe(busHome);
          expect(entries.secondary.url ?? entries.secondary.serverUrl).toBe(
            other.url,
          );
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
        expect(cx.secondary?.url).toBe(other.url);
        expect(
          JSON.parse(read(freehandConfigFile(home))).mcp_servers[
            "open-artifacts"
          ].args,
        ).toEqual(cx["open-artifacts"]?.args);
      }
      expect((await uninstallAdapters(deps)).skipped).toEqual([]);
      files.forEach(([file, keys], i) => {
        const entries = keys.reduce((d, k) => d[k], yaml(read(file)));
        expect(entries["open-artifacts"]).toEqual(
          keys.reduce((d, k) => d[k], original[i])["open-artifacts"],
        );
        expect(entries.secondary.url ?? entries.secondary.serverUrl).toBe(
          other.url,
        );
      });
      expect(toml(read(p.codex))).toEqual(toml(withAlias));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);
