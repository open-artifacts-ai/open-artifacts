// #3386: an Antigravity (/rename) session counts as person-named on the bus.
// Person renames live in `<agy app data>/history.jsonl` (type "slash_command",
// display "/rename <name>"); automatic summaries never count as chosen.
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
import { type AgyConversation, agyHello } from "@oa/bus-adapter-claude-code";
import { connectDaemon } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGY_HISTORY_MAX_BYTES,
  agyAnnotationTitle,
  agyRenamedName,
  agyRenamedNames,
} from "../src/agy-names.ts";
import { agyStartingRef } from "../src/agy-procs.ts";
import { attest } from "../src/attest.ts";
import type { DaemonDeps } from "../src/index.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(stopAll);

const A = "0b7e6a9c-1f2d-4c3b-9a8e-7d6c5b4a3f21";
const B = "5d1c9e2a-3b4f-4a6d-8e7f-0a1b2c3d4e5f";
const AGY = 4242;
const S0 = agyStartingRef(AGY, "t0");

const cliDir = () => mkdtempSync(join(tmpdir(), "ob-agyn-"));
const historyOf = (dir: string) => join(dir, "history.jsonl");
const annotationOf = (dir: string, id: string) => {
  mkdirSync(join(dir, "annotations"), { recursive: true });
  return join(dir, "annotations", `${id}.pbtxt`);
};
const writeAnnotation = (dir: string, id: string, body: string) =>
  writeFileSync(annotationOf(dir, id), body);
const slashNoId = (display: string, workspace = "/w/app") =>
  `${JSON.stringify({
    display,
    timestamp: Date.now(),
    workspace,
    type: "slash_command",
  })}\n`;
const slash = (conversationId: string, display: string) =>
  `${JSON.stringify({
    display,
    timestamp: Date.now(),
    workspace: "/w/app",
    conversationId,
    type: "slash_command",
  })}\n`;
const promptLine = (conversationId: string, display: string) =>
  `${JSON.stringify({
    display,
    timestamp: Date.now(),
    workspace: "/w/app",
    conversationId,
  })}\n`;

