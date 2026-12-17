// agy S2: the MCP server agy runs speaks for the conversation its hook last
// reported for the agy process above it. A fake process table and a scratch
// bus home only: no real agy runs.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Hello } from "@oa/bus-ipc";
import { describe, expect, it } from "vitest";
import {
  AGY_NOT_JOINED,
  agyHello,
  agyStateDir,
  agyTitle,
  antigravityServer,
  findAgy,
  isAgy,
  NOT_UNDER_AGY,
  nameFromTitle,
  type Proc,
  parseSessionStart,
  readAgyConversation,
  readLinuxProc,
  writeAgyConversation,
} from "../src/antigravity.ts";
import { TOOLS } from "../src/tools.ts";

const REF = "0b7e6a9c-1f2d-4c3b-9a8e-7d6c5b4a3f21";

/** sh (300) under agy (200) under zsh (100); 400 is our server, under agy. */
const TABLE: Record<number, { ppid: number; name: string }> = {
  100: { ppid: 1, name: "-zsh" },
  200: { ppid: 100, name: "/Users/u/.local/bin/agy" },
  300: { ppid: 200, name: "/bin/sh" },
  400: { ppid: 200, name: "node" },
};
const proc: Proc = (pid) => TABLE[pid] ?? null;

const home = () => mkdtempSync(join(tmpdir(), "ob-agy-"));
const conv = { pid: 200, procStart: "t0", conversationId: REF, cwd: "/w" };

async function connected(
  deps: Parameters<typeof antigravityServer>[0],
): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await antigravityServer(deps).connect(a);
  const client = new Client({ name: "agy", version: "1.5.17" });
  await client.connect(b);
  return client;
}

const textOf = (r: Awaited<ReturnType<Client["callTool"]>>) =>
  (r.content as { text: string }[])[0]?.text;

describe("findAgy", () => {
  it("walks the parent chain to the nearest agy", () => {
    expect(findAgy(300, proc)).toBe(200);
    expect(findAgy(400, proc)).toBe(200);
    expect(findAgy(200, proc)).toBe(200);
  });

  it("finds none above a process agy did not start", () => {
    expect(findAgy(100, proc)).toBeUndefined();
    expect(findAgy(999, proc)).toBeUndefined();
  });

  it("stops at a loop in the table", () => {
    expect(findAgy(5, () => ({ ppid: 5, name: "x" }))).toBeUndefined();
  });

  it("matches Antigravity Desktop language_server and refuses unrelated binaries", () => {
    for (const good of [
      "agy",
      "/Users/u/.local/bin/agy",
      "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
      "/Users/u/Applications/Antigravity.app/Contents/Resources/bin/language_server",
      "/Applications/Antigravity Beta.app/Contents/Resources/bin/language_server",
      "/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm",
      "/usr/share/antigravity/resources/bin/language_server",
      "/opt/Antigravity/resources/bin/language_server_linux_x64",
    ])
      expect(isAgy(good), good).toBe(true);

    for (const bad of [
      "",
      "language_server",
      "/usr/local/bin/language_server",
      "/Applications/Windsurf.app/Contents/Resources/bin/language_server",
      "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
      "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper",
      "/Applications/Antigravity.app/Contents/Resources/bin/agy-desktop-helper",
      "/tmp/my-antigravity-dir/language_server",
      "agy-helper",
      // Trailing separators are rejected.
      "/Users/u/.local/bin/agy/",
      "/Applications/Antigravity.app/Contents/Resources/bin/language_server/",
      "/Applications/Antigravity.app/Contents/Resources/bin/language_server\\",
      // `..` traversal paths are normalized/rejected before matching.
      "/Applications/Antigravity.app/../../usr/local/bin/language_server",
      "/Antigravity.app/../evil/language_server",
      "../Antigravity.app/Contents/Resources/bin/language_server",
      "../agy",
    ])
      expect(isAgy(bad), bad).toBe(false);

    const desktop: Record<number, { ppid: number; name: string }> = {
      10: {
        ppid: 1,
        name: "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
      },
      20: {
        ppid: 10,
        name: "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
      },
      30: { ppid: 20, name: "zsh" },
      40: { ppid: 20, name: "node" },
    };
    const p: Proc = (pid) => desktop[pid] ?? null;
    expect(findAgy(30, p)).toBe(20);
    expect(findAgy(40, p)).toBe(20);
    expect(findAgy(10, p)).toBeUndefined();
  });

  it("readLinuxProc resolves /proc/<pid>/exe and strips trailing (deleted)", () => {
    const fakeProc = (comm: string, exe?: string) =>
      readLinuxProc(42, {
        readFile: (path) => {
          if (path === "/proc/42/stat")
            return "42 (language_server) S 10 42 42";
          if (path === "/proc/42/comm") return `${comm}\n`;
          throw new Error("ENOENT");
        },
        readlink: () => {
          if (exe === undefined) throw new Error("EACCES");
          return exe;
        },
      });

    // Truncated 15-char comm resolves to full Desktop binary path.
    const desktop = fakeProc(
      "language_server",
      "/opt/Antigravity/resources/bin/language_server_linux_x64",
    );
    expect(desktop).toEqual({
      ppid: 10,
      name: "/opt/Antigravity/resources/bin/language_server_linux_x64",
    });
    expect(isAgy(desktop?.name ?? "")).toBe(true);

    // Trailing ` (deleted)` from upgraded/unlinked binary is stripped.
    const deleted = fakeProc(
      "language_server",
      "/opt/Antigravity/resources/bin/language_server_linux_x64 (deleted)",
    );
    expect(deleted).toEqual({
      ppid: 10,
      name: "/opt/Antigravity/resources/bin/language_server_linux_x64",
    });
    expect(isAgy(deleted?.name ?? "")).toBe(true);

    // Symlinked CLI `agy` keeps `comm` when `exe` is not an Antigravity binary.
    const symlinkCli = fakeProc("agy", "/usr/bin/node (deleted)");
    expect(symlinkCli).toEqual({ ppid: 10, name: "agy" });
    expect(isAgy(symlinkCli?.name ?? "")).toBe(true);

    // Unrelated language_server with ` (deleted)` still refuses isAgy.
    const unrelated = fakeProc(
      "language_server",
      "/usr/local/bin/language_server (deleted)",
    );
    expect(unrelated).toEqual({
      ppid: 10,
      name: "/usr/local/bin/language_server",
    });
    expect(isAgy(unrelated?.name ?? "")).toBe(false);

    // Unreadable /proc/<pid>/exe falls back to comm.
    expect(fakeProc("agy", undefined)).toEqual({ ppid: 10, name: "agy" });
  });
});

