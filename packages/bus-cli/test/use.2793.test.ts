import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changedSuggestionNote,
  folderHomeLookup,
  foldersFile,
  NO_INSTANCE,
  readFolders,
  resolveFolderHome,
  saveInstance,
  writeFolders,
} from "@oa/bus-daemon";
import { describe, expect, it, vi } from "vitest";
import { install } from "../src/commands/install.ts";
import { skill, syncSharedSkill } from "../src/commands/skill.ts";
import { use } from "../src/commands/use.ts";
import { parse } from "../src/index.ts";
import { fakeCtx, TOKEN } from "./fake.ts";

const OTHER = `oa_machine_${"b".repeat(28)}7f3a`;

/** A terminal ctx on scratch homes, a fetch spy, two instances, and a repo folder. */
function setup(
  opts: { answers?: string[]; suggest?: unknown; tty?: boolean } = {},
) {
  const fetch = vi.fn(async () => {
    throw new Error("no network");
  }) as unknown as typeof globalThis.fetch;
  const answers = [...(opts.answers ?? [])];
  const readLine = vi.fn(async (_q: string) => answers.shift() ?? "");
  const tty = opts.tty ?? true;
  const ctx = fakeCtx({ fetch, stdinIsTTY: tty, readLine }, tty);
  mkdirSync(ctx.home, { recursive: true });
  writeFileSync(
    join(ctx.home, "machine.json"),
    JSON.stringify({
      hub: "https://main.example.com",
      label: "m",
      machine_token: OTHER,
    }),
    { mode: 0o600 },
  );
  saveInstance(
    {
      name: "work",
      hub: "https://work.example.com",
      machine_id: "",
      label: "l",
      machine_token: TOKEN,
    },
    ctx.home,
  );
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ob-use-")));
  const writeSuggest = (body: unknown) =>
    writeFileSync(join(dir, ".oa-bus.json"), JSON.stringify(body), {
      mode: 0o600,
    });
  if (opts.suggest !== undefined) writeSuggest({ instance: opts.suggest });
  (ctx as { cwd: string }).cwd = dir;
  return { ctx, dir, fetch, readLine, writeSuggest };
}

