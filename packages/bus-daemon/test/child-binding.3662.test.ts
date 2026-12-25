// #3662: the daemon names a child session's parent only from the harness's own
// records (Antigravity's conversation_summaries.db, Codex's state_5.sqlite),
// and only while that parent is a live agent of the same kind on that link.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BUS_CAPS, PING, PONG } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { agyRootOf, codexRootOf } from "../src/child-binding.ts";
import { daemonHarness, hello, stopAll, wsServer } from "./helpers.ts";

afterEach(stopAll);

const ROOT = "890034c5-f928-4c96-9395-7fc3849ad0ac";
const CHILD = "41ed21e6-1b0d-469a-877b-8bc09b82b347";
const GRAND = "fb84e5b0-11e4-4cba-be35-11019c5ebe48";
const OTHER = "5d1c9e2a-3b4f-4a6d-8e7f-0a1b2c3d4e5f";

type AgyRow = {
  id: string;
  parent?: string;
  killed?: number;
  link?: string;
};

function agyDb(rows: AgyRow[]): string {
  const cli = mkdtempSync(join(tmpdir(), "ob-child-agy-"));
  mkdirSync(cli, { recursive: true });
  const db = new DatabaseSync(join(cli, "conversation_summaries.db"));
  db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '',
      not_fully_idle INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID;`);
  for (const r of rows) {
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, killed) VALUES (?, ?, ?, ?)",
    ).run(r.id, r.parent ?? "", r.parent ? 1 : 0, r.killed ?? 0);
    const link = r.link ?? r.parent;
    if (link)
      db.prepare("INSERT INTO conversation_parents VALUES (?, ?)").run(
        r.id,
        link,
      );
  }
  db.close();
  return cli;
}

type CodexRow = {
  id: string;
  parent?: string;
  source?: string;
  edge?: { parent: string; status?: string } | null;
};

/** `source` as Codex 0.179 writes it for a spawned thread (from a real state_5.sqlite). */
const spawned = (parent: string) =>
  JSON.stringify({
    subagent: {
      thread_spawn: { parent_thread_id: parent, depth: 1, agent_role: null },
    },
  });

function codexDb(rows: CodexRow[]): string {
  const home = mkdtempSync(join(tmpdir(), "ob-child-cx-"));
  const db = new DatabaseSync(join(home, "state_5.sqlite"));
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL, cwd TEXT NOT NULL DEFAULT '/w');
    CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL,
      child_thread_id TEXT NOT NULL PRIMARY KEY, status TEXT NOT NULL);`);
  for (const r of rows) {
    db.prepare("INSERT INTO threads (id, source) VALUES (?, ?)").run(
      r.id,
      r.source ?? (r.parent ? spawned(r.parent) : "cli"),
    );
    const edge =
      r.edge === undefined ? (r.parent ? { parent: r.parent } : null) : r.edge;
    if (edge)
      db.prepare("INSERT INTO thread_spawn_edges VALUES (?, ?, ?)").run(
        edge.parent,
        r.id,
        edge.status ?? "open",
      );
  }
  db.close();
  return home;
}

describe("agyRootOf", () => {
  it("walks a child, or a grandchild, to the top-level conversation", () => {
    const cli = agyDb([
      { id: ROOT },
      { id: CHILD, parent: ROOT },
      { id: GRAND, parent: CHILD },
    ]);
    expect(agyRootOf(cli, CHILD)).toBe(ROOT);
    expect(agyRootOf(cli, GRAND)).toBe(ROOT);
  });

  it("names no parent for a top-level, unknown or killed conversation", () => {
    const cli = agyDb([{ id: ROOT }, { id: CHILD, parent: ROOT, killed: 1 }]);
    expect(agyRootOf(cli, ROOT)).toBeUndefined();
    expect(agyRootOf(cli, OTHER)).toBeUndefined();
    expect(agyRootOf(cli, CHILD)).toBeUndefined();
    expect(agyRootOf(join(cli, "missing"), CHILD)).toBeUndefined();
  });

  it("fails closed on contradicting parent records and on a cycle", () => {
    const cli = agyDb([
      { id: ROOT },
      { id: OTHER },
      { id: CHILD, parent: ROOT, link: OTHER },
      { id: GRAND, parent: GRAND },
    ]);
    expect(agyRootOf(cli, CHILD)).toBeUndefined();
    expect(agyRootOf(cli, GRAND)).toBeUndefined();
  });
});