describe("parseSessionStart", () => {
  it("reads conversationId, cwd and workspacePaths", () => {
    const p = parseSessionStart(
      JSON.stringify({
        conversationId: REF,
        cwd: "/w/app",
        workspacePaths: ["/w", "rel"],
        transcriptPath: "/t",
        hookEventName: "SessionStart",
      }),
    );
    expect(p).toEqual({
      conversationId: REF,
      cwd: "/w/app",
      workspacePaths: ["/w"],
    });
  });

  it("falls back to the first workspace for the cwd", () => {
    expect(
      parseSessionStart(
        JSON.stringify({ conversationId: REF, workspacePaths: ["/w"] }),
      )?.cwd,
    ).toBe("/w");
  });

  it("refuses a payload without a conversation or a folder", () => {
    expect(parseSessionStart("not json")).toBeUndefined();
    expect(parseSessionStart("[]")).toBeUndefined();
    expect(parseSessionStart(JSON.stringify({ cwd: "/w" }))).toBeUndefined();
    expect(
      parseSessionStart(JSON.stringify({ conversationId: REF, cwd: "rel" })),
    ).toBeUndefined();
  });
});

describe("the conversation record", () => {
  it("round-trips, 0600, and drops records of agy processes that are gone", () => {
    const h = home();
    writeAgyConversation(h, { ...conv, pid: 777 }, () => true);
    writeAgyConversation(h, conv, (pid) => pid !== 777);
    expect(readAgyConversation(h, 200)).toEqual(conv);
    expect(statSync(join(agyStateDir(h), "200.json")).mode & 0o777).toBe(0o600);
    // #3593: the shown-last record and the conversation's own.
    expect(readdirSync(agyStateDir(h)).sort()).toEqual([
      `200.conv.${conv.conversationId}.json`,
      "200.json",
    ]);

    const chosen = {
      ...conv,
      name: "OA Routes - title check",
      nameChosen: true as const,
    };
    writeAgyConversation(h, chosen, () => true);
    expect(readAgyConversation(h, 200)).toEqual(chosen);
  });

  it("keeps a record per conversation of one agy process, and drops them with the process (#3593)", () => {
    const h = home();
    const other = "5d1c9e2a-3b4f-4a6d-8e7f-0a1b2c3d4e5f";
    writeAgyConversation(h, conv, () => true);
    writeAgyConversation(h, { ...conv, conversationId: other }, () => true);
    expect(readAgyConversation(h, 200)?.conversationId).toBe(other);
    expect(readdirSync(agyStateDir(h)).sort()).toEqual([
      `200.conv.${conv.conversationId}.json`,
      `200.conv.${other}.json`,
      "200.json",
    ]);
    writeAgyConversation(h, { ...conv, pid: 300 }, (pid) => pid !== 200);
    expect(readdirSync(agyStateDir(h)).sort()).toEqual([
      `300.conv.${conv.conversationId}.json`,
      "300.json",
    ]);
  });

  it("a record of an earlier process on a reused pid is dropped, and never read (#3593)", () => {
    const h = home();
    const old = { ...conv, procStart: "t-old" };
    writeAgyConversation(h, old, () => true);
    const next = "5d1c9e2a-3b4f-4a6d-8e7f-0a1b2c3d4e5f";
    writeAgyConversation(h, { ...conv, conversationId: next }, () => true);
    expect(readdirSync(agyStateDir(h)).sort()).toEqual([
      `200.conv.${next}.json`,
      "200.json",
    ]);
    expect(readAgyConversation(h, 200, conv.conversationId)).toBeUndefined();
    expect(readAgyConversation(h, 200, next)?.procStart).toBe("t0");
    // An id that is no file name part reads nothing.
    expect(readAgyConversation(h, 200, "../200")).toBeUndefined();
  });

  it("is never read through a symlink, nor for another pid", () => {
    const h = home();
    mkdirSync(agyStateDir(h), { recursive: true });
    const elsewhere = join(h, "x.json");
    writeFileSync(elsewhere, JSON.stringify(conv));
    symlinkSync(elsewhere, join(agyStateDir(h), "200.json"));
    expect(readAgyConversation(h, 200)).toBeUndefined();
    writeFileSync(join(agyStateDir(h), "201.json"), JSON.stringify(conv));
    expect(readAgyConversation(h, 201)).toBeUndefined();
  });
});

