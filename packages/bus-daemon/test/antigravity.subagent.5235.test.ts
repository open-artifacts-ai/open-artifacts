// #5235: Antigravity subagents and ended conversations must not leak as
// standalone live bus agents, while active parent conversations stay live (#3593).
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AGY_SUBAGENT_REFUSAL,
  type AgyConversation,
  agyHello,
  readAgyConversation,
  removeAgyConversation,
  writeAgyConversation,
} from "@oa/bus-adapter-claude-code";
import { connectDaemon, HelloRefused } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGY_ENDED_REFUSAL,
  agyConversationRejection,
  agyPresenceLockHeld,
  isAgySubagentMeta,
  readAgyConversationMeta,
  readOneAgyConversationMeta,
} from "../src/agy-conversations.ts";
import { writeAntigravityAgents } from "../src/antigravity-agents.ts";
import { attest } from "../src/attest.ts";
import type { DaemonDeps } from "../src/index.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(stopAll);

const PARENT = "890034c5-f928-4c96-9395-7fc3849ad0ac";
const SUB1 = "41ed21e6-1b0d-469a-877b-8bc09b82b347";
const SUB2 = "fb84e5b0-11e4-4cba-be35-11019c5ebe48";
const SUB3 = "67cfd2ff-3461-4459-ab01-18fcc1bae29c";
const KILLED = "99999999-1111-4222-8333-444444444444";
const OTHER_TOP = "5d1c9e2a-3b4f-4a6d-8e7f-0a1b2c3d4e5f";
const AGY = 4242;

type SummaryRow = {
  conversation_id: string;
  title?: string;
  agent_name?: string;
  parent_conversation_id?: string;
  nesting_depth?: number;
  killed?: number;
  status?: string;
  not_fully_idle?: number;
};

function createSummariesDb(
  cliHome: string,
  rows: SummaryRow[] = [],
  parents: { conversation_id: string; parent_id: string }[] = [],
  withParentsTable = true,
) {
  mkdirSync(cliHome, { recursive: true });
  const db = new DatabaseSync(join(cliHome, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'CASCADE_RUN_STATUS_IDLE',
      source TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      battle_id TEXT NOT NULL DEFAULT '',
      winning_conversation_id TEXT NOT NULL DEFAULT '',
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0,
      last_user_input_time TEXT NOT NULL DEFAULT '',
      last_user_input_step_index INTEGER NOT NULL DEFAULT -1,
      app_data_dir TEXT NOT NULL DEFAULT 'antigravity-cli',
      raw_summary BLOB,
      group_id TEXT NOT NULL DEFAULT ''
    );
  `);
  if (withParentsTable) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID;",
    );
  }
  const ins = db.prepare(
    `INSERT OR REPLACE INTO conversation_summaries
      (conversation_id, title, agent_name, parent_conversation_id, nesting_depth, killed, status, not_fully_idle)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    ins.run(
      r.conversation_id,
      r.title ?? "",
      r.agent_name ?? "",
      r.parent_conversation_id ?? "",
      r.nesting_depth ?? 0,
      r.killed ?? 0,
      r.status ?? "CASCADE_RUN_STATUS_IDLE",
      r.not_fully_idle ?? 0,
    );
  }
  if (withParentsTable && parents.length > 0) {
    const insP = db.prepare(
      "INSERT OR REPLACE INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)",
    );
    for (const p of parents) insP.run(p.conversation_id, p.parent_id);
  }
  db.close();
}

const byFolder = (cwd: string) =>
  cwd.startsWith("/u/")
    ? { unmapped: true as const }
    : { instance: "main" as const };