describe("agyRenamedNames (#3386)", () => {
  it("reads /rename slash commands, latest wins per conversation, ignores non-slash prompts and other commands", () => {
    const dir = cliDir();
    writeFileSync(
      historyOf(dir),
      promptLine(A, "/rename Not A Slash Command") +
        slash(A, "/remote-control") +
        slash(A, "/rename OA Roles") +
        slash(B, "/rename   OA Routes - title check  ") +
        slash(A, "/rename OA Roles - publisher on pages") +
        slash(B, "/rename") +
        slash(B, "/rename   ") +
        slash(B, "/rename-extra ignored") +
        promptLine(B, "regular message"),
    );
    const names = agyRenamedNames(dir);
    expect(names.get(A)).toBe("OA Roles - publisher on pages");
    expect(names.get(B)).toBe("OA Routes - title check");
    expect(names.size).toBe(2);
  });

  it("a missing file, missing directory, or directory at history.jsonl is no names", () => {
    const dir = cliDir();
    expect(agyRenamedNames(dir).size).toBe(0);
    mkdirSync(historyOf(dir));
    expect(agyRenamedNames(dir).size).toBe(0);
    rmSync(dir, { recursive: true });
    expect(agyRenamedNames(dir).size).toBe(0);
  });

  it("skips bad, partial, non-object and missing-conversationId lines", () => {
    const dir = cliDir();
    writeFileSync(
      historyOf(dir),
      `not json\n[1]\nnull\n${JSON.stringify({ type: "slash_command", display: "/rename NoId" })}\n${JSON.stringify({ type: "slash_command", conversationId: "", display: "/rename EmptyId" })}\n${slash(A, "/rename Kept")}{"display":"/rename Cut`,
    );
    const names = agyRenamedNames(dir);
    expect(names.get(A)).toBe("Kept");
    expect(names.size).toBe(1);
  });

  it("reads only the last 1 MB, dropping the cut first line", () => {
    const dir = cliDir();
    const pad = promptLine("pad", "p".repeat(900)).repeat(
      Math.ceil((AGY_HISTORY_MAX_BYTES * 2) / 900),
    );
    writeFileSync(
      historyOf(dir),
      slash(A, "/rename Old") +
        slash(B, "/rename Evicted") +
        pad +
        slash(A, "/rename New"),
    );
    const names = agyRenamedNames(dir);
    expect(names.get(A)).toBe("New");
    expect(names.has(B)).toBe(false);
  });

  it("handles a single oversized line over 1 MB without a newline safely", () => {
    const dir = cliDir();
    writeFileSync(historyOf(dir), `${"x".repeat(AGY_HISTORY_MAX_BYTES + 100)}`);
    expect(agyRenamedNames(dir).size).toBe(0);
  });

  it("refuses a FIFO without blocking, a symlink, another owner, world-writable, and shared-group-writable files", () => {
    const fifoDir = cliDir();
    execFileSync("mkfifo", [historyOf(fifoDir)]);
    expect(agyRenamedNames(fifoDir).size).toBe(0);

    const symDir = cliDir();
    writeFileSync(join(symDir, "real"), slash(A, "/rename Sym"));
    symlinkSync(join(symDir, "real"), historyOf(symDir));
    expect(agyRenamedNames(symDir).size).toBe(0);

    const ownDir = cliDir();
    writeFileSync(historyOf(ownDir), slash(A, "/rename Own"));
    const me = process.getuid?.() ?? 0;
    expect(agyRenamedNames(ownDir, { uid: me }).get(A)).toBe("Own");
    expect(agyRenamedNames(ownDir, { uid: me + 1 }).size).toBe(0);

    const worldDir = cliDir();
    writeFileSync(historyOf(worldDir), slash(A, "/rename World"));
    chmodSync(historyOf(worldDir), 0o666);
    const privGroup = { gid: process.getgid?.(), isPrivate: () => true };
    expect(agyRenamedNames(worldDir, { group: privGroup }).size).toBe(0);

    const grpDir = cliDir();
    writeFileSync(historyOf(grpDir), slash(A, "/rename Group"));
    chmodSync(historyOf(grpDir), 0o664);
    const gid = process.getgid?.();
    expect(
      agyRenamedNames(grpDir, { group: { gid, isPrivate: () => true } }).get(A),
    ).toBe("Group");
    expect(
      agyRenamedNames(grpDir, { group: { gid, isPrivate: () => false } }).size,
    ).toBe(0);
    expect(
      agyRenamedNames(grpDir, {
        group: { gid: (gid ?? 0) + 1, isPrivate: () => true },
      }).size,
    ).toBe(0);
  });

  it("resolves a pre-conversation /rename (missing conversationId in history.jsonl) via annotations/<id>.pbtxt and workspace", () => {
    const dir = cliDir();
    // Exact Antigravity 1.5.20 behavior when /rename runs before the first prompt:
    // history.jsonl records the slash_command without conversationId, then agy
    // creates the conversation and writes annotations/<id>.pbtxt immediately.
    writeFileSync(
      historyOf(dir),
      slashNoId("/rename agy link demo", "/w/app") +
        promptLine(A, "Link test from OA Manager L."),
    );
    writeAnnotation(dir, A, 'title:"agy link demo"');
    // Unrenamed concurrent session B in the same workspace (no annotation or auto title).
    writeAnnotation(dir, B, 'title:"Publishing Test Page and Comment"');

    const names = agyRenamedNames(dir, {
      candidates: [
        { ref: A, cwd: "/w/app" },
        { ref: B, cwd: "/w/app" },
      ],
    });
    expect(names.get(A)).toBe("agy link demo");
    expect(names.has(B)).toBe(false);
    expect(agyRenamedName(dir, A, "/w/app")).toBe("agy link demo");
    expect(agyRenamedName(dir, B, "/w/app")).toBeUndefined();

    // Another workspace with the same auto-generated title does not steal the rename.
    expect(agyRenamedName(dir, A, "/w/other")).toBeUndefined();

    // Symlinked workspace paths resolve identically.
    const realWs = mkdtempSync(join(tmpdir(), "ob-agws-real-"));
    const linkWs = `${realWs}-link`;
    symlinkSync(realWs, linkWs);
    const symWsDir = cliDir();
    writeFileSync(historyOf(symWsDir), slashNoId("/rename Link Demo", realWs));
    writeAnnotation(symWsDir, A, 'title:"Link Demo"');
    expect(agyRenamedName(symWsDir, A, linkWs)).toBe("Link Demo");

    // Direct conversationId /rename later in the same session overrides the earlier pre-conversation rename.
    appendFileSync(historyOf(dir), slash(A, "/rename Later Direct Name"));
    writeAnnotation(dir, A, 'title:"Later Direct Name"');
    expect(agyRenamedName(dir, A, "/w/app")).toBe("Later Direct Name");
  });

  it("decodes protobuf text escapes (quotes, backslashes, octal UTF-8) and trailing fields in annotations/<id>.pbtxt", () => {
    const dir = cliDir();
    // Go prototext encodes é (U+00E9) as \303\251 and — (U+2014) as \342\200\224.
    writeAnnotation(
      dir,
      A,
      'title:"Caf\\303\\251 \\"demo\\" \\342\\200\\224 \\\\1"  last_user_view_time:{seconds:1795915634  nanos:794000000}',
    );
    expect(agyAnnotationTitle(dir, A)).toBe('Café "demo" — \\1');
    writeFileSync(
      historyOf(dir),
      slashNoId('/rename Café "demo" — \\1', "/w/app"),
    );
    expect(agyRenamedName(dir, A, "/w/app")).toBe('Café "demo" — \\1');
  });

  it("refuses path traversal, symlinks, FIFOs, and unsafe permissions on annotations/", () => {
    const dir = cliDir();
    writeFileSync(historyOf(dir), slashNoId("/rename Safe", "/w/app"));
    writeFileSync(join(dir, "escape.pbtxt"), 'title:"Safe"');
    expect(agyAnnotationTitle(dir, "../escape")).toBeUndefined();
    expect(agyAnnotationTitle(dir, "..")).toBeUndefined();

    const symFileDir = cliDir();
    writeFileSync(join(symFileDir, "real.pbtxt"), 'title:"Safe"');
    mkdirSync(join(symFileDir, "annotations"));
    symlinkSync(
      join(symFileDir, "real.pbtxt"),
      join(symFileDir, "annotations", `${A}.pbtxt`),
    );
    expect(agyAnnotationTitle(symFileDir, A)).toBeUndefined();

    const symDirParent = cliDir();
    const realAnn = mkdtempSync(join(tmpdir(), "ob-agann-"));
    writeFileSync(join(realAnn, `${A}.pbtxt`), 'title:"Safe"');
    symlinkSync(realAnn, join(symDirParent, "annotations"));
    expect(agyAnnotationTitle(symDirParent, A)).toBeUndefined();

    const fifoDir = cliDir();
    mkdirSync(join(fifoDir, "annotations"));
    execFileSync("mkfifo", [join(fifoDir, "annotations", `${A}.pbtxt`)]);
    expect(agyAnnotationTitle(fifoDir, A)).toBeUndefined();

    const worldDir = cliDir();
    writeAnnotation(worldDir, A, 'title:"Safe"');
    chmodSync(join(worldDir, "annotations", `${A}.pbtxt`), 0o666);
    const privGroup = { gid: process.getgid?.(), isPrivate: () => true };
    expect(
      agyAnnotationTitle(worldDir, A, { group: privGroup }),
    ).toBeUndefined();
  });
});