describe("names", () => {
  it("makes a bus name of a title, else none", () => {
    expect(nameFromTitle("Fix the Login Bug!")).toBe("fix-the-login-bug");
    expect(nameFromTitle("")).toBeUndefined();
    expect(nameFromTitle("?")).toBeUndefined();
  });

  it("reads agy's title read-only, and none when the store is missing", async () => {
    const db = join(home(), "conversation_summaries.db");
    const w = new DatabaseSync(db);
    w.exec(
      "CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '')",
    );
    w.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(
      REF,
      "Bus check",
    );
    w.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(
      "other",
      "",
    );
    w.close();
    expect(await agyTitle(REF, db)).toBe("Bus check");
    expect(await agyTitle("other", db)).toBeUndefined();
    expect(await agyTitle(REF, join(home(), "none.db"))).toBeUndefined();
  });

  it("proposes agy until a title is known, forwards name_chosen only when chosen, and fits long names", () => {
    const plain = agyHello(conv);
    expect(plain).toMatchObject({
      kind: "antigravity",
      agent_ref: REF,
      pid: 200,
      cwd: "/w",
      proposed_name: "agy",
      attest: { proc_start: "t0" },
    });
    expect(plain).not.toHaveProperty("name_chosen");

    const auto = agyHello({ ...conv, name: "bus-check" });
    expect(auto?.proposed_name).toBe("bus-check");
    expect(auto).not.toHaveProperty("name_chosen");

    const chosen = agyHello({
      ...conv,
      name: "OA Routes - title check",
      nameChosen: true,
    });
    expect(chosen).toMatchObject({
      proposed_name: "OA Routes - title check",
      name_chosen: true,
    });

    const long = agyHello({
      ...conv,
      name: "n".repeat(120),
      nameChosen: true,
    });
    expect(long?.proposed_name).toBe("n".repeat(64));
    expect(long?.name_chosen).toBe(true);
  });
});

