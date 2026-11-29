// agy native MCP config (#3393): `oa-bus install` creates direct native HTTP
// `{ serverUrl }` entries for Antigravity, leaves user-configured direct HTTP
// entries alone, migrates legacy `mcp-proxy --for antigravity` entries back to
// direct HTTP on upgrade, and uninstall removes only entries the installer created.
// A fake agy on PATH (deps.which) and a scratch HOME only: no real agy runs.
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { daemonSocketPath } from "@oa/bus-adapter-claude-code";
import { jsoncValue } from "@oa/bus-adapter-mcp-json";
import { saveInstance } from "@oa/bus-daemon";
import { describe, expect, it } from "vitest";
import { parse } from "../src/index.ts";
import {
  type AdapterDeps,
  agyEntryIo,
  agyTargets,
  installAdapters,
  uninstallAdapters,
} from "../src/steps/adapters.ts";
import { withAgyConfigLock } from "../src/steps/agy-config-lock.ts";
import {
  AGY_TOKEN_ENV,
  agyPagesState,
  installAgyEntries,
} from "../src/steps/agy-proof.ts";
import { TOKEN } from "./fake.ts";

const HUB = "https://artifacts.example.com";
const MIT = "https://mit-ai.example.com";
const PAT = `oa_pat_${"b".repeat(40)}`;
const BIN = ["/opt/node/bin/node", "/h/.oa-bus/bin/oa-bus.js"];

function setup(opts: { env?: Record<string, string>; busHome?: string } = {}) {
  const h = mkdtempSync(join(tmpdir(), "ob-agy5-"));
  const deps: AdapterDeps = {
    home: h,
    env: opts.env ?? {},
    busBin: BIN,
    hub: HUB,
    ...(opts.busHome ? { busHome: opts.busHome } : {}),
    assets: { pi: "PI_ASSET", opencodePlugin: "PLUGIN_JS" },
    which: (cmd) => cmd === "agy" || cmd === "node",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  };
  return {
    h,
    deps,
    file: join(h, ".gemini/config/mcp_config.json"),
    moved: join(opts.busHome ?? join(h, ".oa-bus"), "agy-pages-entries.json"),
  };
}