async function setup(
  over: {
    cliHome: string;
    busHome?: string;
    agentsFile?: string;
    presenceHeld?: NonNullable<DaemonDeps["antigravity"]>["presenceHeld"];
    presenceEvery?: number;
    presenceMisses?: number;
    syncMs?: number;
  },
  os = {
    alive: new Set([AGY]),
    comm: new Map([[AGY, "/home/u/.local/bin/agy"]]),
    start: new Map([[AGY, "t0"]]),
  },
) {
  const busDir = over.busHome ?? mkdtempSync(join(tmpdir(), "ob-agy5235-h-"));
  const agentsFile = over.agentsFile ?? join(busDir, "antigravity-agents.json");
  const announcedFile = join(busDir, "announced.json");
  const h = await daemonHarness({
    homeLookup: byFolder,
    announcedFile,
    attest: (hello) =>
      attest(hello, {
        comm: (pid) => os.comm.get(pid) ?? null,
        procStart: (pid) => os.start.get(pid) ?? null,
      }),
    antigravity: {
      home: busDir,
      cliHome: over.cliHome,
      agentsFile,
      isRunning: (pid) => os.alive.has(pid),
      procStart: (pid) => os.start.get(pid) ?? null,
      comm: (pid) => os.comm.get(pid) ?? null,
      procStartTtlMs: 0,
      ...(over.presenceHeld ? { presenceHeld: over.presenceHeld } : {}),
      ...(over.presenceEvery !== undefined
        ? { presenceEvery: over.presenceEvery }
        : {}),
      ...(over.presenceMisses !== undefined
        ? { presenceMisses: over.presenceMisses }
        : {}),
    },
    claude: { syncMs: over.syncMs ?? 20 },
  });
  h.toDaemon({
    id: "w",
    type: "hello_ok",
    machine_id: "1".repeat(16),
    machine_label: "laptop",
    server_version: "1",
    caps: [BUS_CAPS.ids, BUS_CAPS.mailbox],
  });
  const hook = async (c: Partial<AgyConversation> = {}) => {
    const hello = agyHello({
      pid: AGY,
      procStart: "t0",
      conversationId: PARENT,
      cwd: "/w/app",
      ...c,
    });
    if (!hello) throw new Error("no hello");
    const client = await connectDaemon({ path: h.socketPath, hello });
    client.close();
    return client.welcome;
  };
  return { h, hook, busDir, agentsFile, os };
}

type H = Awaited<ReturnType<typeof setup>>["h"];
const upFor = async (h: H, ref: string) => {
  await vi.waitFor(() =>
    expect(h.of("agent_up").some((u) => u.agent_ref === ref)).toBe(true),
  );
  return h.of("agent_up").find((u) => u.agent_ref === ref);
};
const closedRef = (h: H, ref: string) =>
  vi.waitFor(() =>
    expect(h.of("sessions").some((f) => f.closed.includes(ref))).toBe(true),
  );