describe("oa-bus mcp antigravity", () => {
  const unused = () => Promise.reject(new Error("unused"));

  it("lists the bus tools", async () => {
    const client = await connected({
      busHome: home,
      procStart: () => "t0",
      connect: unused,
      proc,
      ppid: 200,
    });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    await client.close();
  });

  it("says hello for the conversation the hook last reported for its agy", async () => {
    const h = home();
    writeAgyConversation(h, conv);
    const hellos: Hello[] = [];
    const client = await connected({
      busHome: () => h,
      procStart: () => "t0",
      connect: (hello) => {
        hellos.push(hello);
        return Promise.reject(new Error("daemon down"));
      },
      proc,
      ppid: 200,
    });
    const r = await client.callTool({ name: "self", arguments: {} });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe(
      "The bus daemon did not respond. Run `oa-bus doctor` to check the connection.",
    );
    expect(hellos[0]).toMatchObject({
      kind: "antigravity",
      agent_ref: REF,
      pid: 200,
      attest: { proc_start: "t0" },
    });
    await client.close();
  });

  it("a call that names its conversation in _meta speaks as that conversation, parent and subagent alike (#3593)", async () => {
    const h = home();
    const child = "5d1c9e2a-3b4f-4a6d-8e7f-0a1b2c3d4e5f";
    // The parent joined first, the subagent's hook ran after: child is shown last.
    writeAgyConversation(h, conv);
    writeAgyConversation(h, { ...conv, conversationId: child });
    const hellos: Hello[] = [];
    const client = await connected({
      busHome: () => h,
      procStart: () => "t0",
      connect: (hello) => {
        hellos.push(hello);
        return Promise.reject(new Error("daemon down"));
      },
      proc,
      ppid: 200,
    });
    const as = (id: string) =>
      client.callTool({
        name: "self",
        arguments: {},
        _meta: { "antigravity.google/conversation_id": id },
      });
    await as(REF);
    await as(child);
    await as(REF);
    expect(hellos.map((x) => x.agent_ref)).toEqual([REF, child, REF]);
    // A conversation that never joined is not joined, and not the shown-last one.
    const r = await as("9a9a9a9a-0000-4000-8000-000000000001");
    expect(textOf(r)).toContain("hasn't joined");
    expect(hellos).toHaveLength(3);
    // No _meta with two live: not attributable, so nothing is said to the daemon.
    const un = await client.callTool({ name: "self", arguments: {} });
    expect(un.isError).toBe(true);
    expect(textOf(un)).toContain("couldn't be attributed");
    expect(hellos).toHaveLength(3);
    // Malformed ids are refused too, and nothing connects.
    for (const bad of [42, null, "", "a/b", "a b", "x".repeat(129), ["a"]]) {
      const m = await client.callTool({
        name: "self",
        arguments: {},
        _meta: { "antigravity.google/conversation_id": bad },
      });
      expect(m.isError).toBe(true);
      expect(textOf(m)).toContain("couldn't be attributed");
    }
    expect(hellos).toHaveLength(3);
    await client.close();
  });

  it("malformed _meta is refused even with one live conversation (#3593)", async () => {
    const h = home();
    writeAgyConversation(h, conv, () => true);
    const hellos: Hello[] = [];
    const client = await connected({
      busHome: () => h,
      procStart: () => "t0",
      connect: (hello) => {
        hellos.push(hello);
        return Promise.reject(new Error("daemon down"));
      },
      proc,
      ppid: 200,
    });
    const m = await client.callTool({
      name: "self",
      arguments: {},
      _meta: { "antigravity.google/conversation_id": 42 },
    });
    expect(textOf(m)).toContain("couldn't be attributed");
    expect(hellos).toHaveLength(0);
    await client.close();
  });

  it("a dotted or colon id joins like any other: it counts, and a named call resolves to its own record (#3593)", async () => {
    const h = home();
    const dotted = "ses_1.2:3-x";
    writeAgyConversation(h, conv, () => true);
    writeAgyConversation(h, { ...conv, conversationId: dotted }, () => true);
    // No file name made of the id leaves the state dir, and none is lost.
    expect(readdirSync(agyStateDir(h)).sort()).toEqual([
      `200.conv.${REF}.json`,
      expect.stringMatching(/^200\.convx\.[0-9a-f]{64}\.json$/),
      "200.json",
    ]);
    expect(readAgyConversation(h, 200, dotted)?.conversationId).toBe(dotted);
    expect(readAgyConversation(h, 200, "ses_1.2:3-y")).toBeUndefined();
    const hellos: Hello[] = [];
    const client = await connected({
      busHome: () => h,
      procStart: () => "t0",
      connect: (hello) => {
        hellos.push(hello);
        return Promise.reject(new Error("daemon down"));
      },
      proc,
      ppid: 200,
    });
    // Two joined, none named: refused before any daemon connection.
    const un = await client.callTool({ name: "self", arguments: {} });
    expect(textOf(un)).toContain("couldn't be attributed");
    expect(hellos).toHaveLength(0);
    await client.callTool({
      name: "self",
      arguments: {},
      _meta: { "antigravity.google/conversation_id": dotted },
    });
    expect(hellos[0]?.agent_ref).toBe(dotted);
    // A pid reused by another process drops the dotted record too.
    writeAgyConversation(h, { ...conv, procStart: "t1" }, () => true);
    expect(readAgyConversation(h, 200, dotted)).toBeUndefined();
    await client.close();
  });

  it("ids that differ only in case are two records, on any volume (#3593)", async () => {
    const h = home();
    writeAgyConversation(h, { ...conv, conversationId: "abc" }, () => true);
    writeAgyConversation(h, { ...conv, conversationId: "ABC" }, () => true);
    const names = readdirSync(agyStateDir(h)).sort();
    // Distinct even when compared without case: a lowercase name and a hash.
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);
    expect(names).toContain("200.conv.abc.json");
    expect(readAgyConversation(h, 200, "abc")?.conversationId).toBe("abc");
    expect(readAgyConversation(h, 200, "ABC")?.conversationId).toBe("ABC");
    const hellos: Hello[] = [];
    const client = await connected({
      busHome: () => h,
      procStart: () => "t0",
      connect: (hello) => {
        hellos.push(hello);
        return Promise.reject(new Error("daemon down"));
      },
      proc,
      ppid: 200,
    });
    const un = await client.callTool({ name: "self", arguments: {} });
    expect(textOf(un)).toContain("couldn't be attributed");
    expect(hellos).toHaveLength(0);
    for (const id of ["abc", "ABC"])
      await client.callTool({
        name: "self",
        arguments: {},
        _meta: { "antigravity.google/conversation_id": id },
      });
    expect(hellos.map((x) => x.agent_ref)).toEqual(["abc", "ABC"]);
    await client.close();
  });

  it("without _meta: no current record is not joined, and the one there is is used, not <pid>.json (#3593)", async () => {
    const h = home();
    const other = "5d1c9e2a-3b4f-4a6d-8e7f-0a1b2c3d4e5f";
    // Only a shown-last file: no conversation record, so not joined.
    mkdirSync(agyStateDir(h), { recursive: true });
    writeFileSync(
      join(agyStateDir(h), "200.json"),
      JSON.stringify({ ...conv, conversationId: other }),
    );
    const hellos: Hello[] = [];
    const client = await connected({
      busHome: () => h,
      procStart: () => "t0",
      connect: (hello) => {
        hellos.push(hello);
        return Promise.reject(new Error("daemon down"));
      },
      proc,
      ppid: 200,
    });
    const none = await client.callTool({ name: "self", arguments: {} });
    expect(textOf(none)).toContain("hasn't joined");
    expect(hellos).toHaveLength(0);
    // One current record; the shown-last file now names another conversation.
    writeAgyConversation(h, conv, () => true);
    writeFileSync(
      join(agyStateDir(h), "200.json"),
      JSON.stringify({ ...conv, conversationId: other }),
    );
    await client.callTool({ name: "self", arguments: {} });
    expect(hellos[0]?.agent_ref).toBe(REF);
    await client.close();
  });

  it("a call without _meta keeps speaking as the one conversation with a current record (#3593)", async () => {
    const h = home();
    // A record of an earlier process on this pid does not make two.
    writeAgyConversation(h, { ...conv, procStart: "t-old" }, () => true);
    writeAgyConversation(h, conv, () => true);
    const hellos: Hello[] = [];
    const client = await connected({
      busHome: () => h,
      procStart: () => "t0",
      connect: (hello) => {
        hellos.push(hello);
        return Promise.reject(new Error("daemon down"));
      },
      proc,
      ppid: 200,
    });
    await client.callTool({ name: "self", arguments: {} });
    expect(hellos[0]?.agent_ref).toBe(REF);
    await client.close();
  });

  it("refuses a server no agy started", async () => {
    const client = await connected({
      busHome: home,
      procStart: () => "t0",
      connect: unused,
      proc,
      ppid: 100,
    });
    const r = await client.callTool({ name: "list_agents", arguments: {} });
    expect(textOf(r)).toBe(NOT_UNDER_AGY);
    await client.close();
  });

  it("is not joined before the hook ran, or when the pid was reused", async () => {
    const h = home();
    let start = "t0";
    const client = await connected({
      busHome: () => h,
      procStart: () => start,
      connect: unused,
      proc,
      ppid: 200,
    });
    let r = await client.callTool({ name: "self", arguments: {} });
    expect(textOf(r)).toBe(AGY_NOT_JOINED);
    writeAgyConversation(h, conv);
    start = "t1";
    r = await client.callTool({ name: "self", arguments: {} });
    expect(textOf(r)).toBe(AGY_NOT_JOINED);
    await client.close();
  });
});