function ownershipProcess(...args: string[]) {
  return spawn(
    process.execPath,
    [
      fileURLToPath(
        new URL("../node_modules/jiti/lib/jiti-cli.mjs", import.meta.url),
      ),
      fileURLToPath(new URL("./fixtures/agy-ownership.ts", import.meta.url)),
      ...args,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
}

const put = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};
const read = (path: string) => readFileSync(path, "utf8");
const entry = (text: string, name = "open-artifacts") =>
  jsoncValue(text.replace(/^﻿/, ""), ["mcpServers", name]) as Record<
    string,
    unknown
  >;

// What `agy mcp add --header "Authorization: Bearer …" open-artifacts <url>`
// writes (agy 1.5.17), plus a comment and another server of the user's.
const THEIRS = (
  url = `${HUB}/mcp`,
  headers = `"Authorization": "Bearer ${PAT}"`,
) => `{
  // mine
  "mcpServers": {
    "fs": { "command": "npx", "args": ["-y", "server-fs", "/work"] },
    "open-artifacts": {
      "disabled": false,
      "headers": {
        ${headers}
      },
      "serverUrl": "${url}"
    }
  }
}
`;

const PROXY_ARGS = [
  BIN[1],
  "mcp-proxy",
  "--instance",
  HUB,
  "--for",
  "antigravity",
  "--token-env",
  AGY_TOKEN_ENV,
];

describe("Antigravity pages entry (agy S5)", () => {
  it("grants exactly the routine tools for generated aliases and preserves existing permissions", async () => {
    const { h, deps, file } = setup();
    const settings = join(h, ".gemini/antigravity-cli/settings.json");
    const manual = "mcp(open-artifacts-2/get_artifact)";
    put(
      settings,
      JSON.stringify({ permissions: { allow: [manual], ask: ["keep"] } }),
    );
    put(file, '{"mcpServers":{"open-artifacts":{"command":"foreign"}}}');
    saveInstance(
      {
        name: "staging",
        hub: "https://staging.example.org",
        machine_id: "",
        label: "s",
        machine_token: TOKEN,
      },
      join(h, ".oa-bus"),
    );
    await installAdapters(deps);
    await installAdapters(deps);
    const permissions = () => JSON.parse(read(settings)).permissions;
    const tools =
      "publish_artifact add_comment get_artifact list_artifacts search_artifacts list_versions list_comments edit_comment resolve_comment withdraw_ask get_comment_picture create_upload artifact_data_get artifact_data_list artifact_data_query artifact_data_set artifact_data_update artifact_data_delete bus_role_propose list_spaces".split(
        " ",
      );
    expect(
      permissions()
        .allow.filter((r: string) => r.startsWith("mcp(open-artifacts"))
        .sort(),
    ).toEqual(
      ["open-artifacts-2", "open-artifacts-staging"]
        .flatMap((name) => tools.map((tool) => `mcp(${name}/${tool})`))
        .sort(),
    );
    await uninstallAdapters(deps);
    expect(permissions()).toEqual({ allow: [manual], ask: ["keep"] });
  });

  it("never binds a slug-only PAT to either colliding install target", async () => {
    const { deps, h, file } = setup();
    const other = "https://artifacts-example.com";
    saveInstance(
      {
        name: "other",
        hub: other,
        machine_id: "",
        label: "m",
        machine_token: TOKEN,
      },
      join(h, ".oa-bus"),
    );
    put(join(h, ".open-artifacts/artifacts-example-com-pat-token"), PAT);
    const r = await installAdapters(deps);
    expect(entry(read(file))).toEqual({ serverUrl: `${HUB}/mcp` });
    expect(entry(read(file), "open-artifacts-other")).toEqual({
      serverUrl: `${other}/mcp`,
    });
    expect(r.notes.join("\n")).not.toContain(PAT);
    const before = read(file);
    put(
      join(h, ".open-artifacts/pats", encodeURIComponent(other)),
      "dummy-other-credential",
    );
    await installAdapters(deps);
    expect(read(file)).toBe(before);
    await uninstallAdapters(deps);
    expect(entry(read(file))).toBeUndefined();
  });
  it("keeps a user comment inside a generated native entry", async () => {
    const { deps, file } = setup();
    await installAdapters(deps);
    put(
      file,
      read(file).replace('"serverUrl"', '/* keep my note */ "serverUrl"'),
    );
    await installAdapters(deps);
    await uninstallAdapters(deps);
    expect(read(file)).toContain("/* keep my note */");
    expect(entry(read(file))).toEqual({ serverUrl: `${HUB}/mcp` });
  });

  it("revokes shared grants when one home finds the alias repointed", async () => {
    const { deps, h, file } = setup();
    const settings = join(h, ".gemini/antigravity-cli/settings.json");
    const manual = "mcp(open-artifacts/get_artifact)";
    put(settings, JSON.stringify({ permissions: { allow: [manual] } }));
    await installAdapters(deps);
    await installAdapters({ ...deps, busHome: join(h, "second-bus") });
    put(file, read(file).replace(HUB, "https://replacement.example.org"));
    await installAdapters(deps);
    const allow: string[] = JSON.parse(read(settings)).permissions.allow;
    expect(allow.filter((r) => r.startsWith("mcp(open-artifacts/"))).toEqual([
      manual,
    ]);
    expect(
      allow.filter((r) => r.startsWith("mcp(open-artifacts-2/")),
    ).toHaveLength(20);
  });

  it.each([true, false])(
    "removes the shared native entry only on last uninstall (creator first: %s)",
    async (creatorFirst) => {
      const { deps, file, h } = setup();
      const other = { ...deps, busHome: join(h, "second-bus") };
      await installAdapters(deps);
      await installAdapters(other);
      const settings = join(h, ".gemini/antigravity-cli/settings.json");
      const grant = "mcp(open-artifacts/publish_artifact)";
      await uninstallAdapters(creatorFirst ? deps : other);
      expect(read(settings)).toContain(grant);
      expect(entry(read(file))).toEqual({ serverUrl: `${HUB}/mcp` });
      await uninstallAdapters(creatorFirst ? other : deps);
      expect(read(settings)).not.toContain(grant);
      // Last uninstall may remove the empty config file.
      expect(existsSync(file) ? entry(read(file)) : undefined).toBeUndefined();
    },
  );

  it("recovers when the creator stops immediately after publishing the native entry", async () => {
    const { deps, file, h } = setup();
    const io = agyEntryIo(deps);
    put(file, '{"mcpServers":{}}');
    expect(() =>
      installAgyEntries(
        {
          ...io,
          write(text) {
            io.write(text);
            throw Error("interrupted");
          },
        },
        [{ origin: HUB }],
      ),
    ).toThrow("interrupted");
    const second = { ...deps, busHome: join(h, "second-bus") };
    await installAdapters(second);
    await installAdapters(deps);
    await uninstallAdapters(deps);
    expect(entry(read(file))).toEqual({ serverUrl: `${HUB}/mcp` });
    await uninstallAdapters(second);
    expect(entry(read(file))).toBeUndefined();
  });

  it("recovers a ticket left by a process that exits inside the config lock", async () => {
    const { deps, h, file } = setup();
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./fixtures/agy-lock-exit.ts", import.meta.url)),
        h,
      ],
      { stdio: "inherit" },
    );
    expect((await once(child, "exit"))[0]).toBe(42);
    await installAdapters(deps);
    expect(entry(read(file))).toEqual({ serverUrl: `${HUB}/mcp` });
    expect(
      readdirSync(h).some((f) => f.startsWith(".oa-bus-agy-ticket.")),
    ).toBe(false);
  });

  it("serializes two uninstall processes that are both ready to remove the same native entry", async () => {
    const { deps, h, file } = setup();
    const second = join(h, "second-bus");
    await installAdapters(deps);
    await installAdapters({ ...deps, busHome: second });
    const children: ReturnType<typeof spawn>[] = [];
    const done: Promise<void>[] = [];
    try {
      await withAgyConfigLock(h, async () => {
        const watcher = watch(h);
        try {
          const queued = new Promise<void>((resolve, reject) => {
            watcher.once("error", reject);
            watcher.on("change", () => {
              if (
                readdirSync(h).filter((f) =>
                  f.startsWith(".oa-bus-agy-ticket."),
                ).length === 3
              )
                resolve();
            });
          });
          for (const bus of [join(h, ".oa-bus"), second]) {
            const child = ownershipProcess(h, bus);
            children.push(child);
            done.push(
              once(child, "exit").then(([code]) => {
                expect(code).toBe(0);
              }),
            );
          }
          // An early exit means an uninstall bypassed the held lock.
          await Promise.race([
            queued,
            ...done.map((p) =>
              p.then(() => {
                throw Error("uninstall escaped the config lock");
              }),
            ),
          ]);
        } finally {
          watcher.close();
        }
      });
      await Promise.all(done);
      expect(existsSync(file) ? entry(read(file)) : undefined).toBeUndefined();
      expect(existsSync(`${file}.oa-bus-claims`)).toBe(false);
    } finally {
      for (const child of children) child.kill();
      await Promise.allSettled(done);
    }
  }, 20_000);

  it("installs a direct native entry on a fresh machine even when a PAT file exists, and removes it on uninstall", async () => {
    const { deps, file, h } = setup();
    put(join(h, ".open-artifacts/pats", encodeURIComponent(HUB)), PAT);
    await installAdapters(deps);
    const config = read(file);
    expect(entry(config)).toEqual({ serverUrl: `${HUB}/mcp` });
    await installAdapters(deps);
    expect(read(file)).toBe(config);
    await uninstallAdapters(deps);
    expect(entry(read(file))).toBeUndefined();
  });

  it("keeps an occupied name and preserves user edits to a generated native entry", async () => {
    const { deps, file } = setup();
    const other = { command: "mine", args: [] };
    put(file, JSON.stringify({ mcpServers: { "open-artifacts": other } }));
    await installAdapters(deps);
    const config = JSON.parse(read(file));
    expect(config.mcpServers["open-artifacts"]).toEqual(other);
    const generated = config.mcpServers["open-artifacts-2"];
    expect(generated).toEqual({ serverUrl: `${HUB}/mcp` });
    generated.disabled = true;
    put(file, JSON.stringify(config));
    await installAdapters({ ...deps, busBin: ["/new/node", "/new/cli"] });
    await uninstallAdapters(deps);
    expect(entry(read(file), "open-artifacts-2")).toEqual(generated);
    expect(entry(read(file))).toEqual(other);
  });

  it("is left alone when agy is absent", async () => {
    const { deps, file } = setup({ env: {} });
    put(file, THEIRS());
    await installAdapters({ ...deps, which: () => false });
    expect(read(file)).toBe(THEIRS());
  });

  it("leaves direct HTTP PAT entries intact without wrapping in a proxy, and doctor reports them linked (#3393)", async () => {
    const { deps, file, moved } = setup();
    put(file, THEIRS());
    const r = await installAdapters(deps);
    expect(r.installed).toContain("antigravity");
    const text = read(file);
    expect(entry(text)).toEqual(entry(THEIRS()));
    expect(text).toContain("// mine");
    expect(entry(text, "fs")).toEqual({
      command: "npx",
      args: ["-y", "server-fs", "/work"],
    });
    expect(existsSync(moved)).toBe(false);
    expect(agyPagesState(agyEntryIo(deps), agyTargets(deps))).toEqual([
      { state: "linked", name: "open-artifacts", origin: HUB },
    ]);
    await uninstallAdapters(deps);
    expect(read(file)).toBe(THEIRS());
  });

  it("preserves existing native OAuth entries even with a PAT available", async () => {
    const { deps, file, h } = setup();
    const original = THEIRS(`${HUB}/mcp`, "");
    put(file, original);
    put(join(h, ".open-artifacts/pats", encodeURIComponent(HUB)), PAT);
    await installAdapters(deps);
    expect(
      read(join(h, ".gemini/antigravity-cli/settings.json")),
    ).not.toContain("mcp(open-artifacts/");
    expect(entry(read(file))).toEqual(entry(original));
    await uninstallAdapters(deps);
    expect(read(file)).toBe(original);
  });

  it("leaves an entry with other headers, another address, or turned off", async () => {
    for (const text of [
      THEIRS(`${HUB}/mcp`, `"Authorization": "Bearer ${PAT}", "X-Other": "1"`),
      THEIRS("https://elsewhere.example.com/mcp"),
      THEIRS().replace('"disabled": false', '"disabled": true'),
    ]) {
      const { deps, file } = setup();
      put(file, text);
      await installAdapters(deps);
      expect(entry(read(file))).toEqual(entry(text));
    }
  });

  it("migrates legacy mcp-proxy --for antigravity entries back to direct HTTP on install (#3393)", async () => {
    const { deps, file, moved } = setup();
    // 1. Legacy swapped user entry (token in OA_PAGES_TOKEN, original saved with TOKEN_MARK).
    const mine = `{
      "disabled": false,
      "headers": {
        "Authorization": "Bearer {{oa-bus:pages-token}}"
      },
      "serverUrl": "${HUB}/mcp"
    }`;
    put(
      moved,
      `${JSON.stringify({ entries: [{ name: "open-artifacts", origin: HUB, original: mine }] }, null, 2)}\n`,
    );
    put(
      file,
      `{\n  // mine\n  "mcpServers": {\n    "open-artifacts": ${JSON.stringify({
        disabled: false,
        command: BIN[0],
        args: PROXY_ARGS,
        env: { [AGY_TOKEN_ENV]: PAT },
      })}\n  }\n}\n`,
    );
    expect(agyPagesState(agyEntryIo(deps), agyTargets(deps))).toEqual([
      { state: "pending", name: "open-artifacts", origin: HUB },
    ]);
    const r = await installAdapters(deps);
    expect(r.notes.join("\n")).toContain("connects directly");
    expect(entry(read(file))).toEqual({
      disabled: false,
      headers: { Authorization: `Bearer ${PAT}` },
      serverUrl: `${HUB}/mcp`,
    });
    expect(read(file)).toContain("// mine");
    expect(existsSync(moved)).toBe(false);
    expect(agyPagesState(agyEntryIo(deps), agyTargets(deps))).toEqual([
      { state: "linked", name: "open-artifacts", origin: HUB },
    ]);

    // 2. Legacy installer-created --token-file proxy converts to direct native HTTP.
    const s2 = setup();
    const legacyEntry = {
      command: BIN[0],
      args: [
        ...PROXY_ARGS.slice(0, -2),
        "--token-file",
        join(s2.h, ".open-artifacts/pats", encodeURIComponent(HUB)),
      ],
    };
    const legacyRaw = JSON.stringify(legacyEntry);
    const { createHash } = await import("node:crypto");
    const legacyDigest = createHash("sha256").update(legacyRaw).digest("hex");
    put(
      s2.moved,
      `${JSON.stringify({ entries: [{ name: "open-artifacts", origin: HUB, original: null, createdDigest: legacyDigest }] }, null, 2)}\n`,
    );
    put(
      s2.file,
      `{\n  "mcpServers": {\n    "open-artifacts": ${legacyRaw}\n  }\n}\n`,
    );
    expect(agyPagesState(agyEntryIo(s2.deps), agyTargets(s2.deps))).toEqual([
      { state: "pending", name: "open-artifacts", origin: HUB },
    ]);
    await installAdapters(s2.deps);
    expect(entry(read(s2.file))).toEqual({ serverUrl: `${HUB}/mcp` });
    expect(agyPagesState(agyEntryIo(s2.deps), agyTargets(s2.deps))).toEqual([
      { state: "linked", name: "open-artifacts", origin: HUB },
    ]);
    await uninstallAdapters(s2.deps);
    expect(entry(read(s2.file))).toBeUndefined();
  });

  it("leaves another bus's legacy proxy entry alone and reports it in doctor", async () => {
    const other = mkdtempSync(join(tmpdir(), "ob-agy5-other-"));
    const theirs = (home: string) =>
      `{\n  "mcpServers": {\n    "open-artifacts": ${JSON.stringify({
        command: BIN[0],
        args: PROXY_ARGS,
        env: { [AGY_TOKEN_ENV]: PAT, OA_BUS_HOME: home },
      })}\n  }\n}\n`;
    put(daemonSocketPath(other), "");
    const a = setup();
    put(a.file, theirs(other));
    const r = await installAdapters(a.deps);
    expect(entry(read(a.file)).env).toMatchObject({ OA_BUS_HOME: other });
    expect(r.notes.join("\n")).toContain(`belongs to the bus at ${other}`);
    expect(agyPagesState(agyEntryIo(a.deps), agyTargets(a.deps))).toEqual([
      {
        state: "left",
        name: "open-artifacts",
        note: expect.stringContaining(`belongs to the bus at ${other}`),
      },
    ]);
  });

  it("refuses removed mcp-proxy --for antigravity and --name flags (#3393)", () => {
    expect(() =>
      parse([
        "mcp-proxy",
        "--instance",
        MIT,
        "--for",
        "antigravity",
        "--token-env",
        AGY_TOKEN_ENV,
      ]),
    ).toThrow(/opencode or codex/);
    expect(() =>
      parse(["mcp-proxy", "--instance", MIT, "--name", "mit-ai"]),
    ).toThrow(/--name does not apply/);
  });
});
