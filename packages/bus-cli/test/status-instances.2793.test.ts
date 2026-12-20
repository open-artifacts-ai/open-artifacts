// #2793 S6: `oa-bus status` lists the instances and the folder map when there
// are two or more; with one, the output is exactly what it was.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  foldersFile,
  NO_INSTANCE,
  saveInstance,
  writeFolders,
} from "@oa/bus-daemon";
import { describe, expect, it, vi } from "vitest";
import { instanceBlocks, status as statusCmd } from "../src/commands/status.ts";
import { cols } from "../src/copy.ts";
import { fakeCtx, HUB, LABEL, NS, status, TOKEN } from "./fake.ts";

const OTHER = `oa_machine_${"b".repeat(28)}7f3a`;

function ctxWith(
  st: Parameters<typeof status>[0] = {},
  second = false,
  style = { color: "none", dark: true, utf8: true } as const,
) {
  const ctx = fakeCtx({ style, status: vi.fn(async () => status(st)) });
  mkdirSync(ctx.home, { recursive: true });
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({
      hub: HUB,
      machine_id: "m",
      label: LABEL,
      machine_token: TOKEN,
    }),
    { mode: 0o600 },
  );
  if (second) {
    saveInstance(
      {
        name: "work",
        hub: "https://work.example.com",
        machine_id: "",
        label: "l",
        machine_token: OTHER,
      },
      ctx.home,
    );
    writeFolders(
      { map: { "/code/work": "work", "/code/main": "main" }, no: {}, seen: {} },
      ctx.home,
    );
  }
  return ctx;
}

describe("status: instances (#2793 S6, #3328 S1)", () => {
  it("one instance: compact default screen with ✓ host", async () => {
    const ctx = ctxWith();
    expect(await statusCmd(ctx)).toBe(0);
    const text = ctx.all().join("\n");
    expect(text).not.toContain("Instances");
    expect(text).not.toContain("Folders");
    expect(ctx.all()).toEqual([
      "oa-bus 0.1.0 · ● working · this MacBook",
      "  ✓ bus.example.com",
      "",
      "Agents  0 named · this project",
      "",
      "More: --agents · --messages · --instances · --json",
      "      https://bus.example.com/settings/agents",
    ]);
  });

  it("two instances: default screen shows ✓/✗ per host; instanceBlocks keeps full table", async () => {
    const rows = [
      { name: "main", link: "connected" as const, revoked: false, agents: 2 },
      { name: "work", link: "connected" as const, revoked: true, agents: 0 },
    ];
    const ctx = ctxWith({ instances: rows }, true);
    expect(await statusCmd(ctx)).toBe(1);
    expect(ctx.out().slice(0, 3)).toEqual([
      "oa-bus 0.1.0 · ▲ degraded · this MacBook",
      "  ✓ bus.example.com",
      "  ✗ work.example.com (revoked)",
    ]);
    const blocks = instanceBlocks(ctx, rows);
    expect(blocks[0]).toEqual([
      "Instances",
      "  main  https://bus.example.com  connected  2 agents",
      "  work  https://work.example.com  revoked  0 agents",
    ]);
    expect(blocks[1]).toEqual([
      "Folders",
      "  /code/main -> main",
      "  /code/work -> work",
    ]);
  });

  it("lists the guest sessions under their instance in instanceBlocks (#2793 S3b), with terminal controls removed", () => {
    const rows = [
      { name: "main", link: "connected" as const, revoked: false, agents: 2 },
      {
        name: "work",
        link: "connected" as const,
        revoked: false,
        agents: 0,
        guests: [{ name: "Visitor" }, { name: "Ev\u001b[31mil" }],
      },
    ];
    const ctx = ctxWith({ instances: rows }, true);
    expect(instanceBlocks(ctx, rows)[0]).toEqual([
      "Instances",
      "  main  https://bus.example.com  connected  2 agents",
      "  work  https://work.example.com  connected  0 agents",
      "    guest session: Visitor",
      "    guest session: Evil",
    ]);
  });

  it("an instance the daemon does not list reads can't reach on status and not connected in instanceBlocks", async () => {
    const ctx = ctxWith({}, true);
    expect(await statusCmd(ctx)).toBe(1);
    expect(ctx.out()).toContain("  ✗ work.example.com (can't reach)");
    expect(instanceBlocks(ctx, [])[0]).toContain(
      "  work  https://work.example.com  not connected  0 agents",
    );
  });
});