describe("codexRootOf", () => {
  it("walks a spawned thread to the user thread", () => {
    const home = codexDb([
      { id: ROOT },
      { id: CHILD, parent: ROOT },
      { id: GRAND, parent: CHILD },
    ]);
    expect(codexRootOf(home, CHILD)).toBe(ROOT);
    expect(codexRootOf(home, GRAND)).toBe(ROOT);
  });

  it("names no parent without an open spawn edge that agrees with the thread", () => {
    const at = (child: Partial<CodexRow>) =>
      codexRootOf(
        codexDb([
          { id: ROOT },
          { id: OTHER },
          { id: CHILD, parent: ROOT, ...child },
        ]),
        CHILD,
      );
    expect(at({ edge: null })).toBeUndefined();
    expect(at({ edge: { parent: OTHER } })).toBeUndefined();
    expect(at({ edge: { parent: ROOT, status: "closed" } })).toBeUndefined();
    expect(
      at({ source: JSON.stringify({ subagent: { other: "guardian" } }) }),
    ).toBeUndefined();
    expect(at({ source: "cli" })).toBeUndefined();
  });

  it("names no parent for a user thread or an unknown one", () => {
    const home = codexDb([{ id: ROOT }]);
    expect(codexRootOf(home, ROOT)).toBeUndefined();
    expect(codexRootOf(home, OTHER)).toBeUndefined();
  });
});

const helloOk = (caps: string[]) => ({
  id: "w",
  type: "hello_ok",
  machine_id: "1".repeat(16),
  machine_label: "laptop",
  server_version: "1.2.0",
  caps,
});
const check = (id: string, kind: string, child: string) => ({
  id,
  type: "child_check",
  kind,
  child_ref: child,
});

describe("child_check frame", () => {
  const rows = [
    { id: ROOT },
    { id: CHILD, parent: ROOT },
    { id: OTHER },
    { id: GRAND, parent: OTHER },
  ];
  const setup = async () => {
    const h = await daemonHarness({
      antigravity: { cliHome: agyDb(rows) },
      codex: { home: codexDb(rows), discover: false },
    });
    await h.adapter(ROOT, hello({ kind: "codex", agent_ref: ROOT }));
    expect(h.daemon.agents.byRef(ROOT)?.live).toBe(true);
    return h;
  };

  it("is ignored without the cap, then answers the live parent's ref", async () => {
    const h = await setup();
    h.toDaemon(helloOk([BUS_CAPS.ids]));
    h.toDaemon(check("c1", "codex", CHILD));
    h.toDaemon(helloOk([BUS_CAPS.ids, BUS_CAPS.childCheck]));
    h.toDaemon(check("c2", "codex", CHILD));
    await h.next("child_checked");
    expect(h.of("child_checked")).toMatchObject([
      { re: "c2", parent_ref: ROOT },
    ]);
  });

  it("answers null for a parent that is not live, of another kind, or gone", async () => {
    const h = await setup();
    h.toDaemon(helloOk([BUS_CAPS.ids, BUS_CAPS.childCheck]));
    // GRAND's parent OTHER never joined; ROOT is a codex agent, not an agy one.
    h.toDaemon(check("c1", "codex", GRAND));
    h.toDaemon(check("c2", "antigravity", CHILD));
    h.toDaemon(check("c3", "codex", ROOT));
    await h.next("child_checked", 3);
    expect(h.of("child_checked").map((f) => [f.re, f.parent_ref])).toEqual([
      ["c1", null],
      ["c2", null],
      ["c3", null],
    ]);
  });

  it("never vouches, on one instance's link, for another instance's agent", async () => {
    const { wss, url } = await wsServer();
    const got: { type: string; re?: string; parent_ref?: string | null }[] = [];
    let sock: WebSocket | undefined;
    wss.on("connection", (ws) => {
      sock = ws;
      ws.on("message", (d) => {
        if (String(d) === PING) ws.send(PONG);
        else got.push(JSON.parse(String(d)));
      });
    });
    const busHome = mkdtempSync(join(tmpdir(), "ob-child-i-"));
    mkdirSync(join(busHome, "instances"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(busHome, "instances", "b.json"),
      JSON.stringify({
        name: "b",
        hub: url.replace(/\/hub$/, ""),
        machine_id: "",
        label: "laptop",
        machine_token: `oa_machine_${"b".repeat(28)}7f3a`,
      }),
      { mode: 0o600 },
    );
    const h = await daemonHarness({
      instancesHome: busHome,
      codex: { home: codexDb(rows), discover: false },
    });
    await h.adapter(ROOT, hello({ kind: "codex", agent_ref: ROOT }));
    await vi.waitFor(() => expect(h.daemon.hubs.get("b")?.open).toBe(true));
    const b = (f: object) =>
      (sock as WebSocket).send(JSON.stringify({ v: 1, ...f }));
    b(helloOk([BUS_CAPS.ids, BUS_CAPS.childCheck]));
    b(check("c1", "codex", CHILD));
    await vi.waitFor(() =>
      expect(got.filter((f) => f.type === "child_checked")).toMatchObject([
        { re: "c1", parent_ref: null },
      ]),
    );
  });
});
