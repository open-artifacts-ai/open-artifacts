// A renamed Codex session shows its name (#1748): the thread's name in
// `session_index.jsonl` is the bus name; the file only, in a temp home.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CODEX_INDEX_MAX_BYTES, codexThreadNames } from "../src/codex-names.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(stopAll);

const THREAD = "019a0000-0000-7000-8000-000000000001";
const OTHER = "019a0000-0000-7000-8000-000000000002";
const entry = (id: string, thread_name: unknown, updated_at = "t") =>
  `${JSON.stringify({ id, thread_name, updated_at })}\n`;
const homeDir = () => mkdtempSync(join(tmpdir(), "ob-cxn-"));
const indexOf = (home: string) => join(home, "session_index.jsonl");

describe("codexThreadNames", () => {
  it("the latest entry for an id wins, and others are kept", () => {
    const home = homeDir();
    writeFileSync(
      indexOf(home),
      entry(THREAD, "First") +
        entry(OTHER, "other") +
        entry(THREAD, "first") +
        entry(OTHER, "other"),
    );
    const names = codexThreadNames(home);
    expect(names.get(THREAD)).toEqual({ name: "first", chosen: true });
    // #3652: a later entry is a person's /rename even when it repeats the words.
    expect(names.get(OTHER)).toEqual({ name: "other", chosen: true });
    appendFileSync(indexOf(home), entry(THREAD, "First"));
    expect(codexThreadNames(home).get(THREAD)).toEqual({
      name: "First",
      chosen: true,
    });
  });

  it("a single entry is a harness title; a repeated entry is a chosen name (#3652)", () => {
    const home = homeDir();
    writeFileSync(
      indexOf(home),
      entry(THREAD, "OA Backend Codex") +
        entry(OTHER, "Review and merge OA PRs") +
        entry(THREAD, "OA Backend Codex"),
    );
    const names = codexThreadNames(home);
    expect(names.get(THREAD)).toEqual({
      name: "OA Backend Codex",
      chosen: true,
    });
    expect(names.get(OTHER)).toEqual({
      name: "Review and merge OA PRs",
      chosen: false,
    });
  });

  it("a missing file or a missing home is no names, not an error", () => {
    const home = homeDir();
    expect(codexThreadNames(home).size).toBe(0);
    rmSync(home, { recursive: true });
    expect(codexThreadNames(home).size).toBe(0);
  });

  it("an older Codex with a directory or no index is no names", () => {
    const home = homeDir();
    mkdirSync(indexOf(home));
    expect(codexThreadNames(home).size).toBe(0);
  });

  it("skips bad, partial and nameless lines", () => {
    const home = homeDir();
    writeFileSync(
      indexOf(home),
      `not json\n[1]\nnull\n${entry(THREAD, "kept")}${entry(OTHER, 7)}{"id":"x","thread_na`,
    );
    const names = codexThreadNames(home);
    expect(names.get(THREAD)?.name).toBe("kept");
    expect(names.has(OTHER)).toBe(false);
    expect(names.size).toBe(1);
  });

  it("reads only the last 1 MB, dropping the cut first line", () => {
    const home = homeDir();
    const pad = entry("pad", "p".repeat(900)).repeat(
      Math.ceil((CODEX_INDEX_MAX_BYTES * 2) / 900),
    );
    // Old entries sit before the window; the newest sit at the end.
    writeFileSync(
      indexOf(home),
      entry(THREAD, "first") + entry(OTHER, "old") + pad + entry(THREAD, "new"),
    );
    const names = codexThreadNames(home);
    expect(names.get(THREAD)).toEqual({ name: "new", chosen: false });
    expect(names.has(OTHER)).toBe(false);
  });

  it("a FIFO at the index does not block and gives no names", () => {
    const home = homeDir();
    execFileSync("mkfifo", [indexOf(home)]);
    expect(codexThreadNames(home).size).toBe(0);
  });

  it("a symlinked index gives no names", () => {
    const home = homeDir();
    writeFileSync(join(home, "real"), entry(THREAD, "x"));
    symlinkSync(join(home, "real"), indexOf(home));
    expect(codexThreadNames(home).size).toBe(0);
  });

  it("a file of another owner gives no names", () => {
    const home = homeDir();
    writeFileSync(indexOf(home), entry(THREAD, "x"));
    const me = process.getuid?.() ?? 0;
    expect(codexThreadNames(home, { uid: me }).get(THREAD)?.name).toBe("x");
    expect(codexThreadNames(home, { uid: me + 1 }).size).toBe(0);
  });

  it("a world-writable file gives no names", () => {
    const home = homeDir();
    writeFileSync(indexOf(home), entry(THREAD, "x"));
    chmodSync(indexOf(home), 0o666);
    const group = { gid: process.getgid?.(), isPrivate: () => true };
    expect(codexThreadNames(home, { group }).size).toBe(0);
  });

  it("a group-writable file is read only in our private group", () => {
    const home = homeDir();
    writeFileSync(indexOf(home), entry(THREAD, "x"));
    chmodSync(indexOf(home), 0o664);
    const gid = process.getgid?.();
    expect(
      codexThreadNames(home, { group: { gid, isPrivate: () => true } }).get(
        THREAD,
      )?.name,
    ).toBe("x");
    // A group others share, or a group that is not ours: refused.
    expect(
      codexThreadNames(home, { group: { gid, isPrivate: () => false } }).size,
    ).toBe(0);
    expect(
      codexThreadNames(home, {
        group: { gid: (gid ?? 0) + 1, isPrivate: () => true },
      }).size,
    ).toBe(0);
  });

  it("a later entry with no name clears the name", () => {
    const home = homeDir();
    writeFileSync(indexOf(home), entry(THREAD, "x") + entry(THREAD, ""));
    expect(codexThreadNames(home).has(THREAD)).toBe(false);
  });
});