const os = {
  alive: new Set<number>(),
  comm: new Map<number, string>(),
  start: new Map<number, string>(),
};

const helloOk = (
  caps: string[] = [BUS_CAPS.ids, BUS_CAPS.mailbox, BUS_CAPS.nameChosen],
) => ({
  id: "w",
  type: "hello_ok" as const,
  machine_id: "1".repeat(16),
  machine_label: "laptop",
  server_version: "1",
  caps,
});

const files = () => ({
  agentsFile: join(
    mkdtempSync(join(tmpdir(), "ob-ag3386-")),
    "antigravity-agents.json",
  ),
  announcedFile: join(mkdtempSync(join(tmpdir(), "ob-an3386-")), "a.json"),
});

async function setup(
  cliHome: string,
  over: {
    caps?: string[];
    agentsFile?: string;
    announcedFile?: string;
    discover?: boolean;
    home?: string;
  } = {},
  fresh = true,
) {
  if (fresh) {
    os.alive = new Set([AGY]);
    os.comm = new Map([[AGY, "/Users/u/.local/bin/agy"]]);
    os.start = new Map([[AGY, "t0"]]);
  }
  const busHome = over.home ?? mkdtempSync(join(tmpdir(), "ob-agbh-"));
  const deps: Partial<DaemonDeps> = {
    ...(over.announcedFile ? { announcedFile: over.announcedFile } : {}),
    attest: (hello) =>
      attest(hello, {
        comm: (pid) => os.comm.get(pid) ?? null,
        procStart: (pid) => os.start.get(pid) ?? null,
      }),
    antigravity: {
      cliHome,
      isRunning: (pid) => os.alive.has(pid),
      procStart: (pid) => os.start.get(pid) ?? null,
      comm: (pid) => os.comm.get(pid) ?? null,
      procStartTtlMs: 0,
      ...(over.agentsFile ? { agentsFile: over.agentsFile } : {}),
      ...(over.discover
        ? {
            discover: true,
            home: busHome,
            pluginHome: () => ({ home: busHome, pinned: true }),
            pids: () => [...os.alive].map((pid) => ({ pid, ppid: 1 })),
            cwdOf: () => "/w/app",
          }
        : {}),
    },
    claude: { syncMs: 20 },
  };
  const h = await daemonHarness(deps);
  h.toDaemon(helloOk(over.caps));
  await h.quiet();
  const hook = async (c: Partial<AgyConversation> = {}) => {
    const frame = agyHello({
      pid: AGY,
      procStart: "t0",
      conversationId: A,
      cwd: "/w/app",
      ...c,
    });
    if (!frame) throw new Error("no hello");
    const client = await connectDaemon({ path: h.socketPath, hello: frame });
    client.close();
    return client.welcome;
  };
  return { h, hook, busHome };
}

