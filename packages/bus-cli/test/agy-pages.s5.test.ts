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
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { daemonSocketPath } from "@oa/bus-adapter-claude-code";
import { jsoncValue } from "@oa/bus-adapter-mcp-json";
import { saveInstance } from "@oa/bus-daemon";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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

// Compile once before taking the lock. Both contenders start in Node without
// racing two cold TypeScript loaders against the test timeout.
async function buildOwnershipProcess(home: string) {
  const outfile = join(home, "agy-ownership.mjs");
  await build({
    entryPoints: [
      fileURLToPath(new URL("./fixtures/agy-ownership.ts", import.meta.url)),
    ],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    mainFields: ["module", "main"],
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  });
  return (busHome: string) =>
    spawn(process.execPath, [outfile, home, busHome], {
      stdio: ["ignore", "ignore", "inherit"],
    });
}

const put = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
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
      command: BIN[0],
      args: [BIN[1], "mcp-artifacts", "--instance", other],
    });
    expect(read(file)).not.toContain(PAT);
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
    const ownershipProcess = await buildOwnershipProcess(h);
    const children: ReturnType<typeof spawn>[] = [];
    const done: Promise<void>[] = [];
    try {
      await withAgyConfigLock(h, async () => {
        for (const bus of [join(h, ".oa-bus"), second]) {
          const child = ownershipProcess(bus);
          children.push(child);
          done.push(
            once(child, "exit").then(([code]) => {
              expect(code).toBe(0);
            }),
          );
        }
        // The parent holds its ticket until both children queue. Check that
        // state directly, even where directory watches are unavailable.
        const queued = vi.waitFor(
          () => {
            const tickets = readdirSync(h).filter((f) =>
              f.startsWith(".oa-bus-agy-ticket."),
            );
            expect(tickets).toHaveLength(3);
          },
          { timeout: 15_000 },
        );
        // An early exit means an uninstall bypassed the held lock.
        await Promise.race([
          queued,
          ...done.map((p) =>
            p.then(() => {
              throw Error("uninstall escaped the config lock");
            }),
          ),
        ]);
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

  it("migrates user-edited legacy proxies preserving edits, and reports unmigratable entries as left (#3393)", async () => {
    const { createHash } = await import("node:crypto");

    // 1. User added `timeout` to an installer-created `--token-file` proxy:
    // digest no longer matches `createdDigest`, yet install preserves `timeout`
    // and migrates it to direct HTTP instead of leaving it stuck in `pending`.
    const s1 = setup();
    const patFile = join(s1.h, ".open-artifacts/pats", encodeURIComponent(HUB));
    const untouchedEntry = {
      command: BIN[0],
      args: [...PROXY_ARGS.slice(0, -2), "--token-file", patFile],
    };
    const untouchedDigest = createHash("sha256")
      .update(JSON.stringify(untouchedEntry))
      .digest("hex");
    const editedEntry = { ...untouchedEntry, timeout: 120_000 };
    put(
      s1.moved,
      `${JSON.stringify({ entries: [{ name: "open-artifacts", origin: HUB, original: null, createdDigest: untouchedDigest }] }, null, 2)}\n`,
    );
    put(
      s1.file,
      `{\n  "mcpServers": {\n    "open-artifacts": ${JSON.stringify(editedEntry)}\n  }\n}\n`,
    );
    expect(agyPagesState(agyEntryIo(s1.deps), agyTargets(s1.deps))).toEqual([
      { state: "pending", name: "open-artifacts", origin: HUB },
    ]);
    const r1 = await installAdapters(s1.deps);
    expect(r1.notes.join("\n")).toContain("connects directly");
    expect(entry(read(s1.file))).toEqual({
      timeout: 120_000,
      serverUrl: `${HUB}/mcp`,
    });
    expect(existsSync(s1.moved)).toBe(false);
    expect(agyPagesState(agyEntryIo(s1.deps), agyTargets(s1.deps))).toEqual([
      { state: "linked", name: "open-artifacts", origin: HUB },
    ]);
    // Repeating install is a no-op; uninstall preserves the user-edited entry.
    const beforeSecond = read(s1.file);
    await installAdapters(s1.deps);
    expect(read(s1.file)).toBe(beforeSecond);
    await uninstallAdapters(s1.deps);
    expect(entry(read(s1.file))).toEqual({
      timeout: 120_000,
      serverUrl: `${HUB}/mcp`,
    });

    // 2. User added `timeout` to a swapped user PAT proxy after 0.285.0 install:
    // install restores the PAT entry AND preserves the custom `timeout`.
    const s2 = setup();
    const mine = `{
      "disabled": false,
      "headers": {
        "Authorization": "Bearer {{oa-bus:pages-token}}"
      },
      "serverUrl": "${HUB}/mcp"
    }`;
    put(
      s2.moved,
      `${JSON.stringify({ entries: [{ name: "open-artifacts", origin: HUB, original: mine }] }, null, 2)}\n`,
    );
    put(
      s2.file,
      `{\n  "mcpServers": {\n    "open-artifacts": ${JSON.stringify({
        disabled: false,
        timeout: 90_000,
        command: BIN[0],
        args: PROXY_ARGS,
        env: { [AGY_TOKEN_ENV]: PAT },
      })}\n  }\n}\n`,
    );
    await installAdapters(s2.deps);
    expect(entry(read(s2.file))).toEqual({
      disabled: false,
      headers: { Authorization: `Bearer ${PAT}` },
      serverUrl: `${HUB}/mcp`,
      timeout: 90_000,
    });
    expect(agyPagesState(agyEntryIo(s2.deps), agyTargets(s2.deps))).toEqual([
      { state: "linked", name: "open-artifacts", origin: HUB },
    ]);

    // 2b. 0.285.0 swapped user PAT entry with hand-edited `headers`:
    // do not migrate or risk dropping sign-in; leave byte-for-byte untouched
    // (working via the compat passthrough) and have doctor + install report `left`.
    const s2b = setup();
    const releasedOriginal = `{
      "headers": {
        "Authorization": "Bearer {{oa-bus:pages-token}}"
      },
      "serverUrl": "${HUB}/mcp"
    }`;
    put(
      s2b.moved,
      `${JSON.stringify({ entries: [{ name: "open-artifacts", origin: HUB, original: releasedOriginal }] }, null, 2)}\n`,
    );
    const customHeadersEntry = {
      command: BIN[0],
      args: PROXY_ARGS,
      env: { [AGY_TOKEN_ENV]: PAT },
      headers: { "X-Fixture-Label": "fixture-1" },
    };
    put(
      s2b.file,
      `{\n  "mcpServers": {\n    "open-artifacts": ${JSON.stringify(customHeadersEntry)}\n  }\n}\n`,
    );
    expect(agyPagesState(agyEntryIo(s2b.deps), agyTargets(s2b.deps))).toEqual([
      {
        state: "left",
        name: "open-artifacts",
        note: expect.stringContaining("custom headers"),
      },
    ]);
    const r2b = await installAdapters(s2b.deps);
    expect(r2b.notes.join("\n")).toContain("custom headers");
    expect(entry(read(s2b.file))).toEqual(customHeadersEntry);
    expect(agyPagesState(agyEntryIo(s2b.deps), agyTargets(s2b.deps))).toEqual([
      {
        state: "left",
        name: "open-artifacts",
        note: expect.stringContaining("custom headers"),
      },
    ]);

    // 3. Unmigratable legacy proxy (custom non-OA env vars): doctor and install
    // both report `left` with an actionable recovery note instead of looping on `pending`.
    const s3 = setup();
    put(
      s3.file,
      `{\n  "mcpServers": {\n    "open-artifacts": ${JSON.stringify({
        command: BIN[0],
        args: [...PROXY_ARGS.slice(0, -2), "--token-file", patFile],
        env: { CUSTOM_FOO: "bar" },
      })}\n  }\n}\n`,
    );
    const st3 = agyPagesState(agyEntryIo(s3.deps), agyTargets(s3.deps));
    expect(st3).toEqual([
      {
        state: "left",
        name: "open-artifacts",
        note: expect.stringContaining("CUSTOM_FOO"),
      },
    ]);
    const r3 = await installAdapters(s3.deps);
    expect(r3.notes.join("\n")).toContain("CUSTOM_FOO");
    expect(entry(read(s3.file)).env).toEqual({ CUSTOM_FOO: "bar" });

    // 4. Legacy `--token-env` proxy whose OA_PAGES_TOKEN was deleted: doctor
    // reports `left` with recovery instructions, never `pending`.
    const s4 = setup();
    put(
      s4.moved,
      `${JSON.stringify({ entries: [{ name: "open-artifacts", origin: HUB, original: mine }] }, null, 2)}\n`,
    );
    put(
      s4.file,
      `{\n  "mcpServers": {\n    "open-artifacts": ${JSON.stringify({
        command: BIN[0],
        args: PROXY_ARGS,
      })}\n  }\n}\n`,
    );
    expect(agyPagesState(agyEntryIo(s4.deps), agyTargets(s4.deps))).toEqual([
      {
        state: "left",
        name: "open-artifacts",
        note: expect.stringContaining(`${AGY_TOKEN_ENV} is gone`),
      },
    ]);
  });

  describe("binary-only upgrade compatibility for 0.285.0 agy proxy entries (#3393)", () => {
    const cliRoot = fileURLToPath(new URL("..", import.meta.url));
    let bundleDir = "";
    let bundleFile = "";

    beforeAll(async () => {
      bundleDir = mkdtempSync(join(tmpdir(), "ob-agy-compat-bin-"));
      bundleFile = join(bundleDir, "cli.mjs");
      await build({
        entryPoints: [join(cliRoot, "src/cli.ts")],
        outfile: bundleFile,
        bundle: true,
        platform: "node",
        target: "node22",
        format: "esm",
        mainFields: ["module", "main"],
        banner: {
          js: [
            'import { createRequire as __obCreateRequire } from "node:module";',
            "const require = __obCreateRequire(import.meta.url);",
          ].join("\n"),
        },
        alias: {
          "@oa/shared/harness-skills": join(
            cliRoot,
            "../shared/src/harness-skills.ts",
          ),
          "@oa/shared/secrets": join(cliRoot, "../shared/src/secrets.ts"),
        },
        define: { __OA_BUS_VERSION__: JSON.stringify("0.0.0-test") },
        external: ["bufferutil", "utf-8-validate"],
        legalComments: "none",
        logLevel: "silent",
      });
    }, 30_000);

    afterAll(() => {
      if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
    });

    async function runCompatHandshake(
      args: string[],
      env: Record<string, string>,
    ) {
      const child = spawn(process.execPath, [bundleFile, ...args], {
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      const rl = createInterface({ input: child.stdout });
      const lines: string[] = [];
      const waiters: Array<(line: string) => void> = [];
      rl.on("line", (line) => {
        const w = waiters.shift();
        if (w) w(line);
        else lines.push(line);
      });
      const nextMsg = () =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const onExit = (code: number | null) =>
            reject(
              new Error(`proxy exited early with code ${code}: ${stderr}`),
            );
          if (lines.length > 0) {
            resolve(JSON.parse(lines.shift() as string));
            return;
          }
          child.once("exit", onExit);
          waiters.push((line) => {
            child.off("exit", onExit);
            resolve(JSON.parse(line));
          });
        });

      const send = (msg: Record<string, unknown>) => {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      };

      try {
        send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "agy", version: "1.0.0" },
          },
        });
        const initRes = await nextMsg();
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        const listRes = await nextMsg();
        const convId = "11111111-2222-4333-8444-555555555555";
        send({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "publish_artifact",
            arguments: { title: "compat" },
            _meta: { "antigravity.google/conversation_id": convId },
          },
        });
        const callRes = await nextMsg();
        child.stdin.end();
        const [code] = (await once(child, "exit")) as [number | null];
        return { initRes, listRes, callRes, code, stderr, convId };
      } finally {
        rl.close();
        if (child.exitCode === null) child.kill();
      }
    }

    it("keeps main and named 0.285.0 proxy invocations working before reinstall, forwarding native _meta with zero daemon IPC", async () => {
      const seen: Array<{
        method: string;
        auth: string | undefined;
        proof: string | undefined;
        meta: unknown;
      }> = [];
      const srv = createHttpServer((req, res) => {
        let body = "";
        req.on("data", (c) => {
          body += String(c);
        });
        req.on("end", () => {
          const rpc = JSON.parse(body) as {
            id: number;
            method: string;
            params?: { _meta?: unknown };
          };
          seen.push({
            method: rpc.method,
            auth: req.headers.authorization,
            proof: req.headers["x-oa-bus-link-proof"] as string | undefined,
            meta: rpc.params?._meta,
          });
          const result =
            rpc.method === "initialize"
              ? {
                  protocolVersion: "2025-06-18",
                  capabilities: { tools: {} },
                  serverInfo: { name: "oa-fixture", version: "1.0.0" },
                  instructions: "fixture-instructions",
                }
              : rpc.method === "tools/list"
                ? {
                    tools: [
                      {
                        name: "publish_artifact",
                        inputSchema: { type: "object" },
                      },
                    ],
                  }
                : { content: [{ type: "text", text: "published" }] };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        });
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      const { port } = srv.address() as { port: number };
      const origin = `http://127.0.0.1:${port}`;

      // Fake daemon socket: prove the compatibility forwarder makes 0 daemon IPC calls.
      const busHome = mkdtempSync(join(tmpdir(), "ob-agy-compat-h-"));
      const sockPath = daemonSocketPath(busHome);
      mkdirSync(dirname(sockPath), { recursive: true, mode: 0o700 });
      let daemonConns = 0;
      const fakeDaemon = createNetServer((s) => {
        daemonConns++;
        s.end();
      });
      await new Promise<void>((r) => fakeDaemon.listen(sockPath, r));

      const patFile = join(busHome, "pat.txt");
      writeFileSync(patFile, `${PAT}\n`, { mode: 0o600 });

      try {
        // 1. Main instance 0.285.0 command (--token-env OA_PAGES_TOKEN)
        const mainRun = await runCompatHandshake(
          [
            "mcp-proxy",
            "--instance",
            origin,
            "--for",
            "antigravity",
            "--token-env",
            AGY_TOKEN_ENV,
          ],
          { OA_BUS_HOME: busHome, [AGY_TOKEN_ENV]: PAT },
        );
        expect(mainRun.code).toBe(0);
        expect(
          (mainRun.initRes.result as { instructions?: string }).instructions,
        ).toBe("fixture-instructions");
        expect(
          (mainRun.listRes.result as { tools: Array<{ name: string }> }).tools,
        ).toEqual([expect.objectContaining({ name: "publish_artifact" })]);
        expect(mainRun.callRes.result).toEqual({
          content: [{ type: "text", text: "published" }],
        });

        // 2. Added instance 0.285.0 command (--name mit-ai --token-file <pat>)
        const namedRun = await runCompatHandshake(
          [
            "mcp-proxy",
            "--instance",
            origin,
            "--for",
            "antigravity",
            "--name",
            "mit-ai",
            "--token-file",
            patFile,
          ],
          { OA_BUS_HOME: busHome },
        );
        expect(namedRun.code).toBe(0);
        expect(
          (namedRun.listRes.result as { tools: Array<{ name: string }> }).tools,
        ).toEqual([expect.objectContaining({ name: "publish_artifact" })]);
        expect(namedRun.callRes.result).toEqual({
          content: [{ type: "text", text: "published" }],
        });

        // Both runs sent Authorization, forwarded native _meta, sent zero link proofs,
        // and never dialed the daemon socket.
        const calls = seen.filter((s) => s.method === "tools/call");
        expect(calls).toHaveLength(2);
        for (const c of calls) {
          expect(c.auth).toBe(`Bearer ${PAT}`);
          expect(c.proof).toBeUndefined();
          expect(c.meta).toEqual({
            "antigravity.google/conversation_id": mainRun.convId,
          });
        }
        expect(daemonConns).toBe(0);
      } finally {
        fakeDaemon.close();
        srv.close();
        rmSync(busHome, { recursive: true, force: true });
      }
    });

    it("parses legacy --for antigravity with optional --name and rejects --name on other harnesses", () => {
      expect(
        parse([
          "mcp-proxy",
          "--instance",
          MIT,
          "--for",
          "antigravity",
          "--name",
          "mit-ai",
          "--token-env",
          AGY_TOKEN_ENV,
        ]),
      ).toMatchObject({
        cmd: "mcp-proxy",
        hub: MIT,
        for: "antigravity",
        name: "mit-ai",
        tokenEnv: AGY_TOKEN_ENV,
      });
      expect(() =>
        parse(["mcp-proxy", "--instance", MIT, "--name", "mit-ai"]),
      ).toThrow(/--name needs --for antigravity/);
      expect(() =>
        parse([
          "mcp-proxy",
          "--instance",
          MIT,
          "--for",
          "codex",
          "--name",
          "mit-ai",
        ]),
      ).toThrow(/--name needs --for antigravity/);
    });
  });
});