async function start(home: string, over: { named?: string } = {}) {
  if (over.named !== undefined)
    writeFileSync(indexOf(home), entry(THREAD, over.named));
  const h = await daemonHarness({
    codex: { home } as never,
    claude: { syncMs: 20 } as never,
  });
  h.toDaemon(helloOk);
  await h.quiet();
  return h;
}
const helloOk = {
  id: "w",
  type: "hello_ok",
  machine_id: "1".repeat(16),
  machine_label: "laptop",
  server_version: "1",
  caps: [BUS_CAPS.ids, BUS_CAPS.mailbox, BUS_CAPS.nameChosen],
};
const hello = {
  kind: "codex" as const,
  cwd: "/repo",
  proposed_name: "codex",
};

describe("Codex thread names on the bus (#1748)", () => {
  it("registers under the first title without marking it chosen", async () => {
    const h = await start(homeDir(), { named: "Billing work" });
    await h.adapter(THREAD, hello);
    const up = await h.next("agent_up");
    expect(up).toMatchObject({
      agent_ref: THREAD,
      kind: "codex",
      proposed_name: "Billing work",
    });
    expect(up).not.toHaveProperty("name_chosen");
    expect(h.of("rename")).toHaveLength(0);
  });

  it("an unnamed thread stays `codex`, with no rename", async () => {
    const home = homeDir();
    const h = await start(home);
    await h.adapter(THREAD, hello);
    expect((await h.next("agent_up")).proposed_name).toBe("codex");
    // A second thread's name shows once a tick has read the index; that
    // tick also saw this thread, which has no name, so it sent nothing.
    await h.adapter(OTHER, hello);
    writeFileSync(indexOf(home), entry(OTHER, "Sentinel"));
    await vi.waitFor(() =>
      expect(h.of("rename").map((r) => r.agent_ref)).toEqual([OTHER]),
    );
  });

  it("marks a title written after hello as automatic and a later title as chosen", async () => {
    const home = homeDir();
    writeFileSync(indexOf(home), entry(OTHER, "Another thread"));
    const h = await start(home);
    await h.adapter(THREAD, hello);
    expect(await h.next("agent_up")).toMatchObject({
      agent_ref: THREAD,
      proposed_name: "codex",
    });

    appendFileSync(indexOf(home), entry(THREAD, "Fix billing tests"));
    expect(await h.next("rename")).toMatchObject({
      agent_ref: THREAD,
      proposed_name: "Fix billing tests",
      name_chosen: false,
    });

    appendFileSync(indexOf(home), entry(THREAD, "Billing regression"));
    expect(await h.next("rename", 2)).toMatchObject({
      agent_ref: THREAD,
      proposed_name: "Billing regression",
      name_chosen: true,
    });
  });

  it("registers a later title as chosen from the index alone", async () => {
    const home = homeDir();
    writeFileSync(
      indexOf(home),
      entry(THREAD, "Auto") + entry(THREAD, "Named"),
    );
    const h = await start(home);
    await h.adapter(THREAD, hello);
    expect(await h.next("agent_up")).toMatchObject({
      proposed_name: "Named",
      name_chosen: true,
    });
    expect(h.of("rename")).toHaveLength(0);
  });

  it("registers a repeated title as chosen from the index alone (#3652)", async () => {
    const home = homeDir();
    writeFileSync(
      indexOf(home),
      entry(THREAD, "OA Backend Codex") +
        entry(OTHER, "Fix billing tests") +
        entry(THREAD, "OA Backend Codex"),
    );
    const h = await start(home);
    await h.adapter(THREAD, hello);
    expect(await h.next("agent_up")).toMatchObject({
      agent_ref: THREAD,
      proposed_name: "OA Backend Codex",
      name_chosen: true,
    });
    // A thread that only ever got its automatic title stays unnamed.
    await h.adapter(OTHER, hello);
    const auto = await h.next("agent_up", 2);
    expect(auto).toMatchObject({
      agent_ref: OTHER,
      proposed_name: "Fix billing tests",
    });
    expect(auto).not.toHaveProperty("name_chosen");
  });

  it("marks a case-only change observed across ticks and keeps it on reconnect", async () => {
    const home = homeDir();
    const h = await start(home);
    await h.adapter(THREAD, hello);
    await h.next("agent_up");
    writeFileSync(indexOf(home), entry(THREAD, "OA Bus Codex"));
    const r = await h.next("rename");
    expect(r).toMatchObject({
      agent_ref: THREAD,
      proposed_name: "OA Bus Codex",
      name_kind: "chosen",
      name_chosen: false,
    });
    // The file provides just one name after the old entry leaves the window.
    writeFileSync(
      indexOf(home),
      entry(THREAD, "OA Bus Codex") +
        `${"x".repeat(CODEX_INDEX_MAX_BYTES)}\n` +
        entry(THREAD, "OA bus Codex"),
    );
    const renamed = await h.next("rename", 2);
    expect(renamed).toMatchObject({
      proposed_name: "OA bus Codex",
      name_chosen: true,
    });
    h.toDaemon({
      v: 1,
      id: renamed.id,
      type: "renamed",
      agent_ref: THREAD,
      bus_name: "OA bus Codex-2",
    });
    h.hubSock()?.close();
    await h.next("agent_up", 2);
    h.toDaemon(helloOk);
    expect(await h.next("agent_up", 3)).toMatchObject({
      proposed_name: "OA bus Codex",
      name_chosen: true,
    });
    await h.quiet();
    expect(h.of("rename")).toHaveLength(2);
  });

  it("a name from a corrupt or oversized index is ignored", async () => {
    const home = homeDir();
    const h = await start(home);
    await h.adapter(THREAD, hello);
    await h.next("agent_up");
    writeFileSync(indexOf(home), `${"x".repeat(CODEX_INDEX_MAX_BYTES * 2)}\n`);
    appendFileSync(indexOf(home), entry(THREAD, "After junk"));
    await h.next("rename");
    expect(h.of("rename")[0]?.proposed_name).toBe("After junk");
  });

  it("a reconnect picks up a name given while the adapter was away", async () => {
    const home = homeDir();
    const h = await start(home);
    const c = await h.adapter(THREAD, hello);
    await h.next("agent_up");
    c.close();
    writeFileSync(indexOf(home), entry(THREAD, "Back again"));
    await h.adapter(THREAD, hello);
    const r = await h.next("rename");
    expect(r.proposed_name).toBe("Back again");
    expect(h.of("rename")).toHaveLength(1);
  });

  it("a registered name reaches the hub fitted to 64 characters", async () => {
    const h = await start(homeDir(), { named: "n".repeat(200) });
    await h.adapter(THREAD, hello);
    expect((await h.next("agent_up")).proposed_name.length).toBeLessThanOrEqual(
      64,
    );
  });
});