describe("Antigravity /rename on the bus (#3386)", () => {
  it("registers an automatic title without name_chosen and sends no rename", async () => {
    const dir = cliDir();
    writeFileSync(historyOf(dir), promptLine(A, "check the routes"));
    const { h, hook } = await setup(dir);
    await hook({ name: "red-line-route-policy-fix" });
    const up = await h.next("agent_up");
    expect(up).toMatchObject({
      agent_ref: A,
      kind: "antigravity",
      proposed_name: "red-line-route-policy-fix",
    });
    expect(up).not.toHaveProperty("name_chosen");
    h.daemon.syncNow();
    await h.quiet();
    expect(h.of("rename")).toHaveLength(0);
  });

  it("sends a chosen rename when /rename appears in history.jsonl, and follows a second /rename", async () => {
    const dir = cliDir();
    const { h, hook } = await setup(dir);
    await hook({ name: "auto-summary" });
    const up = await h.next("agent_up");
    expect(up).not.toHaveProperty("name_chosen");

    writeFileSync(historyOf(dir), slash(A, "/rename OA Routes - title check"));
    const r1 = await h.next("rename");
    expect(r1).toMatchObject({
      agent_ref: A,
      proposed_name: "OA Routes - title check",
      name_kind: "chosen",
      name_chosen: true,
    });
    h.toDaemon({
      v: 1,
      id: r1.id,
      type: "renamed",
      agent_ref: A,
      bus_name: "OA Routes - title check",
    });

    appendFileSync(
      historyOf(dir),
      slash(A, "/rename OA Roles - publisher on pages"),
    );
    const r2 = await h.next("rename", 2);
    expect(r2).toMatchObject({
      agent_ref: A,
      proposed_name: "OA Roles - publisher on pages",
      name_kind: "chosen",
      name_chosen: true,
    });
  });

  it("re-announces name_chosen when the person picks the name the session already holds", async () => {
    const dir = cliDir();
    const { h, hook } = await setup(dir);
    await hook({ name: "bus-check" });
    const first = await h.next("agent_up");
    expect(first).not.toHaveProperty("name_chosen");

    writeFileSync(historyOf(dir), slash(A, "/rename bus-check"));
    const second = await h.next("agent_up", 2);
    expect(second).toMatchObject({
      agent_ref: A,
      proposed_name: "bus-check",
      name_chosen: true,
    });
    expect(h.of("rename")).toHaveLength(0);
  });

  it("keeps the person-chosen name and name_chosen across hub reconnect and daemon restart, even after history rollover", async () => {
    const dir = cliDir();
    const f = files();
    const one = await setup(dir, f);
    await one.hook();
    await one.h.next("agent_up");

    writeFileSync(historyOf(dir), slash(A, "/rename OA Routes - title check"));
    const r = await one.h.next("rename");
    one.h.toDaemon({
      v: 1,
      id: r.id,
      type: "renamed",
      agent_ref: A,
      bus_name: "OA Routes - title check",
    });
    one.h.daemon.syncNow();
    await one.h.quiet();

    // Hub reconnect keeps name_chosen: true on agent_up.
    one.h.hubSock()?.close();
    await one.h.next("agent_up", 2);
    one.h.toDaemon(helloOk());
    expect(await one.h.next("agent_up", 3)).toMatchObject({
      agent_ref: A,
      proposed_name: "OA Routes - title check",
      name_chosen: true,
    });

    // History rolls past 1 MB before daemon restart.
    writeFileSync(
      historyOf(dir),
      `${"x".repeat(AGY_HISTORY_MAX_BYTES + 100)}\n`,
    );
    await stopAll();

    // Daemon restarts and takes back the still-running agy process.
    const two = await setup(dir, f, false);
    await vi.waitFor(() =>
      expect(
        two.h
          .of("agent_up")
          .some(
            (u) =>
              u.agent_ref === A &&
              u.proposed_name === "OA Routes - title check" &&
              u.name_chosen === true,
          ),
      ).toBe(true),
    );
    expect(two.h.of("rename")).toHaveLength(0);
  });

  it("resuming a renamed conversation in a new agy process keeps the chosen name over a starting agy-2 record", async () => {
    const dir = cliDir();
    writeFileSync(historyOf(dir), slash(A, "/rename OA Routes - title check"));
    const { h, hook } = await setup(dir, { discover: true });
    // Second scan lists the running agy process as starting.
    h.daemon.syncNow();
    const startUp = await h.next("agent_up");
    expect(startUp.agent_ref).toBe(S0);
    h.toDaemon({
      id: "ok1",
      type: "agent_ok",
      agent_ref: S0,
      bus_name: "agy-2",
    });
    await vi.waitFor(() =>
      expect(h.daemon.agents.byRef(S0)?.busName).toBe("agy-2"),
    );

    // Resumed conversation A joins in that agy process.
    const w = await hook({
      name: "OA Routes - title check",
      nameChosen: true,
    });
    expect(w.bus_name).toBe("OA Routes - title check");
    await vi.waitFor(() =>
      expect(h.of("agent_up").find((u) => u.agent_ref === A)).toMatchObject({
        agent_ref: A,
        kind: "antigravity",
        replaces: S0,
        proposed_name: "OA Routes - title check",
        name_chosen: true,
      }),
    );
  });

  it("resuming a previously live renamed conversation in a new agy process keeps its name even if history rolled", async () => {
    const dir = cliDir();
    const { h, hook } = await setup(dir);
    await hook();
    await h.next("agent_up");
    writeFileSync(historyOf(dir), slash(A, "/rename OA Routes - title check"));
    const r = await h.next("rename");
    h.toDaemon({
      v: 1,
      id: r.id,
      type: "renamed",
      agent_ref: A,
      bus_name: "OA Routes - title check",
    });
    // Old agy process exits.
    os.alive.delete(AGY);
    await vi.waitFor(() => expect(h.daemon.agents.byRef(A)?.live).toBe(false));
    // History rolled before resume.
    rmSync(historyOf(dir));
    // New agy process resumes conversation A (hook only sees auto summary).
    os.alive.add(7777);
    os.comm.set(7777, "/Users/u/.local/bin/agy");
    os.start.set(7777, "t7");
    await hook({ pid: 7777, procStart: "t7", name: "auto-summary" });
    await vi.waitFor(() =>
      expect(
        h
          .of("agent_up")
          .filter((u) => u.agent_ref === A)
          .at(-1),
      ).toMatchObject({
        agent_ref: A,
        proposed_name: "OA Routes - title check",
        name_chosen: true,
      }),
    );
  });

  it("omits name_chosen for an older hub without BUS_CAPS.nameChosen and fits names >64 chars", async () => {
    const dir = cliDir();
    writeFileSync(historyOf(dir), slash(A, `/rename ${"n".repeat(120)}`));
    const { h, hook } = await setup(dir, {
      caps: [BUS_CAPS.ids, BUS_CAPS.mailbox],
    });
    await hook();
    const up = await h.next("agent_up");
    expect(up.proposed_name.length).toBeLessThanOrEqual(64);
    expect(up).not.toHaveProperty("name_chosen");

    appendFileSync(historyOf(dir), slash(A, "/rename Second Name"));
    const r = await h.next("rename");
    expect(r.proposed_name).toBe("Second Name");
    expect(r).not.toHaveProperty("name_chosen");
  });

  it("fresh agy -> starting agy-45 -> /rename before first message (id-less history.jsonl + annotations) -> first hello joins as chosen name, not agy-45", async () => {
    const dir = cliDir();
    const f = files();
    const { h, hook } = await setup(dir, { ...f, discover: true });
    // 1. Fresh interactive agy starts and is listed as starting -> hub assigns agy-45.
    h.daemon.syncNow();
    const startUp = await h.next("agent_up");
    expect(startUp.agent_ref).toBe(S0);
    h.toDaemon({
      id: "ok-start",
      type: "agent_ok",
      agent_ref: S0,
      bus_name: "agy-45",
    });
    await vi.waitFor(() =>
      expect(h.daemon.agents.byRef(S0)?.busName).toBe("agy-45"),
    );

    // 2. Person runs "/rename agy link demo" before sending the first message:
    // Antigravity writes history.jsonl WITHOUT conversationId, then creates
    // conversation A and writes annotations/<A>.pbtxt immediately.
    writeFileSync(historyOf(dir), slashNoId("/rename agy link demo", "/w/app"));
    writeAnnotation(dir, A, 'title:"agy link demo"');

    // 3. Person sends the first prompt (e.g. post a comment) -> SessionStart
    // runs agy-hello for conversation A. Even if the hook sends no name_chosen
    // (defense in depth), daemon resolves the pre-conversation /rename on hello.
    appendFileSync(
      historyOf(dir),
      promptLine(A, "Link test from OA Manager L."),
    );
    const w = await hook({ name: undefined, nameChosen: undefined });
    expect(w.bus_name).toBe("agy link demo");

    // 4. Daemon replaces S0 with A using proposed_name "agy link demo" and name_chosen: true.
    await vi.waitFor(() =>
      expect(h.of("agent_up").find((u) => u.agent_ref === A)).toMatchObject({
        agent_ref: A,
        kind: "antigravity",
        replaces: S0,
        proposed_name: "agy link demo",
        name_chosen: true,
      }),
    );
    h.toDaemon({
      id: "ok-named",
      type: "agent_ok",
      agent_ref: A,
      bus_name: "agy link demo",
    });
    await vi.waitFor(() =>
      expect(h.daemon.agents.byRef(A)).toMatchObject({
        busName: "agy link demo",
        nameChosen: true,
        sessionName: "agy link demo",
      }),
    );
  });

  it("already-joined agy-45 whose /rename was recorded without conversationId is renamed on sync", async () => {
    const dir = cliDir();
    const { h, hook } = await setup(dir);
    await hook();
    await h.next("agent_up");
    h.toDaemon({
      id: "ok1",
      type: "agent_ok",
      agent_ref: A,
      bus_name: "agy-45",
    });
    await vi.waitFor(() =>
      expect(h.daemon.agents.byRef(A)?.busName).toBe("agy-45"),
    );

    // Pre-conversation rename exists in history.jsonl without conversationId,
    // matched by annotations/<A>.pbtxt and workspace /w/app.
    writeFileSync(
      historyOf(dir),
      slashNoId("/rename agy link demo", "/w/app") +
        promptLine(A, "Link test from OA Manager L."),
    );
    writeAnnotation(dir, A, 'title:"agy link demo"');

    const r = await h.next("rename");
    expect(r).toMatchObject({
      agent_ref: A,
      proposed_name: "agy link demo",
      name_kind: "chosen",
      name_chosen: true,
    });
  });

  it("#3424: switching from a named conversation A to a differently-named conversation B in the same agy does not send replaces", async () => {
    const dir = cliDir();
    writeFileSync(
      historyOf(dir),
      `${slash(A, "/rename Lead A")}${slash(B, "/rename Lead B")}`,
    );
    const { h, hook } = await setup(dir);
    await hook({ conversationId: A });
    await vi.waitFor(() =>
      expect(h.of("agent_up").find((u) => u.agent_ref === A)).toMatchObject({
        agent_ref: A,
        proposed_name: "Lead A",
        name_chosen: true,
      }),
    );
    h.toDaemon({
      id: "ok-a",
      type: "agent_ok",
      agent_ref: A,
      bus_name: "Lead A",
    });
    await vi.waitFor(() =>
      expect(h.daemon.agents.byRef(A)?.busName).toBe("Lead A"),
    );

    await hook({ conversationId: B });
    await vi.waitFor(() =>
      expect(h.of("agent_up").some((u) => u.agent_ref === B)).toBe(true),
    );
    const upB = h.of("agent_up").find((u) => u.agent_ref === B);
    expect(upB).toMatchObject({
      agent_ref: B,
      proposed_name: "Lead B",
      name_chosen: true,
    });
    expect(upB).not.toHaveProperty("replaces");
  });

  it("#3424: switching from a named conversation A to another conversation with the SAME display name does not send replaces", async () => {
    const dir = cliDir();
    writeFileSync(
      historyOf(dir),
      `${slash(A, "/rename Lead A")}${slash(B, "/rename Lead A")}`,
    );
    const { h, hook } = await setup(dir);
    await hook({ conversationId: A });
    await vi.waitFor(() =>
      expect(h.of("agent_up").find((u) => u.agent_ref === A)).toMatchObject({
        agent_ref: A,
        proposed_name: "Lead A",
        name_chosen: true,
      }),
    );
    h.toDaemon({
      id: "ok-a",
      type: "agent_ok",
      agent_ref: A,
      bus_name: "Lead A",
    });
    await vi.waitFor(() =>
      expect(h.daemon.agents.byRef(A)?.busName).toBe("Lead A"),
    );

    await hook({ conversationId: B });
    await vi.waitFor(() =>
      expect(h.of("agent_up").some((u) => u.agent_ref === B)).toBe(true),
    );
    const upB = h.of("agent_up").find((u) => u.agent_ref === B);
    expect(upB).toMatchObject({
      agent_ref: B,
      proposed_name: "Lead A",
      name_chosen: true,
    });
    expect(upB).not.toHaveProperty("replaces");
  });

  it("#3424: switching from a named conversation A to an unnamed conversation B does not inherit A's name or send replaces", async () => {
    const dir = cliDir();
    writeFileSync(historyOf(dir), slash(A, "/rename Lead A"));
    const { h, hook } = await setup(dir);
    await hook({ conversationId: A });
    await vi.waitFor(() =>
      expect(h.of("agent_up").find((u) => u.agent_ref === A)).toMatchObject({
        agent_ref: A,
        proposed_name: "Lead A",
        name_chosen: true,
      }),
    );
    h.toDaemon({
      id: "ok-a",
      type: "agent_ok",
      agent_ref: A,
      bus_name: "Lead A",
    });
    await vi.waitFor(() =>
      expect(h.daemon.agents.byRef(A)?.busName).toBe("Lead A"),
    );

    await hook({ conversationId: B });
    await vi.waitFor(() =>
      expect(h.of("agent_up").some((u) => u.agent_ref === B)).toBe(true),
    );
    const upB = h.of("agent_up").find((u) => u.agent_ref === B);
    expect(upB).toMatchObject({
      agent_ref: B,
      proposed_name: "agy",
    });
    expect(upB).not.toHaveProperty("replaces");
    expect(upB).not.toHaveProperty("name_chosen");
  });

  it("#3424: switching from an unnamed conversation A to a named conversation B does not send replaces", async () => {
    const dir = cliDir();
    writeFileSync(historyOf(dir), slash(B, "/rename Lead B"));
    const { h, hook } = await setup(dir);
    await hook({ conversationId: A });
    await vi.waitFor(() =>
      expect(h.of("agent_up").find((u) => u.agent_ref === A)).toMatchObject({
        agent_ref: A,
        proposed_name: "agy",
      }),
    );
    h.toDaemon({
      id: "ok-a",
      type: "agent_ok",
      agent_ref: A,
      bus_name: "agy",
    });

    await hook({ conversationId: B });
    await vi.waitFor(() =>
      expect(h.of("agent_up").some((u) => u.agent_ref === B)).toBe(true),
    );
    const upB = h.of("agent_up").find((u) => u.agent_ref === B);
    expect(upB).toMatchObject({
      agent_ref: B,
      proposed_name: "Lead B",
      name_chosen: true,
    });
    expect(upB).not.toHaveProperty("replaces");
  });
});