describe("status from a Codex folder (#3714)", () => {
  const connected = {
    instances: [
      { name: "main", link: "connected" as const, revoked: false, agents: 1 },
      { name: "work", link: "connected" as const, revoked: false, agents: 0 },
    ],
    namespaces: [
      {
        namespace: NS,
        agents: [
          {
            name: "Willow",
            kind: "codex" as const,
            machine: LABEL,
            state: "live" as const,
          },
        ],
      },
    ],
  };

  it.each([{}, { instances: true }])(
    "shows main (default) for an unmapped folder when main is enrolled (%j)",
    async (opts) => {
      const ctx = ctxWith(connected, true);
      ctx.cwd = join(ctx.userHome, "new project");
      mkdirSync(ctx.cwd);
      const before = readFileSync(foldersFile(ctx.home), "utf8");
      expect(await statusCmd(ctx, opts)).toBe(0);
      expect(
        ctx.out().filter((l) => l.includes("uses main (default)")),
      ).toEqual([`  ${join("~", "new project")} uses main (default).`]);
      expect(readFileSync(foldersFile(ctx.home), "utf8")).toBe(before);
    },
  );

  it.each([{}, { instances: true }])(
    "shows --none opt-out and the fix once when opted out (%j)",
    async (opts) => {
      const ctx = ctxWith(connected, true);
      ctx.cwd = join(ctx.userHome, "opted out");
      mkdirSync(ctx.cwd);
      writeFolders(
        { map: { [ctx.cwd]: NO_INSTANCE }, no: {}, seen: {} },
        ctx.home,
      );
      expect(await statusCmd(ctx, opts)).toBe(0);
      expect(ctx.out().filter((l) => l.includes("oa-bus use"))).toEqual([
        `  ${join("~", "opted out")} is opted out (--none). Run oa-bus use.`,
      ]);
      if (opts.instances) {
        expect(ctx.out().join("\n")).toContain("none (--none)");
      }
    },
  );

  it("shows a first-time folder defaulting to main even when the daemon is down, without creating the map", async () => {
    const ctx = ctxWith({}, true);
    ctx.status = async () => {
      throw new Error("ECONNREFUSED");
    };
    unlinkSync(foldersFile(ctx.home));
    ctx.cwd = join(ctx.userHome, "scratch");
    expect(await statusCmd(ctx)).toBe(1);
    expect(ctx.out()).toContain(
      `  ${join("~", "scratch")} uses main (default).`,
    );
    expect(existsSync(foldersFile(ctx.home))).toBe(false);
  });

  it.each(["25", "40", "80", "120"])(
    "keeps folder binding lines within %s columns, preserves binding and recovery command, and strips controls (#5288 M2)",
    async (width) => {
      const maxCols = Number(width);
      // default main with very long basename
      const ctxDefault = ctxWith(connected, true);
      const longDefault = join(
        ctxDefault.userHome,
        "a-very-long-workspace-folder-name\u001b[31m\u202e\n",
        "nested-subproject-directory",
        "very-long-project-basename-作業",
      );
      ctxDefault.env.COLUMNS = width;
      ctxDefault.cwd = longDefault;
      expect(await statusCmd(ctxDefault)).toBe(0);
      const defLine = ctxDefault
        .out()
        .find((l) => l.includes("uses main (default)."));
      expect(defLine).toBeDefined();
      expect(cols(defLine ?? "")).toBeLessThanOrEqual(maxCols);
      for (const ch of ["\u001b", "\u202e", "\n"])
        expect(defLine).not.toContain(ch);

      // explicit opt-out (--none) preserves both binding and recovery command intact
      const ctxNone = ctxWith(connected, true);
      const longNone = join(
        ctxNone.userHome,
        "a-very-long-workspace-folder-name\u001b[31m\u202e\n",
        "nested-subproject-directory",
        "very-long-project-basename-作業",
      );
      ctxNone.env.COLUMNS = width;
      ctxNone.cwd = longNone;
      writeFolders(
        { map: { [longNone]: NO_INSTANCE }, no: {}, seen: {} },
        ctxNone.home,
      );
      expect(await statusCmd(ctxNone)).toBe(0);
      const noneOut = ctxNone.out();
      const noneLine = noneOut.find((l) => l.includes("is opted out (--none)"));
      const fixLine = noneOut.find((l) => l.includes("Run oa-bus use."));
      expect(noneLine).toBeDefined();
      expect(fixLine).toBeDefined();
      expect(cols(noneLine ?? "")).toBeLessThanOrEqual(maxCols);
      expect(cols(fixLine ?? "")).toBeLessThanOrEqual(maxCols);
      for (const ch of ["\u001b", "\u202e", "\n"]) {
        expect(noneLine).not.toContain(ch);
        expect(fixLine).not.toContain(ch);
      }
    },
  );

  it("clamps long folder paths in status --instances to terminal width (#5288 M2)", async () => {
    const ctx = ctxWith(connected, true);
    ctx.env.COLUMNS = "80";
    const huge = join(
      ctx.userHome,
      "very-long-segment-one",
      "very-long-segment-two",
      "very-long-segment-three",
      "very-long-segment-four",
      "very-long-project-name",
    );
    writeFolders({ map: { [huge]: NO_INSTANCE }, no: {}, seen: {} }, ctx.home);
    expect(await statusCmd(ctx, { instances: true })).toBe(0);
    const foldersIdx = ctx.out().indexOf("Folders");
    expect(foldersIdx).toBeGreaterThan(-1);
    for (const line of ctx.out().slice(foldersIdx + 1)) {
      expect(cols(line)).toBeLessThanOrEqual(80);
    }
    expect(ctx.out().join("\n")).toContain("none (--none)");
  });

  it.each(["20", "25", "32"])(
    "wraps 32-char instance names and wide CJK folder rows without truncation or overflow at %s cols (#5288 M2 R2)",
    async (width) => {
      const maxCols = Number(width);
      const longInst = "a".repeat(32);
      const ctx = ctxWith(
        {
          ...connected,
          instances: [
            ...connected.instances,
            {
              name: longInst,
              link: "connected" as const,
              revoked: false,
              agents: 0,
            },
          ],
        },
        true,
      );
      saveInstance(
        {
          name: longInst,
          hub: "https://long.example.com",
          machine_id: "",
          label: "l",
          machine_token: OTHER,
        },
        ctx.home,
      );
      const cjkDir = join(ctx.userHome, "日本語の長いフォルダ名".repeat(3));
      writeFolders({ map: { [cjkDir]: longInst }, no: {}, seen: {} }, ctx.home);
      ctx.cwd = cjkDir;
      ctx.env.COLUMNS = width;
      expect(await statusCmd(ctx, { instances: true })).toBe(0);
      const out = ctx.out();
      const foldersIdx = out.indexOf("Folders");
      expect(foldersIdx).toBeGreaterThan(-1);
      const tableLines = out.slice(foldersIdx + 1);
      for (const line of tableLines) {
        expect(cols(line)).toBeLessThanOrEqual(maxCols);
      }
      // Check folder hint (before Folders, after instance headers) and folder table independently.
      const hintLines = out
        .slice(1, foldersIdx)
        .filter((l) => !l.includes("https://") && l.trim() !== "");
      for (const line of hintLines) {
        expect(cols(line)).toBeLessThanOrEqual(maxCols);
      }
      expect(hintLines.map((l) => l.trim()).join("")).toContain(longInst);
      expect(tableLines.map((l) => l.trim()).join("")).toContain(longInst);
    },
  );

  it("renders configured secondary instances and folder bindings even when main is unregistered (#5288 M3)", async () => {
    const ctx = fakeCtx({
      style: { color: "none", dark: true, utf8: true },
    });
    mkdirSync(ctx.home, { recursive: true });
    saveInstance(
      {
        name: "work",
        hub: "https://work.example.com",
        machine_id: "",
        label: "l",
        machine_token: OTHER,
      },
      ctx.home,
    );
    const proj = join(ctx.userHome, "client");
    mkdirSync(proj, { recursive: true });
    writeFolders({ map: { [proj]: "work" }, no: {}, seen: {} }, ctx.home);
    ctx.cwd = proj;
    expect(await statusCmd(ctx, { instances: true })).toBe(1);
    const out = ctx.out().join("\n");
    expect(out).toContain("work");
    expect(out).toContain("uses work.");
    expect(out).toContain("Folders");
    expect(out).toContain("→ work");
  });

  it("uses the nearest mapping, including a stale override, and strips terminal controls", async () => {
    const ctx = ctxWith(connected, true);
    ctx.cwd = join(ctx.userHome, "scratch\u001b[31m\u202e\nrepo");
    writeFolders(
      { map: { [ctx.userHome]: "main", [ctx.cwd]: "gone" }, no: {}, seen: {} },
      ctx.home,
    );
    await statusCmd(ctx);
    expect(ctx.all().filter((l) => l.includes("has no instance"))).toEqual([
      `  ${join("~", "scratchrepo")} has no instance. Run oa-bus use.`,
    ]);
  });

  it("does not warn under a mapped parent or in its linked worktree", async () => {
    const ctx = ctxWith(connected, true);
    const root = realpathSync(ctx.userHome);
    const repo = join(root, "repo");
    const checkout = join(root, "linked");
    const admin = join(repo, ".git", "worktrees", "linked");
    mkdirSync(admin, { recursive: true });
    mkdirSync(checkout);
    writeFileSync(join(checkout, ".git"), `gitdir: ${admin}\n`, {
      mode: 0o600,
    });
    writeFileSync(join(admin, "gitdir"), `${join(checkout, ".git")}\n`, {
      mode: 0o600,
    });
    writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n", {
      mode: 0o600,
    });
    writeFolders({ map: { [repo]: "work" }, no: {}, seen: {} }, ctx.home);
    for (const dir of [join(repo, "nested"), checkout]) {
      ctx.cwd = dir;
      expect(await statusCmd(ctx)).toBe(0);
    }
    expect(ctx.raw()).not.toContain("oa-bus use");
  });

  it.each([
    [NO_INSTANCE, "none"],
    ["gone", "stale"],
  ] as const)("reports %s in JSON", async (target, reason) => {
    const ctx = ctxWith(connected, true);
    ctx.cwd = realpathSync(ctx.userHome);
    writeFolders({ map: { [ctx.cwd]: target }, no: {}, seen: {} }, ctx.home);
    expect(await statusCmd(ctx, { json: true })).toBe(1);
    expect(JSON.parse(ctx.raw())).toMatchObject({
      verdict: "degraded",
      folderReason: reason,
    });
  });
  it("reports no_main when only a secondary instance remains", async () => {
    const ctx = ctxWith(connected, true);
    ctx.cwd = realpathSync(ctx.userHome);
    unlinkSync(join(ctx.home, "machine.json"));
    expect(await statusCmd(ctx, { json: true })).toBe(1);
    expect(JSON.parse(ctx.raw())).toMatchObject({
      verdict: "down",
      folderReason: "no_main",
    });
  });
  it("keeps JSON machine-readable and the machine verdict unchanged", async () => {
    const ctx = ctxWith(connected, true);
    expect(await statusCmd(ctx, { json: true })).toBe(0);
    expect(JSON.parse(ctx.raw())).toMatchObject({
      verdict: "working",
      attention: [],
    });
  });
});