describe("agy-conversations metadata helpers (#5235)", () => {
  it("classifies subagents by parent_conversation_id, nesting_depth, or conversation_parents", () => {
    const cli = mkdtempSync(join(tmpdir(), "ob-agy-meta-"));
    createSummariesDb(
      cli,
      [
        { conversation_id: PARENT, title: "Manager" },
        {
          conversation_id: SUB1,
          parent_conversation_id: PARENT,
          nesting_depth: 1,
          agent_name: "research",
        },
        {
          conversation_id: SUB2,
          nesting_depth: 2,
          agent_name: "self",
        },
        { conversation_id: SUB3 },
        { conversation_id: KILLED, killed: 1 },
      ],
      [{ conversation_id: SUB3, parent_id: PARENT }],
    );

    const map = readAgyConversationMeta(cli, [
      PARENT,
      SUB1,
      SUB2,
      SUB3,
      KILLED,
      OTHER_TOP,
    ]);
    expect(map).toBeDefined();
    expect(agyConversationRejection(map?.get(PARENT))).toBeUndefined();
    expect(agyConversationRejection(map?.get(SUB1))).toBe("subagent");
    expect(agyConversationRejection(map?.get(SUB2))).toBe("subagent");
    expect(agyConversationRejection(map?.get(SUB3))).toBe("subagent");
    const sub3 = map?.get(SUB3);
    expect(sub3).toBeDefined();
    if (sub3) expect(isAgySubagentMeta(sub3)).toBe(true);
    expect(agyConversationRejection(map?.get(KILLED))).toBe(
      "conversation_killed",
    );
    expect(map?.has(OTHER_TOP)).toBe(false);
    expect(readOneAgyConversationMeta(cli, SUB1)?.parentConversationId).toBe(
      PARENT,
    );
  });

  it("handles older schemas without conversation_parents or not_fully_idle, ignores truthy string '0', and returns undefined when DB is missing", () => {
    const missing = mkdtempSync(join(tmpdir(), "ob-agy-miss-"));
    expect(readAgyConversationMeta(missing, [PARENT])).toBeUndefined();

    const old = mkdtempSync(join(tmpdir(), "ob-agy-old-"));
    createSummariesDb(
      old,
      [
        { conversation_id: PARENT },
        { conversation_id: SUB1, parent_conversation_id: PARENT },
      ],
      [],
      false,
    );
    const map = readAgyConversationMeta(old, [PARENT, SUB1]);
    expect(agyConversationRejection(map?.get(PARENT))).toBeUndefined();
    expect(agyConversationRejection(map?.get(SUB1))).toBe("subagent");

    // Older schema missing `not_fully_idle` column, plus string "0" in `killed`.
    const legacy = mkdtempSync(join(tmpdir(), "ob-agy-legacy-"));
    const db = new DatabaseSync(join(legacy, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        killed DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'CASCADE_RUN_STATUS_IDLE'
      );
      INSERT INTO conversation_summaries (conversation_id, killed) VALUES ('${PARENT}', '0');
      INSERT INTO conversation_summaries (conversation_id, killed) VALUES ('${KILLED}', 1);
    `);
    db.close();
    const legacyMap = readAgyConversationMeta(legacy, [PARENT, KILLED]);
    expect(legacyMap?.get(PARENT)?.notFullyIdle).toBe(false);
    expect(legacyMap?.get(PARENT)?.killed).toBe(false);
    expect(agyConversationRejection(legacyMap?.get(PARENT))).toBeUndefined();
    expect(legacyMap?.get(KILLED)?.killed).toBe(true);
    expect(agyConversationRejection(legacyMap?.get(KILLED))).toBe(
      "conversation_killed",
    );
  });

  it("reports presence locks safely (win32 -> undefined, darwin passes continuing, linux uses procRoot, missing dir -> undefined, ENOENT -> false, failed probe -> omitted)", () => {
    const cli = mkdtempSync(join(tmpdir(), "ob-agy-pres-"));
    expect(
      agyPresenceLockHeld(cli, [{ ref: PARENT, pid: AGY }]),
    ).toBeUndefined();

    mkdirSync(join(cli, "presence"), { recursive: true });
    const lockFile = join(cli, "presence", `${PARENT}.lock`);
    writeFileSync(lockFile, "");

    // Windows always fails safe without probing.
    expect(
      agyPresenceLockHeld(cli, [{ ref: PARENT, pid: AGY }], {
        platform: "win32",
        holding: () => {
          throw new Error("must not probe on win32");
        },
      }),
    ).toBeUndefined();

    // Darwin passes probed files as `continuing` so lsof scopes to -p <pids>.
    let seenContinuing: string[] = [];
    const res = agyPresenceLockHeld(
      cli,
      [
        { ref: PARENT, pid: AGY },
        { ref: SUB1, pid: AGY },
      ],
      {
        platform: "darwin",
        holding: (pairs, continuing = []) => {
          seenContinuing = continuing;
          return pairs.map(() => true);
        },
      },
    );
    expect(seenContinuing).toEqual([lockFile]);
    expect(res?.get(PARENT)).toBe(true);
    expect(res?.get(SUB1)).toBe(false);

    // Linux respects custom procRoot (missing /proc/locks -> undefined).
    const emptyProc = mkdtempSync(join(tmpdir(), "ob-agy-proc-"));
    expect(
      agyPresenceLockHeld(cli, [{ ref: PARENT, pid: AGY }], {
        platform: "linux",
        procRoot: emptyProc,
      }),
    ).toBeUndefined();

    // Failed OS probe omits the existing lock file (unknown) while keeping ENOENT false.
    const failed = agyPresenceLockHeld(
      cli,
      [
        { ref: PARENT, pid: AGY },
        { ref: SUB1, pid: AGY },
      ],
      {
        platform: "darwin",
        holding: () => undefined,
      },
    );
    expect(failed?.has(PARENT)).toBe(false);
    expect(failed?.get(SUB1)).toBe(false);
  });

  it("removeAgyConversation removes only the matching conversation record for the same procStart", () => {
    const home = mkdtempSync(join(tmpdir(), "ob-agy-rm-"));
    writeAgyConversation(home, {
      pid: AGY,
      procStart: "t0",
      conversationId: PARENT,
      cwd: "/w/app",
    });
    writeAgyConversation(home, {
      pid: AGY,
      procStart: "t0",
      conversationId: SUB1,
      cwd: "/w/app",
    });
    expect(removeAgyConversation(home, AGY, SUB1, "other-start")).toBe(false);
    expect(readAgyConversation(home, AGY, SUB1)).toBeDefined();
    expect(removeAgyConversation(home, AGY, SUB1, "t0")).toBe(true);
    expect(readAgyConversation(home, AGY, SUB1)).toBeUndefined();
    expect(readAgyConversation(home, AGY, PARENT)).toBeDefined();
  });
});

describe("bus-daemon Antigravity subagent rejection & reaping (#5235)", () => {
  it("refuses subagent and killed conversation hellos without affecting the active parent", async () => {
    const cli = mkdtempSync(join(tmpdir(), "ob-agy5235-cli-"));
    createSummariesDb(
      cli,
      [
        { conversation_id: PARENT, title: "Manager" },
        {
          conversation_id: SUB1,
          parent_conversation_id: PARENT,
          nesting_depth: 1,
          agent_name: "research",
        },
        {
          conversation_id: SUB2,
          nesting_depth: 1,
          agent_name: "self",
        },
        { conversation_id: SUB3 },
        { conversation_id: KILLED, killed: 1 },
      ],
      [{ conversation_id: SUB3, parent_id: PARENT }],
    );

    const { h, hook, agentsFile } = await setup({ cliHome: cli });
    await hook({ conversationId: PARENT });
    await upFor(h, PARENT);

    for (const sub of [SUB1, SUB2, SUB3]) {
      await expect(hook({ conversationId: sub })).rejects.toMatchObject({
        reason: AGY_SUBAGENT_REFUSAL,
      });
      expect(h.daemon.agents.byRef(sub)).toBeUndefined();
    }
    await expect(hook({ conversationId: KILLED })).rejects.toMatchObject({
      reason: AGY_ENDED_REFUSAL,
    });
    expect(h.daemon.agents.byRef(KILLED)).toBeUndefined();

    // Parent stays live and is the only record saved.
    expect(h.daemon.agents.byRef(PARENT)?.live).toBe(true);
    await vi.waitFor(() =>
      expect(
        JSON.parse(readFileSync(agentsFile, "utf8")).agents.map(
          (a: { ref: string }) => a.ref,
        ),
      ).toEqual([PARENT]),
    );
  });

  it("reaps a conversation that raced DB flush once marked as a subagent, keeping the parent live", async () => {
    const cli = mkdtempSync(join(tmpdir(), "ob-agy5235-race-"));
    createSummariesDb(cli, [{ conversation_id: PARENT, title: "Product" }]);
    const { h, hook, busDir, agentsFile } = await setup({ cliHome: cli });
    await hook({ conversationId: PARENT });
    await hook({ conversationId: SUB1 });
    await upFor(h, PARENT);
    await upFor(h, SUB1);

    writeAgyConversation(busDir, {
      pid: AGY,
      procStart: "t0",
      conversationId: PARENT,
      cwd: "/w/app",
    });
    writeAgyConversation(busDir, {
      pid: AGY,
      procStart: "t0",
      conversationId: SUB1,
      cwd: "/w/app",
    });

    // Now agy flushes SUB1's subagent row into conversation_summaries.db.
    createSummariesDb(cli, [
      { conversation_id: PARENT, title: "Product" },
      {
        conversation_id: SUB1,
        parent_conversation_id: PARENT,
        nesting_depth: 1,
        agent_name: "research",
      },
    ]);

    await closedRef(h, SUB1);
    expect(h.daemon.agents.byRef(SUB1)?.live).toBe(false);
    expect(h.daemon.agents.byRef(PARENT)?.live).toBe(true);
    expect(readAgyConversation(busDir, AGY, SUB1)).toBeUndefined();
    expect(readAgyConversation(busDir, AGY, PARENT)).toBeDefined();
    await vi.waitFor(() =>
      expect(
        JSON.parse(readFileSync(agentsFile, "utf8")).agents.map(
          (a: { ref: string }) => a.ref,
        ),
      ).toEqual([PARENT]),
    );
  });

  it("closes an already-joined conversation immediately if a subsequent hello finds it marked as subagent", async () => {
    const cli = mkdtempSync(join(tmpdir(), "ob-agy5235-rehello-"));
    createSummariesDb(cli, [{ conversation_id: PARENT, title: "Design" }]);
    const { h, hook } = await setup({ cliHome: cli, syncMs: 60_000 });
    await hook({ conversationId: PARENT });
    await hook({ conversationId: SUB1 });
    await upFor(h, PARENT);
    await upFor(h, SUB1);

    createSummariesDb(cli, [
      { conversation_id: PARENT, title: "Design" },
      {
        conversation_id: SUB1,
        parent_conversation_id: PARENT,
        nesting_depth: 1,
      },
    ]);

    await expect(hook({ conversationId: SUB1 })).rejects.toBeInstanceOf(
      HelloRefused,
    );
    expect(h.daemon.agents.byRef(SUB1)?.live).toBe(false);
    expect(h.daemon.agents.byRef(PARENT)?.live).toBe(true);
  });

  it("reaps an idle DB-tracked conversation after consecutive unheld presence locks while keeping held, RUNNING, BUSY, CANCELING, and not_fully_idle ones live", async () => {
    const cli = mkdtempSync(join(tmpdir(), "ob-agy5235-lock-"));
    const BUSY_REF = "11111111-1111-4222-8333-444444444444";
    const NOT_IDLE_REF = "22222222-1111-4222-8333-444444444444";
    createSummariesDb(cli, [
      {
        conversation_id: PARENT,
        status: "CASCADE_RUN_STATUS_IDLE",
      },
      {
        conversation_id: OTHER_TOP,
        status: "CASCADE_RUN_STATUS_IDLE",
      },
      {
        conversation_id: KILLED,
        status: "CASCADE_RUN_STATUS_RUNNING",
      },
      {
        conversation_id: BUSY_REF,
        status: "CASCADE_RUN_STATUS_BUSY",
      },
      {
        conversation_id: NOT_IDLE_REF,
        status: "CASCADE_RUN_STATUS_IDLE",
        not_fully_idle: 1,
      },
    ]);
    let held: Map<string, boolean> | undefined = new Map([
      [PARENT, true],
      [OTHER_TOP, true],
      [KILLED, false],
      [BUSY_REF, false],
      [NOT_IDLE_REF, false],
    ]);
    const { h, hook, agentsFile } = await setup({
      cliHome: cli,
      presenceEvery: 1,
      presenceMisses: 2,
      presenceHeld: () => held,
    });
    for (const ref of [PARENT, OTHER_TOP, KILLED, BUSY_REF, NOT_IDLE_REF]) {
      await hook({ conversationId: ref });
      await upFor(h, ref);
    }

    // Drop OTHER_TOP's lock; RUNNING, BUSY, and not_fully_idle must never be reaped.
    held = new Map([
      [PARENT, true],
      [OTHER_TOP, false],
      [KILLED, false],
      [BUSY_REF, false],
      [NOT_IDLE_REF, false],
    ]);
    await closedRef(h, OTHER_TOP);
    expect(h.daemon.agents.byRef(PARENT)?.live).toBe(true);
    expect(h.daemon.agents.byRef(KILLED)?.live).toBe(true);
    expect(h.daemon.agents.byRef(BUSY_REF)?.live).toBe(true);
    expect(h.daemon.agents.byRef(NOT_IDLE_REF)?.live).toBe(true);
    await vi.waitFor(() => {
      const refs = JSON.parse(readFileSync(agentsFile, "utf8")).agents.map(
        (a: { ref: string }) => a.ref,
      );
      expect(refs.sort()).toEqual(
        [BUSY_REF, KILLED, NOT_IDLE_REF, PARENT].sort(),
      );
    });

    // If the probe becomes undefined (unknown), PARENT must never be evicted
    // even across multiple sync ticks (#3593).
    held = undefined;
    for (let i = 0; i < 4; i++) h.daemon.syncNow();
    expect(h.daemon.agents.byRef(PARENT)?.live).toBe(true);
    expect(h.of("sessions").some((f) => f.closed.includes(PARENT))).toBe(false);
  });

  it("cleans existing leaked subagent and killed entries on startup while preserving the active parent (#3593)", async () => {
    const cli = mkdtempSync(join(tmpdir(), "ob-agy5235-boot-"));
    const busDir = mkdtempSync(join(tmpdir(), "ob-agy5235-boot-h-"));
    const agentsFile = join(busDir, "antigravity-agents.json");

    createSummariesDb(cli, [
      { conversation_id: PARENT, title: "Manager" },
      {
        conversation_id: SUB1,
        parent_conversation_id: PARENT,
        nesting_depth: 1,
        killed: 1,
      },
      {
        conversation_id: SUB2,
        parent_conversation_id: PARENT,
        nesting_depth: 1,
        killed: 0,
      },
      { conversation_id: KILLED, killed: 1 },
    ]);

    writeAgyConversation(busDir, {
      pid: AGY,
      procStart: "t0",
      conversationId: PARENT,
      cwd: "/w/app",
    });
    writeAgyConversation(busDir, {
      pid: AGY,
      procStart: "t0",
      conversationId: SUB1,
      cwd: "/w/app",
    });

    writeAntigravityAgents(agentsFile, [
      {
        ref: PARENT,
        pid: AGY,
        procStart: "t0",
        cwd: "/w/app",
        proposedName: "Manager",
        busName: "Manager",
        nameChosen: true,
      },
      {
        ref: SUB1,
        pid: AGY,
        procStart: "t0",
        cwd: "/w/app",
        proposedName: "agy",
        busName: "agy-1",
      },
      {
        ref: SUB2,
        pid: AGY,
        procStart: "t0",
        cwd: "/w/app",
        proposedName: "agy",
        busName: "agy-2",
      },
      {
        ref: KILLED,
        pid: AGY,
        procStart: "t0",
        cwd: "/w/app",
        proposedName: "old",
        busName: "old",
      },
    ]);

    const { h } = await setup({
      cliHome: cli,
      busHome: busDir,
      agentsFile,
      presenceHeld: () => new Map([[PARENT, true]]),
    });

    expect(h.daemon.agents.byRef(PARENT)?.live).toBe(true);
    expect(h.daemon.agents.byRef(PARENT)?.busName).toBe("Manager");
    expect(h.daemon.agents.byRef(SUB1)).toBeUndefined();
    expect(h.daemon.agents.byRef(SUB2)).toBeUndefined();
    expect(h.daemon.agents.byRef(KILLED)).toBeUndefined();

    // antigravity-agents.json is rewritten with only the active parent.
    await vi.waitFor(() => {
      const saved = JSON.parse(readFileSync(agentsFile, "utf8")).agents;
      expect(saved.map((a: { ref: string }) => a.ref)).toEqual([PARENT]);
    });
    expect(
      existsSync(join(busDir, "antigravity", `${AGY}.conv.${SUB1}.json`)),
    ).toBe(false);
    expect(
      existsSync(join(busDir, "antigravity", `${AGY}.conv.${PARENT}.json`)),
    ).toBe(true);
  });

  it("preserves active conversations when conversation_summaries.db is missing across multiple sync ticks (#3593)", async () => {
    const cli = mkdtempSync(join(tmpdir(), "ob-agy5235-nodb-"));
    const { h, hook } = await setup({
      cliHome: cli,
      presenceEvery: 1,
      presenceMisses: 2,
      presenceHeld: () => new Map(),
    });
    await hook({ conversationId: PARENT });
    await hook({ conversationId: OTHER_TOP });
    await upFor(h, PARENT);
    await upFor(h, OTHER_TOP);

    for (let i = 0; i < 4; i++) h.daemon.syncNow();
    expect(h.daemon.agents.byRef(PARENT)?.live).toBe(true);
    expect(h.daemon.agents.byRef(OTHER_TOP)?.live).toBe(true);
    expect(
      h
        .of("sessions")
        .some((f) => f.closed.includes(PARENT) || f.closed.includes(OTHER_TOP)),
    ).toBe(false);
    expect(h.of("agent_down")).toEqual([]);
  });

  it("preserves an active parent when DB and presence/ exist but the parent row is absent across multiple sync ticks (#3593)", async () => {
    const cli = mkdtempSync(join(tmpdir(), "ob-agy5235-absrow-"));
    createSummariesDb(cli, [
      { conversation_id: OTHER_TOP, status: "CASCADE_RUN_STATUS_IDLE" },
    ]);
    mkdirSync(join(cli, "presence"), { recursive: true });
    const { h, hook } = await setup({
      cliHome: cli,
      presenceEvery: 1,
      presenceMisses: 2,
      // Even if the probe reports false for every candidate, PARENT has no DB row so it is never evicted.
      presenceHeld: (pairs) => new Map(pairs.map((p) => [p.ref, false])),
    });
    await hook({ conversationId: PARENT });
    await hook({ conversationId: OTHER_TOP });
    await upFor(h, PARENT);
    await upFor(h, OTHER_TOP);

    // OTHER_TOP IS in DB and unheld so it gets reaped — proving syncNow ticks actually ran.
    for (let i = 0; i < 4; i++) h.daemon.syncNow();
    await closedRef(h, OTHER_TOP);
    expect(h.daemon.agents.byRef(PARENT)?.live).toBe(true);
    expect(h.of("sessions").some((f) => f.closed.includes(PARENT))).toBe(false);
  });
});