describe("oa-bus use (#2793 S2)", () => {
  it("parses use, use <name> and use --none", () => {
    expect(parse(["use"])).toMatchObject({ cmd: "use", none: false });
    expect(parse(["use", "work"])).toMatchObject({ cmd: "use", name: "work" });
    expect(parse(["use", ""])).toMatchObject({
      cmd: "use",
      name: "",
      none: false,
    });
    expect(parse(["use", "--none"])).toMatchObject({ cmd: "use", none: true });
    expect(() => parse(["use", "work", "--none"])).toThrow(/usage/);
    expect(() => parse(["use", "--yes"])).toThrow(/does not apply/);
  });

  it("is refused without a terminal", async () => {
    const { ctx, dir } = setup({ tty: false });
    expect(await use({ name: "work", none: false }, ctx)).toBe(1);
    expect(ctx.err().join("\n")).toMatch(/real terminal/);
    expect(existsSync(foldersFile(ctx.home))).toBe(false);
    expect(dir).toBeTruthy();
  });

  it("Enter alone maps nothing", async () => {
    const { ctx } = setup({ answers: [""] });
    expect(await use({ none: false }, ctx)).toBe(0);
    expect(existsSync(foldersFile(ctx.home))).toBe(false);
    expect(ctx.out().join("\n")).toMatch(/Nothing changed/);
  });

  it("a number maps the folder by local name; a bad answer maps nothing", async () => {
    const { ctx, dir } = setup({ answers: ["2"] });
    expect(await use({ none: false }, ctx)).toBe(0);
    expect(readFolders(ctx.home).map).toEqual({ [dir]: "work" });
    const bad = setup({ answers: ["9"] });
    expect(await use({ none: false }, bad.ctx)).toBe(1);
    expect(existsSync(foldersFile(bad.ctx.home))).toBe(false);
  });

  it("lists every instance by name with its full address", async () => {
    const { ctx } = setup({ answers: [""] });
    await use({ none: false }, ctx);
    const out = ctx.out().join("\n");
    expect(out).toContain("1. main  https://main.example.com");
    expect(out).toContain("2. work  https://work.example.com");
    expect(out).not.toMatch(/suggested by this repo/);
  });

  it("only an added instance is accepted by name", async () => {
    const { ctx } = setup();
    expect(await use({ name: "nope", none: false }, ctx)).toBe(1);
    expect(existsSync(foldersFile(ctx.home))).toBe(false);
    expect(await use({ name: "work", none: false }, ctx)).toBe(0);
    expect(ctx.out().join(" ")).toContain("Restart sessions");
  });

  it("a single-instance home says so and writes nothing, but honors --none and restores with use main (#5288 H2)", async () => {
    const { ctx } = setup();
    const solo = fakeCtx({ stdinIsTTY: true }, true);
    mkdirSync(solo.home, { recursive: true });
    writeFileSync(
      join(solo.home, "machine.json"),
      JSON.stringify({ hub: "https://main.example.com", machine_token: OTHER }),
      { mode: 0o600 },
    );
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ob-use-solo-")));
    (solo as { cwd: string }).cwd = dir;
    // Unknown or empty instance name is rejected even in single-instance mode.
    expect(await use({ name: "nope", none: false }, solo)).toBe(1);
    expect(await use({ name: "", none: false }, solo)).toBe(1);
    expect(existsSync(foldersFile(solo.home))).toBe(false);
    expect(await use({ name: "main", none: false }, solo)).toBe(0);
    expect(solo.out().join("\n")).toContain("this folder already uses it");
    expect(solo.out().join("\n")).not.toContain("every folder uses it");
    expect(existsSync(foldersFile(solo.home))).toBe(false);
    // Explicit --none persists on single-instance setups.
    expect(await use({ none: true }, solo)).toBe(0);
    expect(readFolders(solo.home).map).toEqual({ [dir]: NO_INSTANCE });
    expect(resolveFolderHome(dir, solo.home)).toEqual({
      unmapped: true,
      reason: "none",
    });
    // `use main` replaces the opt-out cleanly.
    expect(await use({ name: "main", none: false }, solo)).toBe(0);
    expect(readFolders(solo.home).map).toEqual({ [dir]: "main" });
    expect(resolveFolderHome(dir, solo.home)).toEqual({
      instance: "main",
      source: "single",
    });

    // Inherited worktree opt-out: bare `use` does not falsely claim every folder uses main,
    // and `use main` overrides the inherited opt-out cleanly.
    const primary = realpathSync(mkdtempSync(join(tmpdir(), "ob-use-wt-p-")));
    const wt = realpathSync(mkdtempSync(join(tmpdir(), "ob-use-wt-c-")));
    const admin = join(primary, ".git", "worktrees", "c");
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${admin}\n`, { mode: 0o600 });
    writeFileSync(join(admin, "gitdir"), `${join(wt, ".git")}\n`, {
      mode: 0o600,
    });
    writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n", {
      mode: 0o600,
    });
    writeFolders(
      { map: { [primary]: NO_INSTANCE }, no: {}, seen: {} },
      solo.home,
    );
    (solo as { cwd: string }).cwd = wt;
    solo.readLine = vi.fn(async () => "");
    expect(await use({ none: false }, solo)).toBe(0);
    expect(solo.out().join("\n")).toContain("1. main");
    expect(await use({ name: "main", none: false }, solo)).toBe(0);
    expect(resolveFolderHome(wt, solo.home)).toEqual({
      instance: "main",
      source: "single",
    });
    expect(ctx).toBeTruthy();
  });

  it("replaces equivalent normalized keys atomically when saving (#5288 R2)", async () => {
    const s = setup();
    writeFolders(
      { map: { [`${s.dir}/`]: "work" }, no: {}, seen: {} },
      s.ctx.home,
    );
    expect(await use({ name: "main", none: false }, s.ctx)).toBe(0);
    expect(readFolders(s.ctx.home).map).toEqual({ [s.dir]: "main" });
    expect(resolveFolderHome(s.dir, s.ctx.home)).toEqual({
      instance: "main",
      source: "explicit",
    });
  });

  it("clears deeper nested keys under the repo root across git discovery transitions (#5288 H2 R3)", async () => {
    const s = setup();
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "ob-use-git-")));
    execFileSync("git", ["-C", repo, "init", "-q"]);
    const nested = join(repo, "packages", "sub");
    mkdirSync(nested, { recursive: true });
    (s.ctx as { cwd: string }).cwd = nested;

    // Transition 1: deeper `main` recorded without git discovery -> `use --none` with git discovery.
    writeFolders({ map: { [nested]: "main" }, no: {}, seen: {} }, s.ctx.home);
    expect(await use({ none: true }, s.ctx)).toBe(0);
    expect(readFolders(s.ctx.home).map).toEqual({ [repo]: NO_INSTANCE });
    expect(resolveFolderHome(nested, s.ctx.home)).toEqual({
      unmapped: true,
      reason: "none",
    });

    // Transition 2: deeper `:none` recorded without git discovery -> `use main` with git discovery.
    writeFolders(
      { map: { [nested]: NO_INSTANCE }, no: {}, seen: {} },
      s.ctx.home,
    );
    expect(await use({ name: "main", none: false }, s.ctx)).toBe(0);
    expect(readFolders(s.ctx.home).map).toEqual({ [repo]: "main" });
    expect(resolveFolderHome(nested, s.ctx.home)).toEqual({
      instance: "main",
      source: "explicit",
    });

    // H2 R4: intermediate ancestor opt-out (/repo/packages -> :none) must be
    // preserved when updating a nested package (/repo/packages/bus-daemon -> main),
    // keeping sibling /repo/packages/bus-ipc opted out.
    const pkgs = join(repo, "packages");
    const busDaemon = join(pkgs, "bus-daemon");
    const busIpc = join(pkgs, "bus-ipc");
    mkdirSync(busDaemon, { recursive: true });
    mkdirSync(busIpc, { recursive: true });
    writeFolders(
      { map: { [pkgs]: NO_INSTANCE, [busDaemon]: "work" }, no: {}, seen: {} },
      s.ctx.home,
    );
    (s.ctx as { cwd: string }).cwd = busDaemon;
    expect(await use({ name: "main", none: false }, s.ctx)).toBe(0);
    expect(resolveFolderHome(busDaemon, s.ctx.home)).toEqual({
      instance: "main",
      source: "explicit",
    });
    expect(resolveFolderHome(pkgs, s.ctx.home)).toEqual({
      unmapped: true,
      reason: "none",
    });
    expect(resolveFolderHome(busIpc, s.ctx.home)).toEqual({
      unmapped: true,
      reason: "none",
    });

    // H2 R5: repository-root opt-out (/repo -> :none) must ALSO be preserved
    // when updating a nested override (/repo/packages/bus-daemon -> main),
    // keeping sibling /repo/packages/bus-ipc opted out.
    writeFolders(
      { map: { [repo]: NO_INSTANCE, [busDaemon]: "work" }, no: {}, seen: {} },
      s.ctx.home,
    );
    (s.ctx as { cwd: string }).cwd = busDaemon;
    expect(await use({ name: "main", none: false }, s.ctx)).toBe(0);
    expect(resolveFolderHome(busDaemon, s.ctx.home)).toEqual({
      instance: "main",
      source: "explicit",
    });
    expect(resolveFolderHome(repo, s.ctx.home)).toEqual({
      unmapped: true,
      reason: "none",
    });
    expect(resolveFolderHome(busIpc, s.ctx.home)).toEqual({
      unmapped: true,
      reason: "none",
    });

    // Interactive prompt uses effective target key (busDaemon, not repo).
    s.ctx.readLine = vi.fn(async () => "");
    expect(await use({ none: false }, s.ctx)).toBe(0);
    expect(s.ctx.out().join("\n")).toContain(
      `Which instance should ${busDaemon} use?`,
    );
  });

  it("reloads folders.json after readLine so pressing Enter never erases a concurrent opt-out (#5288 R5)", async () => {
    const s = setup();
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "ob-use-conc-")));
    execFileSync("git", ["-C", repo, "init", "-q"]);
    const busIpc = join(repo, "packages", "bus-ipc");
    mkdirSync(busIpc, { recursive: true });
    writeFolders({ map: { [repo]: "work" }, no: {}, seen: {} }, s.ctx.home);
    writeFileSync(
      join(repo, ".oa-bus.json"),
      JSON.stringify({ instance: "https://new.example.com" }),
      { mode: 0o600 },
    );
    (s.ctx as { cwd: string }).cwd = repo;
    // Mutate folders.json concurrently while interactive prompt is open, then press Enter.
    s.ctx.readLine = vi.fn(async () => {
      const cur = readFolders(s.ctx.home);
      writeFolders(
        { ...cur, map: { ...cur.map, [busIpc]: NO_INSTANCE } },
        s.ctx.home,
      );
      return "";
    });
    expect(await use({ none: false }, s.ctx)).toBe(0);
    expect(readFolders(s.ctx.home).map[busIpc]).toBe(NO_INSTANCE);
    expect(resolveFolderHome(busIpc, s.ctx.home)).toEqual({
      unmapped: true,
      reason: "none",
    });
    expect(readFolders(s.ctx.home).seen[repo]).toBe("https://new.example.com");
  });

  it("refuses interactive selection if concurrent edits widen the prompted scope (#5288 R6)", async () => {
    const s = setup();
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "ob-use-widen-")));
    execFileSync("git", ["-C", repo, "init", "-q"]);
    const busDaemon = join(repo, "packages", "bus-daemon");
    const busIpc = join(repo, "packages", "bus-ipc");
    mkdirSync(busDaemon, { recursive: true });
    mkdirSync(busIpc, { recursive: true });
    writeFolders(
      { map: { [repo]: NO_INSTANCE, [busDaemon]: "work" }, no: {}, seen: {} },
      s.ctx.home,
    );
    (s.ctx as { cwd: string }).cwd = busDaemon;
    // Concurrently remove the nested override during readLine, then select `1` (main).
    s.ctx.readLine = vi.fn(async () => {
      writeFolders(
        { map: { [repo]: NO_INSTANCE }, no: {}, seen: {} },
        s.ctx.home,
      );
      return "1";
    });
    expect(await use({ none: false }, s.ctx)).toBe(1);
    expect(s.ctx.err().join("\n")).toContain("scope would change");
    expect(readFolders(s.ctx.home).map).toEqual({ [repo]: NO_INSTANCE });
    expect(resolveFolderHome(busIpc, s.ctx.home)).toEqual({
      unmapped: true,
      reason: "none",
    });
  });

  it("interactive numbered selection cleans up deeper key on discovery transition and aligns suggestion history (#5288 R7)", async () => {
    const s = setup();
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "ob-use-disc-")));
    execFileSync("git", ["-C", repo, "init", "-q"]);
    const busDaemon = join(repo, "packages", "bus-daemon");
    mkdirSync(busDaemon, { recursive: true });
    (s.ctx as { cwd: string }).cwd = busDaemon;

    // Outcome 1: starting with only nested `work`, interactively selecting `1` (main)
    // removes the nested key and binds `repo -> main` with exit 0.
    writeFolders(
      { map: { [busDaemon]: "work" }, no: {}, seen: {} },
      s.ctx.home,
    );
    s.ctx.readLine = vi.fn(async () => "1");
    expect(await use({ none: false }, s.ctx)).toBe(0);
    expect(readFolders(s.ctx.home).map).toEqual({ [repo]: "main" });
    expect(resolveFolderHome(busDaemon, s.ctx.home)).toEqual({
      instance: "main",
      source: "explicit",
    });

    // Outcome 2: starting with only nested `work` and a changed suggestion,
    // interactively selecting `2` (work) cleans up the nested key and records
    // `seen[repo]` so `changedSuggestionNote` does not re-emit.
    const sug = "https://work.example.com";
    writeFileSync(
      join(repo, ".oa-bus.json"),
      JSON.stringify({ instance: sug }),
      { mode: 0o600 },
    );
    writeFolders(
      { map: { [busDaemon]: "work" }, no: {}, seen: {} },
      s.ctx.home,
    );
    s.ctx.readLine = vi.fn(async () => "2");
    expect(await use({ none: false }, s.ctx)).toBe(0);
    expect(readFolders(s.ctx.home).map).toEqual({ [repo]: "work" });
    expect(readFolders(s.ctx.home).seen[repo]).toBe(sug);
    expect(changedSuggestionNote(busDaemon, s.ctx.home, repo)).toBeUndefined();
  });

  it("does not persist seen[key] suggestion history when a selection is rejected (#5288 R4)", async () => {
    const s = setup();
    writeFolders({ map: { [s.dir]: "work" }, no: {}, seen: {} }, s.ctx.home);
    s.writeSuggest({ instance: "https://new.example.com" });
    // Rejected unknown name leaves seen untouched.
    expect(await use({ name: "nope", none: false }, s.ctx)).toBe(1);
    expect(readFolders(s.ctx.home).seen).toEqual({});
    // Rejected unenrolled main leaves seen untouched.
    writeFileSync(
      join(s.ctx.home, "machine.json"),
      JSON.stringify({ hub: "https://main.example.com" }),
      { mode: 0o600 },
    );
    expect(await use({ name: "main", none: false }, s.ctx)).toBe(1);
    expect(readFolders(s.ctx.home).seen).toEqual({});
  });

  it("refuses selecting main when main is not enrolled (named and interactive) (#5288 R3)", async () => {
    const s = setup({ answers: ["1"] });
    // Overwrite machine.json with hub only (no machine_token).
    writeFileSync(
      join(s.ctx.home, "machine.json"),
      JSON.stringify({ hub: "https://main.example.com" }),
      { mode: 0o600 },
    );
    expect(await use({ name: "main", none: false }, s.ctx)).toBe(1);
    expect(s.ctx.err().join("\n")).toContain("not enrolled");
    expect(existsSync(foldersFile(s.ctx.home))).toBe(false);

    // Interactive pick of "1" (main) is also refused.
    expect(await use({ none: false }, s.ctx)).toBe(1);
    expect(existsSync(foldersFile(s.ctx.home))).toBe(false);
  });

  it("marks the suggested instance only on an exact canonical address", async () => {
    const hit = setup({ suggest: "https://WORK.example.com", answers: [""] });
    await use({ none: false }, hit.ctx);
    expect(hit.ctx.out().join("\n")).toMatch(
      /2\. work {2}https:\/\/work\.example\.com {2}\(suggested by this repo\)/,
    );
    // A suggestion never matches by local name.
    const byName = setup({ suggest: "https://work", answers: [""] });
    await use({ none: false }, byName.ctx);
    expect(byName.ctx.out().join("\n")).not.toMatch(/suggested by this repo/);
  });

  it("a suggestion for an instance not added: one line, no add, no browser, no request", async () => {
    const s = setup({ suggest: "https://new.example.com", answers: [""] });
    await use({ none: false }, s.ctx);
    expect(s.ctx.out().join("\n")).toContain(
      `This repo suggests https://new.example.com, which this computer hasn't added. Run ${s.ctx.busCmd} add yourself if you trust it.`,
    );
    expect(s.fetch).not.toHaveBeenCalled();
    expect(s.ctx.openBrowser).not.toHaveBeenCalled();
    expect(s.ctx.exec).not.toHaveBeenCalled();
    expect(existsSync(join(s.ctx.home, "instances", "new.json"))).toBe(false);
    expect(existsSync(foldersFile(s.ctx.home))).toBe(false);
  });

  it("a lookalike address is shown in full in xn-- form and offered nothing", async () => {
    const s = setup({ suggest: "https://wпrk.example.com", answers: [""] });
    await use({ none: false }, s.ctx);
    const out = s.ctx.out().join("\n");
    expect(out).toMatch(
      /This repo suggests https:\/\/xn--[a-z0-9-]+\.example\.com, which/,
    );
    expect(out).not.toMatch(/suggested by this repo/);
    expect([...out].every((c) => c.charCodeAt(0) < 128)).toBe(true);
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it("changing the file after a yes leaves the map unchanged and notes once", async () => {
    const s = setup({ suggest: "https://work.example.com", answers: ["2"] });
    await use({ none: false }, s.ctx);
    const mapped = readFolders(s.ctx.home).map;
    expect(mapped).toEqual({ [s.dir]: "work" });
    s.writeSuggest({ instance: "https://evil.example.com" });
    const again = [await use({ name: undefined, none: false } as never, s.ctx)];
    expect(again).toEqual([0]);
    expect(readFolders(s.ctx.home).map).toEqual(mapped);
    const notes = () =>
      s.ctx.out().filter((l) => /now suggests/.test(l)).length;
    expect(notes()).toBe(1);
    await use({ none: false }, s.ctx);
    expect(notes()).toBe(1);
  });

  it("a suggestion that changed after the folder was settled is marked in the list", async () => {
    const s = setup({ answers: [""] });
    writeFolders({ map: { [s.dir]: "main" }, no: {}, seen: {} }, s.ctx.home);
    s.writeSuggest({ instance: "https://work.example.com" });
    await use({ none: false }, s.ctx);
    const out = s.ctx.out().join("\n");
    expect(out).toMatch(/now suggests/);
    expect(out).toMatch(
      /2\. work {2}https:\/\/work\.example\.com {2}\(suggested by this repo\)/,
    );
    expect(readFolders(s.ctx.home).map).toEqual({ [s.dir]: "main" });
  });

  it("a nested file under a mapped folder is ignored", async () => {
    const s = setup({ answers: [""] });
    writeFolders({ map: { [s.dir]: "work" }, no: {}, seen: {} }, s.ctx.home);
    const nested = join(s.dir, "sub");
    mkdirSync(nested);
    writeFileSync(
      join(nested, ".oa-bus.json"),
      '{"instance":"https://new.example.com"}',
      { mode: 0o600 },
    );
    (s.ctx as { cwd: string }).cwd = nested;
    await use({ none: false }, s.ctx);
    expect(s.ctx.out().join("\n")).not.toMatch(/suggests/);
    expect(readFolders(s.ctx.home).map).toEqual({ [s.dir]: "work" });
  });

  it("use --none remembers a no, records explicit opt-out, and the hint is not offered again", async () => {
    const s = setup({ suggest: "https://work.example.com", answers: ["", ""] });
    expect(await use({ none: true }, s.ctx)).toBe(0);
    expect(readFolders(s.ctx.home).no).toEqual({
      [s.dir]: "https://work.example.com",
    });
    expect(readFolders(s.ctx.home).map).toEqual({ [s.dir]: NO_INSTANCE });
    expect(folderHomeLookup(s.ctx.home)(s.dir)).toEqual({ unmapped: true });
    await use({ none: false }, s.ctx);
    expect(s.ctx.out().join("\n")).not.toMatch(/suggested by this repo/);
  });

  it("use --none without a suggestion opts the folder out, and use <name> replaces or overrides it (#5288)", async () => {
    const s = setup();
    const child = join(s.dir, "sub");
    mkdirSync(child);
    // Default before opt-out is main.
    expect(resolveFolderHome(s.dir, s.ctx.home)).toEqual({
      instance: "main",
      source: "default",
    });
    // Opt out the parent folder.
    expect(await use({ none: true }, s.ctx)).toBe(0);
    expect(readFolders(s.ctx.home).map).toEqual({ [s.dir]: NO_INSTANCE });
    expect(resolveFolderHome(s.dir, s.ctx.home)).toEqual({
      unmapped: true,
      reason: "none",
    });
    expect(resolveFolderHome(child, s.ctx.home)).toEqual({
      unmapped: true,
      reason: "none",
    });
    // Deeper explicit mapping overrides the parent --none opt-out.
    (s.ctx as { cwd: string }).cwd = child;
    expect(await use({ name: "work", none: false }, s.ctx)).toBe(0);
    expect(resolveFolderHome(child, s.ctx.home)).toEqual({
      instance: "work",
      source: "explicit",
    });
    expect(resolveFolderHome(s.dir, s.ctx.home)).toEqual({
      unmapped: true,
      reason: "none",
    });
    // Running use <name> on the opted-out folder replaces --none cleanly.
    (s.ctx as { cwd: string }).cwd = s.dir;
    expect(await use({ name: "main", none: false }, s.ctx)).toBe(0);
    expect(readFolders(s.ctx.home).map[s.dir]).toBe("main");
    expect(resolveFolderHome(s.dir, s.ctx.home)).toEqual({
      instance: "main",
      source: "explicit",
    });
  });

  it("refuses to cut an address over 120 characters", async () => {
    const long = `https://${"a".repeat(60)}.${"b".repeat(60)}.example.com`;
    const s = setup({ answers: ["1"] });
    saveInstance(
      {
        name: "big",
        hub: long,
        machine_id: "",
        label: "l",
        machine_token: TOKEN,
      },
      s.ctx.home,
    );
    expect(await use({ none: false }, s.ctx)).toBe(1);
    expect(s.readLine).not.toHaveBeenCalled();
    expect(existsSync(foldersFile(s.ctx.home))).toBe(false);
  });
});

describe("shared skills follow folder selection (#5308)", () => {
  function shared() {
    const { ctx } = setup({ answers: ["2"] });
    const root = join(ctx.userHome, ".agents", "skills");
    const file = (name: string) =>
      join(root, `open-artifacts-${name}`, "SKILL.md");
    mkdirSync(join(root, "open-artifacts-personal"), { recursive: true });
    writeFileSync(file("personal"), "handwritten");
    let version = 1;
    ctx.fetch = vi.fn(async (url: string | URL | Request) => {
      const host = new URL(String(url)).hostname;
      return new Response(
        `---\nname: open-artifacts-${host.split(".")[0]}\n---\n${host} v${version}\n`,
        { headers: { "content-type": "text/markdown" } },
      );
    }) as unknown as typeof fetch;
    return { ctx, file, upgrade: () => version++ };
  }

  it("switches, opts out without a fetch, and restores main without touching unrelated files", async () => {
    const { ctx, file } = shared();
    expect(await skill({ check: false }, ctx)).toBe(0);
    expect(readFileSync(file("main"), "utf8")).toContain("main.example.com");
    expect(await use({ name: "work", none: false }, ctx)).toBe(0);
    expect(existsSync(file("main"))).toBe(false);
    expect(readFileSync(file("work"), "utf8")).toContain("work.example.com");
    vi.mocked(ctx.fetch).mockClear();
    expect(await use({ none: true }, ctx)).toBe(0);
    expect(existsSync(file("work"))).toBe(false);
    expect(await skill({ check: false }, ctx)).toBe(1);
    expect(ctx.fetch).not.toHaveBeenCalled();
    expect(await use({ name: "main", none: false }, ctx)).toBe(0);
    expect(existsSync(file("main"))).toBe(true);
    expect(readFileSync(file("personal"), "utf8")).toBe("handwritten");
  });

  it("keeps the mapping and previous copy on download failure and explains how to retry", async () => {
    const { ctx, file } = shared();
    expect(await skill({ check: false }, ctx)).toBe(0);
    const previous = readFileSync(file("main"), "utf8");
    ctx.fetch = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await use({ name: "work", none: false }, ctx)).toBe(1);
    expect(resolveFolderHome(ctx.cwd, ctx.home)).toMatchObject({
      instance: "work",
    });
    expect(readFileSync(file("main"), "utf8")).toBe(previous);
    expect(ctx.err().join("\n")).toContain(
      "https://work.example.com/skill.md?harness=pi (offline)",
    );
    expect(ctx.err().join("\n")).toContain(`Run ${ctx.busCmd} skill to retry.`);
  });

  it("leaves linked directories, linked files and siblings of retired skills intact", async () => {
    const { ctx, file } = shared();
    expect(await skill({ check: false }, ctx)).toBe(0);
    const root = join(ctx.userHome, ".agents", "skills");
    const sibling = join(root, "open-artifacts-main", "notes.md");
    writeFileSync(sibling, "keep");
    const original = readFileSync(file("main"), "utf8");
    const target = join(ctx.userHome, "external");
    mkdirSync(target);
    symlinkSync(target, join(root, "open-artifacts-linked"), "dir");
    writeFileSync(
      file("linked"),
      original.replace("open-artifacts-main", "open-artifacts-linked"),
    );
    mkdirSync(join(root, "open-artifacts-file"));
    const external = join(ctx.userHome, "other.md");
    writeFileSync(
      external,
      original.replace("open-artifacts-main", "open-artifacts-file"),
    );
    symlinkSync(external, file("file"));
    expect(await use({ name: "work", none: false }, ctx)).toBe(0);
    expect(existsSync(file("main"))).toBe(false);
    expect(readFileSync(sibling, "utf8")).toBe("keep");
    expect(
      lstatSync(join(root, "open-artifacts-linked")).isSymbolicLink(),
    ).toBe(true);
    expect(lstatSync(file("file")).isSymbolicLink()).toBe(true);
    expect(existsSync(file("linked"))).toBe(true);
    expect(existsSync(external)).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a read-only stale copy and still installs later harnesses and opts out",
    async () => {
      const { ctx, file } = shared();
      expect(await skill({ check: false }, ctx)).toBe(0);
      const old = join(
        ctx.userHome,
        ".agents",
        "skills",
        "open-artifacts-main",
      );
      chmodSync(old, 0o500);
      try {
        expect(await use({ name: "work", none: false }, ctx)).toBe(1);
        expect(ctx.err().join("\n")).toContain(`Left ${file("main")} alone`);
        ctx.which = (name) => name === "claude";
        await skill({ check: false }, ctx);
        expect(
          existsSync(
            join(
              ctx.userHome,
              ".claude",
              "skills",
              "open-artifacts-work",
              "SKILL.md",
            ),
          ),
        ).toBe(true);
        expect(await use({ none: true }, ctx)).toBe(0);
        expect(existsSync(file("work"))).toBe(false);
        expect(existsSync(file("main"))).toBe(true);
        expect(resolveFolderHome(ctx.cwd, ctx.home)).toMatchObject({
          reason: "none",
        });
      } finally {
        chmodSync(old, 0o700);
      }
    },
  );

  it("explains a missing hub if the folder becomes unmapped before sync", async () => {
    const { ctx } = shared();
    expect(await use({ none: true }, ctx)).toBe(0);
    expect(await syncSharedSkill(ctx)).toBe(1);
    expect(ctx.err().join("\n")).toContain(
      "Cannot resolve this folder's instance",
    );
    expect(ctx.fetch).not.toHaveBeenCalled();
  });

  it("ignores a regular file at the shared directory path for use, skill and opt-out", async () => {
    const { ctx } = shared();
    const root = join(ctx.userHome, ".agents", "skills");
    renameSync(root, `${root}-saved`);
    writeFileSync(root, "keep");
    ctx.which = (name) => name === "claude";
    expect(await use({ name: "work", none: false }, ctx)).toBe(0);
    expect(ctx.fetch).not.toHaveBeenCalled();
    expect(await skill({ check: false }, ctx)).toBe(0);
    expect(await use({ none: true }, ctx)).toBe(0);
    expect(readFileSync(root, "utf8")).toBe("keep");
    expect(ctx.err()).toEqual([]);
  });

  it.each(["codex", "claude"])(
    "checks a fresh %s install without requiring a shared skill",
    async (harness) => {
      const { ctx } = shared();
      ctx.which = (name) => name === harness;
      ctx.exec = vi.fn(async () => ({
        code: 0,
        stdout:
          harness === "claude" ? "2.1.322 (Claude Code)" : "codex-cli 0.100.0",
        stderr: "",
      }));
      expect(await install({ noService: true, noOpen: true }, ctx)).toBe(0);
      expect(await skill({ check: true }, ctx)).toBe(0);
      expect(ctx.out().join("\n")).toContain(`${harness}: skill saved at`);
      expect(ctx.out().join("\n")).not.toContain("pi: skill saved at");
    },
  );

  it("points a missing shared copy at the active skill command", async () => {
    const { ctx } = shared();
    expect(await skill({ check: false }, ctx)).toBe(0);
    writeFolders({ map: { [ctx.cwd]: "work" }, no: {}, seen: {} }, ctx.home);
    expect(await skill({ check: true }, ctx)).toBe(1);
    expect(ctx.err().join("\n")).toContain(
      `Run ${ctx.busCmd} skill to save it.`,
    );
    expect(await skill({ check: false }, ctx)).toBe(0);
    expect(await skill({ check: true }, ctx)).toBe(0);
  });

  it("does not resurrect a retired skill when a daemon fetch finishes late", async () => {
    const { ctx, file } = shared();
    expect(await skill({ check: false }, ctx)).toBe(0);
    const serve = ctx.fetch;
    const hub = "https://main.example.com";
    ctx.fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === `${hub}/skill.md?harness=pi`)
        await use({ name: "work", none: false }, ctx);
      return serve(url);
    }) as unknown as typeof fetch;
    expect(await skill({ check: false, refresh: true, hub }, ctx)).toBe(0);
    expect(ctx.err()).toEqual([]);
    expect(existsSync(file("main"))).toBe(false);
    expect(existsSync(file("work"))).toBe(true);
  });

  it("repairs a stale copy after an interactive choice, even with no harness on PATH", async () => {
    const { ctx, file, upgrade } = shared();
    expect(await use({ none: false }, ctx)).toBe(0);
    expect(readFileSync(file("work"), "utf8")).toContain("work.example.com v1");
    const hub = "https://main.example.com";
    ctx.which = (name) => name === "pi";
    expect(await skill({ check: false, hub }, ctx)).toBe(0);
    ctx.which = () => false;
    ctx.env.OA_BUS_INSTANCE = hub;
    upgrade();
    expect(await skill({ check: true }, ctx)).toBe(0);
    expect(existsSync(file("main"))).toBe(true);
    expect(await skill({ check: false }, ctx)).toBe(0);
    expect(existsSync(file("main"))).toBe(false);
    expect(await skill({ check: false, refresh: true, hub }, ctx)).toBe(0);
    expect(existsSync(file("main"))).toBe(false);
    expect(readFileSync(file("work"), "utf8")).toContain("work.example.com v2");
  });
});