describe("doctor: a repo's instance key (#2840)", () => {
  it("says which bus reads it", async () => {
    const { doctor } = await import("../src/commands/doctor.ts");
    const { mkdtempSync, realpathSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ob-doc-")));
    writeFileSync(
      join(dir, ".oa-bus.json"),
      JSON.stringify({ instance: "https://x.example.com" }),
      { mode: 0o600 },
    );
    const ctx = ctxWith();
    ctx.cwd = dir;
    await doctor(ctx);
    expect(ctx.all().join("\n")).toContain(
      "has an instance key. This version reads it; oa-bus before 0.218.0 refuses the whole file.",
    );
    const plain = ctxWith();
    plain.cwd = realpathSync(mkdtempSync(join(tmpdir(), "ob-doc2-")));
    await doctor(plain);
    expect(plain.all().join("\n")).not.toContain("instance key");
  });

  it("reports main (default), explicit mapping, and --none opt-out with width wrapping and cleanText (#5288)", async () => {
    const { doctor } = await import("../src/commands/doctor.ts");
    const { mkdtempSync, realpathSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");

    // 1. Default main
    const ctxDef = ctxWith({}, true);
    const dirDef = realpathSync(mkdtempSync(join(tmpdir(), "ob-doc-def-")));
    ctxDef.cwd = dirDef;
    ctxDef.env.COLUMNS = "80";
    await doctor(ctxDef);
    const defLine = ctxDef
      .all()
      .find((l) => l.includes("uses main (default)."));
    expect(defLine).toBeDefined();
    expect(cols(defLine ?? "")).toBeLessThanOrEqual(80);

    // 2. Explicit mapping
    const ctxExp = ctxWith({}, true);
    const dirExp = realpathSync(mkdtempSync(join(tmpdir(), "ob-doc-exp-")));
    writeFolders({ map: { [dirExp]: "work" }, no: {}, seen: {} }, ctxExp.home);
    ctxExp.cwd = dirExp;
    ctxExp.env.COLUMNS = "120";
    await doctor(ctxExp);
    const expLine = ctxExp.all().find((l) => l.includes("uses work."));
    expect(expLine).toBeDefined();
    expect(cols(expLine ?? "")).toBeLessThanOrEqual(120);

    // 3. Explicit --none opt-out with control characters in path
    const ctxNone = ctxWith({}, true);
    const dirtyCwd = join(ctxNone.userHome, "secret\u001b[31m\u202e\nproj");
    writeFolders(
      { map: { [dirtyCwd]: NO_INSTANCE }, no: {}, seen: {} },
      ctxNone.home,
    );
    ctxNone.cwd = dirtyCwd;
    ctxNone.env.COLUMNS = "80";
    await doctor(ctxNone);
    const noneLine = ctxNone
      .all()
      .find((l) => l.includes("is opted out (--none)"));
    expect(noneLine).toBeDefined();
    expect(cols(noneLine ?? "")).toBeLessThanOrEqual(80);
    for (const ch of ["\u001b", "\u202e", "\n"])
      expect(noneLine).not.toContain(ch);
    expect(noneLine).toContain("secretproj");
  });
});
