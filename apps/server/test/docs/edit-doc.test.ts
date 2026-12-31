// edit_doc (#1100): agents edit a doc through its room, over MCP and REST.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { docFragment, docToYXmlFragment, markdownToDoc } from "@oa/doc-schema";
import { type Member, newId, R } from "@oa/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { createApp } from "../../src/app.js";
import { withCap, withPlan } from "../../src/auth/authz.js";
import { createPat } from "../../src/auth/pat.js";
import {
  AUTOSAVE_IDLE_MS,
  DOC_MAX_BYTES,
  DOC_ROLE_HEADER,
  type DocRoom,
} from "../../src/docs/room.js";
import { ACTOR_HEADER, AUTHZ_AT_HEADER } from "../../src/runtime/do.js";
import { publish } from "../../src/services/artifacts.js";
import { editDoc } from "../../src/services/doc-edit.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { putShare } from "../../src/services/shares.js";
import { getUser } from "../../src/services/users.js";
import { api, errOf, login } from "../helpers.js";
import { connect as mcpConnect, textOf, tool } from "../mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
let owner: { cookie: string; userId: string; member: Member };
let viewer: { cookie: string; userId: string; member: Member; email: string };
let ownerPat: string;
let viewerPat: string;
let ownerPatId: string;
const savedDocSwitch = DOC_SWITCH.creation;
DOC_SWITCH.creation = true;
const savedPlan = (env as { PLAN?: string }).PLAN;
beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  const o = await login(`ed-o-${tag}@x.com`);
  const v = await login(`ed-v-${tag}@x.com`);
  const om = await getUser(env, o.userId);
  const vm = await getUser(env, v.userId);
  if (!om || !vm) throw new Error("no user");
  owner = { ...o, member: om };
  viewer = { ...v, member: vm, email: `ed-v-${tag}@x.com` };
  const p = await createPat(env, owner.userId, "Edit Bot");
  ownerPat = p.token;
  ownerPatId = p.id;
  viewerPat = (await createPat(env, viewer.userId, "View Bot")).token;
});
afterAll(() => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  DOC_SWITCH.creation = savedDocSwitch;
});

const T0 = 1_800_000_000_000;

/** A fresh doc artifact, shared with the viewer, and its room (fake clock). */
async function fresh(content = "# Plan\n\nShip it on Friday.\n") {
  const r = await api(app, R.artifacts, owner.cookie, {
    method: "POST",
    body: { title: "Notes", format: "doc", content },
  });
  expect(r.status).toBe(201);
  const { id } = (await r.json()) as { id: string };
  await putShare(env, owner.member, id, {
    email: viewer.email,
    role: "viewer",
  });
  const ns = env.DOC_ROOM;
  if (!ns) throw new Error("DOC_ROOM unbound");
  const stub = ns.get(ns.idFromName(id));
  const clock = { t: T0 };
  await runInDurableObject(stub, (r: DocRoom) => {
    const x = r as unknown as { now: () => number };
    x.now = () => clock.t;
    r.budgetCap = 1_000_000;
  });
  return { id, stub, clock };
}
type Room = Awaited<ReturnType<typeof fresh>>;

interface Client {
  ws: WebSocket;
  doc: Y.Doc;
  frames: { type: string; [k: string]: unknown }[];
  until: (pred: () => boolean) => Promise<void>;
  ping: () => Promise<void>;
  closed: Promise<void>;
}

async function connect(
  room: Room,
  o: {
    actor?: string;
    role?: "edit" | "read";
    name?: string;
    acks?: boolean;
    named?: boolean;
    viewerId?: string;
  } = {},
): Promise<Client> {
  const res = await room.stub.fetch(
    `https://room/ws${o.acks ? "?acks=1" : ""}`,
    {
      headers: {
        Upgrade: "websocket",
        [ACTOR_HEADER]: o.actor ?? `u:${owner.userId}`,
        "X-OA-Doc-Named": o.named === false ? "0" : "1",
        "X-OA-Doc-Viewer": o.viewerId ?? owner.userId,
        [DOC_ROLE_HEADER]: o.role ?? "edit",
        [AUTHZ_AT_HEADER]: String(Date.now()),
        ...(o.name ? { "X-OA-Doc-Name": o.name } : {}),
      },
    },
  );
  const ws = res.webSocket as WebSocket;
  ws.accept();
  const doc = new Y.Doc();
  const frames: Client["frames"] = [];
  const checks = new Set<() => void>();
  let pongs = 0;
  let step1 = 0;
  const closed = new Promise<void>((r) =>
    ws.addEventListener("close", () => r()),
  );
  ws.addEventListener("message", (e) => {
    if (typeof e.data === "string") frames.push(JSON.parse(e.data));
    else {
      const dec = decoding.createDecoder(new Uint8Array(e.data as ArrayBuffer));
      if (decoding.readVarUint(dec) === 0) {
        const sub = decoding.peekVarUint(dec);
        if (sub === 0) step1++;
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, 0);
        syncProtocol.readSyncMessage(dec, enc, doc, "remote");
        if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
        if (sub === 1) pongs++;
      }
    }
    for (const c of [...checks]) c();
  });
  doc.on("update", (u: Uint8Array, origin: unknown) => {
    if (origin === "remote") return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, u);
    ws.send(encoding.toUint8Array(enc));
  });
  const until = (pred: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (pred()) {
          checks.delete(check);
          resolve();
        }
      };
      checks.add(check);
      check();
    });
  const ping = async () => {
    const want = pongs + 1;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeSyncStep1(enc, new Y.Doc());
    ws.send(encoding.toUint8Array(enc));
    await until(() => pongs >= want);
  };
  const c = { ws, doc, frames, until, ping, closed };
  await c.until(() => step1 > 0);
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0);
  syncProtocol.writeSyncStep1(enc, doc);
  ws.send(encoding.toUint8Array(enc));
  await c.until(() => pongs >= 1);
  return c;
}

const mdOf = (c: Client) =>
  docFragment(c.doc)
    .toArray()
    .map((n) => n.toString())
    .join("");
const write = (c: Client, md: string) =>
  c.doc.transact(() => {
    const f = docFragment(c.doc);
    f.delete(0, f.length);
    docToYXmlFragment(markdownToDoc(md).doc, f);
  });
const inRoom = <T>(room: Room, f: (r: DocRoom) => T | Promise<T>) =>
  runInDurableObject(room.stub, (r: DocRoom) => f(r));
const versions = async (id: string) =>
  (
    await env.DB.prepare(
      "select version, message from versions where artifact_id = ? order by version",
    )
      .bind(id)
      .all<{ version: number; message: string | null }>()
  ).results;
const contributors = async (id: string, v: number) =>
  (
    await env.DB.prepare(
      "select kind, key, user_id, agent_name from version_contributors where artifact_id = ? and version = ? order by kind, key",
    )
      .bind(id, v)
      .all<{
        kind: string;
        key: string;
        user_id: string | null;
        agent_name: string | null;
      }>()
  ).results;
const post = (
  id: string,
  body: unknown,
  who: { cookie?: string; bearer?: string } = { bearer: ownerPat },
) =>
  api(app, R.docOps(id), who.bearer ?? who.cookie ?? null, {
    method: "POST",
    body,
  });
const REPLACE = [{ op: "replace", quote: "Friday", with: "Monday" }];

describe("applying operations", () => {
  it("applies the ops and a connected socket receives the update", async () => {
    const room = await fresh();
    const a = await connect(room);
    const r = await post(room.id, { ops: REPLACE });
    expect(r.status).toBe(200);
    const out = (await r.json()) as {
      id: string;
      version: number;
      bytes: number;
      applied: number;
    };
    expect(out).toMatchObject({ id: room.id, applied: 1 });
    expect(out.bytes).toBeGreaterThan(0);
    await a.until(() => mdOf(a).includes("Monday"));
    expect(mdOf(a)).not.toContain("Friday");
    await a.ping();
    a.ws.close();
  });

  it("works over MCP, and get_artifact reads the room's unsaved text", async () => {
    const room = await fresh();
    const c = await mcpConnect(ownerPat);
    try {
      const r = await tool(c, "edit_doc", { id: room.id, ops: REPLACE });
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent).toMatchObject({ id: room.id, applied: 1 });
      const g = await tool(c, "get_artifact", {
        id: room.id,
        includeContent: true,
      });
      expect(g.structuredContent?.content).toContain("Monday");
    } finally {
      await c.close();
    }
  });

  it("saves a version first when people have unsaved edits", async () => {
    const room = await fresh();
    const a = await connect(room);
    write(a, "# Plan\n\nShip it on Friday.\n\nPerson wrote this.\n");
    await a.ping();
    expect(await versions(room.id)).toHaveLength(1);
    const r = await post(room.id, { ops: REPLACE });
    expect(r.status).toBe(200);
    const out = (await r.json()) as { savedVersion?: number };
    expect(out.savedVersion).toBe(2);
    expect((await versions(room.id)).map((v) => v.version)).toEqual([1, 2]);
    a.ws.close();
  });

  it("keeps a person's concurrent socket edit", async () => {
    const room = await fresh();
    const a = await connect(room);
    const b = await connect(room);
    // The person types at the end while the agent replaces a word.
    write(a, "# Plan\n\nShip it on Friday.\n\nTyped by a person.\n");
    await a.ping();
    const r = await post(room.id, { ops: REPLACE });
    expect(r.status).toBe(200);
    await b.until(() => mdOf(b).includes("Monday"));
    await b.until(() => mdOf(b).includes("Typed by a person."));
    await a.until(() => mdOf(a).includes("Monday"));
    expect(mdOf(a)).toContain("Typed by a person.");
    a.ws.close();
    b.ws.close();
  });

  it("shows the agent as a contributor of the version that follows", async () => {
    const room = await fresh();
    const r = await post(room.id, { ops: REPLACE });
    expect(r.status).toBe(200);
    room.clock.t = T0 + AUTOSAVE_IDLE_MS + 1;
    await runDurableObjectAlarm(room.stub);
    const v = await versions(room.id);
    expect(v.length).toBe(2);
    expect(await contributors(room.id, 2)).toEqual([
      {
        kind: "agent",
        key: `agent:t:${ownerPatId}`,
        user_id: owner.userId,
        agent_name: "Edit Bot",
      },
    ]);
  });
});

describe("refusals apply nothing", () => {
  it("an invalid anchor: 400 with the reason", async () => {
    const room = await fresh();
    const a = await connect(room);
    const r = await post(room.id, {
      ops: [
        { op: "replace", quote: "Friday", with: "Monday" },
        { op: "replace", quote: "no such text", with: "x" },
      ],
    });
    expect(r.status).toBe(400);
    const e = await errOf(r);
    expect(e.details).toMatchObject({
      reason: "quote_not_found",
      opIndex: 1,
    });
    await a.ping();
    expect(mdOf(a)).toContain("Friday");
    const md = await inRoom(room, (x) => x.markdown());
    expect(md).toContain("Friday");
    expect(md).not.toContain("Monday");
    a.ws.close();
  });

  it("over the 2 MB cap: too_large doc_too_large, doc unchanged", async () => {
    const room = await fresh();
    const big = "word ".repeat(DOC_MAX_BYTES / 4);
    const r = await post(room.id, {
      ops: [{ op: "insert", at: "end", markdown: big }],
    });
    expect(r.status).toBe(413);
    const e = await errOf(r);
    expect(e.details).toMatchObject({ reason: "doc_too_large" });
    expect(await inRoom(room, (x) => x.markdown())).not.toContain("word word");
  });

  it("a stale expectedVersion: 409 version_conflict", async () => {
    const room = await fresh();
    const r = await post(room.id, { ops: REPLACE, expectedVersion: 7 });
    expect(r.status).toBe(409);
    expect(await inRoom(room, (x) => x.markdown())).toContain("Friday");
  });

  it("a viewer (token and session) is refused", async () => {
    const room = await fresh();
    for (const who of [{ bearer: viewerPat }, { cookie: viewer.cookie }]) {
      const r = await post(room.id, { ops: REPLACE }, who);
      expect(r.status).toBe(404);
    }
    const c = await mcpConnect(viewerPat);
    try {
      const r = await tool(c, "edit_doc", { id: room.id, ops: REPLACE });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/^not_found/);
    } finally {
      await c.close();
    }
    expect(await inRoom(room, (x) => x.markdown())).toContain("Friday");
  });

  it("a capped token (restricted or guest) is refused", async () => {
    const room = await fresh();
    for (const cap of ["restricted", "guest"] as const) {
      await expect(
        editDoc(env, withCap({ ...owner.member }, cap), null, room.id, {
          ops: REPLACE,
        }),
      ).rejects.toMatchObject({ code: "not_found" });
    }
    expect(await inRoom(room, (x) => x.markdown())).toContain("Friday");
  });

  it("a plan lock refuses", async () => {
    const room = await fresh();
    const locked = withPlan({ ...owner.member }, {
      status: "suspended",
      lock: { mode: "viewOnly" },
    } as never);
    await expect(
      editDoc(env, locked, null, room.id, { ops: REPLACE }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^plan_/) });
    expect(await inRoom(room, (x) => x.markdown())).toContain("Friday");
  });

  it("a non-doc is refused with 400", async () => {
    const p = await publish(
      env,
      owner.member,
      { title: "Page", format: "markdown", content: "# Hi\n" },
      null,
    );
    const r = await post(p.id, { ops: REPLACE });
    expect(r.status).toBe(400);
    expect((await errOf(r)).details).toMatchObject({ reason: "not_a_doc" });
  });

  it("a malformed body is a 400", async () => {
    const room = await fresh();
    expect((await post(room.id, { ops: [] })).status).toBe(400);
    expect((await post(room.id, { nope: 1 })).status).toBe(400);
  });
});

describe("availability", () => {
  it("the tool is hidden when docs are unavailable, offered when they are", async () => {
    const on = await mcpConnect(ownerPat);
    try {
      const names = (await on.listTools()).tools.map((t) => t.name);
      expect(names).toContain("edit_doc");
    } finally {
      await on.close();
    }
    DOC_SWITCH.creation = false;
    const off = await mcpConnect(ownerPat);
    try {
      const names = (await off.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("edit_doc");
    } finally {
      await off.close();
      DOC_SWITCH.creation = true;
    }
  });
});

describe("how a version was saved (docSave)", () => {
  const list = async (id: string) =>
    (await (await api(app, R.versions(id), owner.cookie)).json()) as {
      version: number;
      docSave?: { kind: string; by?: { name?: string; id?: string } };
    }[];
  const byV = (l: Awaited<ReturnType<typeof list>>, v: number) =>
    l.find((x) => x.version === v)?.docSave;

  it("records before_agent (by the agent), auto, named and restore", async () => {
    const room = await fresh();
    const a = await connect(room);
    write(a, "# Plan\n\nShip it on Friday.\n\nPerson wrote this.\n");
    await a.ping();
    // v2: people's edits saved before the agent edits.
    expect((await post(room.id, { ops: REPLACE })).status).toBe(200);
    // v3: the agent's edit, saved by the idle autosave.
    room.clock.t = T0 + AUTOSAVE_IDLE_MS + 1;
    await runDurableObjectAlarm(room.stub);
    // v4: named.
    await inRoom(room, (r) =>
      r.saveVersion({
        name: "Milestone",
        by: { kind: "person", key: owner.userId, userId: owner.userId },
      }),
    );
    // v5: restore of v3 (v1 was written by the publish path, no doc.json).
    await inRoom(room, (r) =>
      r.restore({
        version: 3,
        by: { kind: "person", key: owner.userId, userId: owner.userId },
      }),
    );
    const l = await list(room.id);
    expect(byV(l, 1)).toBeUndefined();
    expect(byV(l, 2)).toMatchObject({
      kind: "before_agent",
      by: { name: "Edit Bot" },
    });
    expect(byV(l, 3)?.kind).toBe("auto");
    expect(byV(l, 4)).toMatchObject({
      kind: "named",
      by: { id: owner.userId },
    });
    expect(byV(l, 5)).toMatchObject({
      kind: "restore",
      by: { id: owner.userId },
    });
    a.ws.close();
    // MCP list_versions returns it too.
    const c = await mcpConnect(ownerPat);
    try {
      const r = await tool(c, "list_versions", { id: room.id });
      const items = (r.structuredContent?.items ?? []) as {
        version: number;
        docSave?: { kind: string };
      }[];
      expect(items.find((x) => x.version === 2)?.docSave?.kind).toBe(
        "before_agent",
      );
    } finally {
      await c.close();
    }
  });

  it("is absent for a version of a non-doc", async () => {
    const p = await publish(
      env,
      owner.member,
      { title: "Page", format: "markdown", content: "# Hi\n" },
      null,
    );
    const l = await list(p.id);
    expect(l[0]?.docSave).toBeUndefined();
  });
});

describe("the room seeds itself once", () => {
  it("a doc published with content shows it to the first socket", async () => {
    const room = await fresh("# Hello\n\nSeeded text.\n");
    const a = await connect(room);
    await a.until(() => mdOf(a).includes("Seeded text."));
    a.ws.close();
  });

  it("two concurrent first loads seed once", async () => {
    const room = await fresh("# Hello\n\nSeeded text.\n");
    const [a, b] = await Promise.all([connect(room), connect(room)]);
    await a.until(() => mdOf(a).includes("Seeded text."));
    await b.until(() => mdOf(b).includes("Seeded text."));
    await a.ping();
    expect(mdOf(a).split("Seeded text.").length).toBe(2);
    expect(
      (await inRoom(room, (x) => x.markdown())).split("Seeded text.").length,
    ).toBe(2);
    a.ws.close();
    b.ws.close();
  });

  it("applyOps on a never-opened room edits the seeded text, once", async () => {
    const room = await fresh();
    expect((await post(room.id, { ops: REPLACE })).status).toBe(200);
    const md = await inRoom(room, (x) => x.markdown());
    expect(md).toContain("Ship it on Monday.");
    expect(md.split("Plan").length).toBe(2);
    // A socket joining afterwards does not seed again.
    const a = await connect(room);
    await a.ping();
    expect(mdOf(a).split("Plan").length).toBe(2);
    a.ws.close();
  });

  it("an emptied doc is not refilled on the next load", async () => {
    const room = await fresh();
    const a = await connect(room);
    await a.until(() => mdOf(a).includes("Plan"));
    write(a, "");
    await a.ping();
    a.ws.close();
    const b = await connect(room);
    await b.ping();
    expect(mdOf(b)).not.toContain("Plan");
    b.ws.close();
  });
});

describe("the seed and edits reach storage", () => {
  const dropMemory = (x: DocRoom) => {
    const r = x as unknown as { buffer: Uint8Array[]; bufferBytes: number };
    r.buffer = [];
    r.bufferBytes = 0;
  };

  it("a seed survives losing the in-memory buffer", async () => {
    const room = await fresh("# Hello\n\nSeeded text.\n");
    const md = await inRoom(room, async (x) => {
      await (x as unknown as { ensureSeeded(): Promise<void> }).ensureSeeded();
      dropMemory(x); // eviction before any flush alarm
      return x.markdown();
    });
    expect(md).toContain("Seeded text.");
    // Reopened: the flag is set, so nothing seeds again and the text is there.
    const a = await connect(room);
    await a.until(() => mdOf(a).includes("Seeded text."));
    expect(mdOf(a).split("Seeded text.").length).toBe(2);
    a.ws.close();
  });

  it("applyOps is stored before it answers ok", async () => {
    const room = await fresh();
    expect((await post(room.id, { ops: REPLACE })).status).toBe(200);
    const md = await inRoom(room, async (x) => {
      dropMemory(x);
      return x.markdown();
    });
    expect(md).toContain("Ship it on Monday.");
  });

  async function corruptDocJson(id: string, text: string) {
    const row = await env.DB.prepare(
      `select v.manifest, v.version from versions v join artifacts a
         on a.id = v.artifact_id and a.current_version = v.version where a.id = ?`,
    )
      .bind(id)
      .first<{ manifest: string; version: number }>();
    if (!row) throw new Error("no version");
    const files = JSON.parse(row.manifest) as {
      path: string;
      key: string;
    }[];
    const key = `test-bad-json/${id}`;
    await env.FILES.put(key, text);
    const next = [
      ...files.filter((f) => f.path !== "doc.json"),
      {
        path: "doc.json",
        key,
        size: text.length,
        contentType: "application/json",
      },
    ];
    await env.DB.prepare(
      "update versions set manifest = ? where artifact_id = ? and version = ?",
    )
      .bind(JSON.stringify(next), id, row.version)
      .run();
  }

  it.each([
    ["does not parse", "not json {"],
    ["fails the schema", '{"type":"nope","content":[{"type":"zzz"}]}'],
  ])("a doc.json that %s seeds from doc.md", async (_, text) => {
    const room = await fresh();
    await corruptDocJson(room.id, text);
    const md = await inRoom(room, (x) => x.markdown());
    expect(md).toContain("Ship it on Friday.");
    const a = await connect(room);
    await a.until(() => mdOf(a).includes("Ship it on Friday."));
    a.ws.close();
  });
});

describe("edit rate", () => {
  it("edit_doc and POST /doc/ops share one write limit per actor", async () => {
    const room = await fresh();
    const miss = [{ op: "delete", quote: "no such text anywhere" }];
    for (let i = 0; i < 100; i++) {
      const r = await post(room.id, { ops: miss });
      expect(r.status).toBe(400);
    }
    const over = await post(room.id, { ops: miss });
    expect(over.status).toBe(429);
    expect(
      ((await over.json()) as { error?: { code?: string } }).error?.code,
    ).toBe("rate_limited");
    const c = await mcpConnect(ownerPat);
    try {
      const out = await c.callTool({
        name: "edit_doc",
        arguments: { id: room.id, ops: miss },
      });
      expect(JSON.stringify(out)).toContain("rate_limited");
    } finally {
      await c.close();
    }
    // The next minute starts again.
    room.clock.t = T0 + 61_000;
    expect((await post(room.id, { ops: miss })).status).toBe(400);
  });

  it("more than 50 operations are refused at the schema", async () => {
    const room = await fresh();
    const ops = Array.from({ length: 51 }, () => REPLACE[0]);
    expect((await post(room.id, { ops })).status).toBe(400);
  });
});

it("agent highlight hides names and its caret clock survives TTL removal", async () => {
  const room = await fresh();
  const client = await connect(room);
  expect((await post(room.id, { ops: REPLACE })).status).toBe(200);
  await client.until(() => client.frames.some((f) => f.type === "agent_edit"));
  const frame = client.frames.find((f) => f.type === "agent_edit")!;
  expect(frame.agent).not.toHaveProperty("name");
  const readClock = () =>
    inRoom(
      room,
      (r) =>
        [
          ...(
            r as unknown as { agentCursors: Map<number, { clock: number }> }
          ).agentCursors.values(),
        ][0]?.clock,
    );
  const before = await readClock();
  room.clock.t += 4000;
  await runDurableObjectAlarm(room.stub);
  expect(
    (
      await post(room.id, {
        ops: [{ op: "replace", quote: "Monday", with: "Tuesday" }],
      })
    ).status,
  ).toBe(200);
  expect(await readClock()).toBeGreaterThan(before!);
});

it("pending agent input refuses without saving or compacting, then works after missing state arrives", async () => {
  const room = await fresh();
  const client = await connect(room);
  const remote = new Y.Doc();
  remote.getText("aux").insert(0, "a");
  const vector = Y.encodeStateVector(remote);
  remote.getText("aux").insert(1, "b");
  const send = (update: Uint8Array) => {
    const out = encoding.createEncoder();
    encoding.writeVarUint(out, 0);
    syncProtocol.writeUpdate(out, update);
    client.ws.send(encoding.toUint8Array(out));
  };
  send(Y.encodeStateAsUpdate(remote, vector));
  await client.ping();
  // A missing server id must not be allocated merely to refuse an edit.
  await runInDurableObject(room.stub, (_r, state) => {
    state.storage.sql.exec("DELETE FROM meta WHERE k = 'server_client'");
  });
  const observe = () =>
    runInDurableObject(room.stub, (r: DocRoom, state) => {
      const doc = (r as unknown as { loadDoc: () => Y.Doc }).loadDoc();
      try {
        return {
          bytes: r.size(),
          encoded: Array.from(Y.encodeStateAsUpdate(doc)),
          pending: !!doc.store.pendingStructs,
          metadata: state.storage.sql
            .exec<{ k: string; v: string }>(
              "SELECT k, hex(v) AS v FROM meta ORDER BY k",
            )
            .toArray(),
          owners: state.storage.sql
            .exec<{ client: number; actor: string }>(
              "SELECT client, actor FROM clients ORDER BY client",
            )
            .toArray(),
          rows: state.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM updates")
            .one().n,
          snapshots: state.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM snapshot")
            .one().n,
        };
      } finally {
        doc.destroy();
      }
    });
  await inRoom(room, (r) => {
    const tracked = r as DocRoom & { compactCalls: number };
    tracked.compactCalls = 0;
    const compact = r.compact.bind(r);
    r.compact = () => {
      tracked.compactCalls++;
      return compact();
    };
  });
  const before = await observe();
  expect(before.pending).toBe(true);
  const versionsBefore = await versions(room.id);
  for (let i = 0; i < 2; i++) {
    const result = await post(room.id, { ops: REPLACE });
    expect(result.status).toBe(400);
    expect((await errOf(result)).details).toMatchObject({
      reason: "doc_not_ready",
    });
    expect(await observe()).toEqual(before);
  }
  expect(await versions(room.id)).toEqual(versionsBefore);
  expect(
    await inRoom(
      room,
      (r) => (r as DocRoom & { compactCalls: number }).compactCalls,
    ),
  ).toBe(0);
  send(Y.encodeStateAsUpdate(remote));
  await client.ping();
  expect((await observe()).pending).toBe(false);
  expect((await post(room.id, { ops: REPLACE })).status).toBe(200);
  expect(await inRoom(room, (r) => r.markdown())).toContain("Monday");
  remote.destroy();
  client.ws.close();
  await client.closed;
});

/** Observe ordinary agent awareness frames without advancing real time. */
function agentCaretFrames(client: Client) {
  const frames: {
    id: number;
    clock: number;
    state: Record<string, unknown> | null;
  }[] = [];
  const ids = new Set<number>();
  client.ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") return;
    const outer = decoding.createDecoder(
      new Uint8Array(event.data as ArrayBuffer),
    );
    if (decoding.readVarUint(outer) !== 1) return;
    const inner = decoding.createDecoder(decoding.readVarUint8Array(outer));
    for (let n = decoding.readVarUint(inner); n > 0; n--) {
      const id = decoding.readVarUint(inner);
      const clock = decoding.readVarUint(inner);
      const state = JSON.parse(decoding.readVarString(inner)) as {
        user?: { kind?: string };
      } | null;
      if (state?.user?.kind === "agent") ids.add(id);
      if (ids.has(id)) frames.push({ id, clock, state });
    }
  });
  return frames;
}

/** Complete both sides of the fixture's WebSocket close handshake. */
async function closeOrdinaryClients(room: Room, clients: Client[]) {
  await runInDurableObject(room.stub, (_r, state) => {
    for (const ws of state.getWebSockets()) ws.close(1000, "fixture complete");
  });
  for (const client of clients) client.ws.close();
  await Promise.all(clients.map((client) => client.closed));
}

describe("ordinary agent relay and committed caret clocks", () => {
  it("relays successive edits in order and keeps different agent ranges separate", async () => {
    const room = await fresh();
    const peer = await connect(room);
    const carets = agentCaretFrames(peer);
    const secondPat = (await createPat(env, owner.userId, "Second Bot")).token;
    try {
      expect((await post(room.id, { ops: REPLACE })).status).toBe(200);
      await peer.ping();
      expect(mdOf(peer)).toContain("Monday");
      expect(
        (
          await post(room.id, {
            ops: [{ op: "replace", quote: "Monday", with: "Tuesday" }],
          })
        ).status,
      ).toBe(200);
      await peer.ping();
      expect(mdOf(peer)).toContain("Tuesday");
      expect(mdOf(peer)).not.toContain("Monday");
      expect(carets).toHaveLength(2);
      expect(carets[1].id).toBe(carets[0].id);
      expect(carets[1].clock).toBeGreaterThan(carets[0].clock);
      expect(
        (
          await post(
            room.id,
            { ops: [{ op: "replace", quote: "Tuesday", with: "Thursday" }] },
            { bearer: secondPat },
          )
        ).status,
      ).toBe(200);
      await peer.ping();
      expect(mdOf(peer)).toContain("Thursday");
      expect(carets).toHaveLength(3);
      expect(carets[2].id).not.toBe(carets[1].id);
      const highlights = peer.frames.filter(
        (frame) => frame.type === "agent_edit",
      );
      expect(highlights).toHaveLength(3);
      expect(highlights[2].agent).toMatchObject({
        cid: carets[2].id,
        kind: "agent",
      });
      expect(highlights[2].agent).not.toHaveProperty("name");
      expect(highlights[2].from).not.toBe(highlights[2].to);
    } finally {
      await closeOrdinaryClients(room, [peer]);
    }
  });

  it.each([false, true])(
    "identical replacement adds no row/contribution/before-agent save (historical deletion: %s)",
    async (historicalDeletion) => {
      const room = await fresh();
      const peer = await connect(room);
      const carets = agentCaretFrames(peer);
      try {
        if (historicalDeletion) {
          expect(
            (await post(room.id, { ops: [{ op: "delete", quote: "it on " }] }))
              .status,
          ).toBe(200);
          await peer.ping();
          // Leave a real person's edit dirty: a no-op must not save it on the
          // person's behalf or manufacture a contribution from this agent.
          write(peer, "# Plan\n\nShip Friday.\n\nPerson wrote this.\n");
          await peer.ping();
        }
        await inRoom(room, (r) => r.flush());
        const observe = () =>
          runInDurableObject(room.stub, (r, state) => ({
            memoryVs: JSON.stringify(
              (r as unknown as { vs: unknown }).vs,
              (_key, value) =>
                value instanceof Map ? [...value.entries()] : value,
            ),
            rows: state.storage.sql
              .exec<{ n: number }>("SELECT count(*) AS n FROM updates")
              .one().n,
            sequence:
              state.storage.sql
                .exec<{ seq: string }>(
                  "SELECT CAST(seq AS TEXT) AS seq FROM sqlite_sequence WHERE name = 'updates'",
                )
                .toArray()[0]?.seq ?? null,
            vs:
              state.storage.sql
                .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'vs'")
                .toArray()[0]?.v ?? null,
          }));
        const noOpPat = (await createPat(env, owner.userId, "No-op Bot")).token;
        const before = await observe();
        const saved = await versions(room.id);
        const caretCount = carets.length;
        const highlightCount = peer.frames.filter(
          (frame) => frame.type === "agent_edit",
        ).length;
        const response = await post(
          room.id,
          {
            ops: [{ op: "replace", quote: "Friday", with: "Friday" }],
          },
          { bearer: noOpPat },
        );
        expect(response.status).toBe(200);
        expect(await response.json()).not.toHaveProperty("savedVersion");
        await peer.ping();
        expect(await observe()).toEqual(before);
        expect(await versions(room.id)).toEqual(saved);
        expect(carets).toHaveLength(caretCount);
        expect(
          peer.frames.filter((frame) => frame.type === "agent_edit"),
        ).toHaveLength(highlightCount);
        expect(mdOf(peer)).toContain("Friday");
      } finally {
        await closeOrdinaryClients(room, [peer]);
      }
    },
  );

  it("expires a caret once, leaves empty flush quiet, then increases the next clock", async () => {
    const room = await fresh();
    const peer = await connect(room);
    const carets = agentCaretFrames(peer);
    try {
      expect((await post(room.id, { ops: REPLACE })).status).toBe(200);
      await peer.ping();
      expect(carets).toHaveLength(1);
      room.clock.t += 4000;
      await runDurableObjectAlarm(room.stub);
      await peer.ping();
      expect(carets).toHaveLength(2);
      expect(carets[1].state).toBeNull();
      expect(carets[1].clock).toBeGreaterThan(carets[0].clock);
      expect(
        await inRoom(
          room,
          (r) =>
            (r as unknown as { agentCursors: Map<number, unknown> })
              .agentCursors.size,
        ),
      ).toBe(0);
      await inRoom(room, (r) => r.flush());
      await peer.ping();
      expect(carets).toHaveLength(2);
      expect(
        (
          await post(room.id, {
            ops: [{ op: "replace", quote: "Monday", with: "Tuesday" }],
          })
        ).status,
      ).toBe(200);
      await peer.ping();
      expect(carets).toHaveLength(3);
      expect(carets[2].id).toBe(carets[0].id);
      expect(carets[2].clock).toBeGreaterThan(carets[1].clock);
    } finally {
      await closeOrdinaryClients(room, [peer]);
    }
  });

  it("keeps normal agent plus socket edits and scoped socket ACK through save and fresh join", async () => {
    const room = await fresh();
    const writer = await connect(room, { acks: true });
    const peer = await connect(room);
    let joined: Client | undefined;
    expect(writer.frames.find((frame) => frame.type === "hello")).toMatchObject(
      { updateAcks: true },
    );
    try {
      expect((await post(room.id, { ops: REPLACE })).status).toBe(200);
      await writer.ping();
      await peer.ping();
      expect(mdOf(peer)).toContain("Monday");
      const beforeAcks = writer.frames.filter(
        (frame) => frame.type === "update_ack",
      ).length;
      write(writer, "# Plan\n\nShip it on Monday.\n\nPerson added this.\n");
      await writer.ping();
      expect(writer.frames.some((frame) => frame.type === "error")).toBe(false);
      await writer.until(
        () =>
          writer.frames.filter((frame) => frame.type === "update_ack").length >
          beforeAcks,
      );
      await peer.ping();
      expect(
        peer.frames.filter((frame) => frame.type === "update_ack"),
      ).toHaveLength(0);
      expect(mdOf(peer)).toContain("Monday");
      expect(mdOf(peer)).toContain("Person added this.");
      await inRoom(room, (r) =>
        r.saveVersion({
          name: "Ordinary collaboration",
          by: { kind: "person", key: owner.userId, userId: owner.userId },
        }),
      );

      joined = await connect(room);
      expect(mdOf(joined)).toBe(mdOf(peer));
      expect(mdOf(joined)).toContain("Person added this.");
    } finally {
      await closeOrdinaryClients(room, [
        writer,
        peer,
        ...(joined ? [joined] : []),
      ]);
    }
  });
});

it("keeps PAT labels owner-only on awareness and version frames and suppresses outsider agents", async () => {
  const room = await fresh();
  const mine = await connect(room);
  const member = await connect(room, {
    viewerId: viewer.userId,
    actor: `u:${viewer.userId}`,
  });
  const outsider = await connect(room, {
    named: false,
    role: "read",
    actor: "ip:outsider",
  });
  const ownCarets = agentCaretFrames(mine);
  const memberCarets = agentCaretFrames(member);
  const outsiderCarets = agentCaretFrames(outsider);
  try {
    expect((await post(room.id, { ops: REPLACE })).status).toBe(200);
    await mine.ping();
    await member.ping();
    await outsider.ping();
    expect(ownCarets).toHaveLength(1);
    expect(JSON.stringify(ownCarets)).toContain("Edit Bot");
    expect(memberCarets).toHaveLength(1);
    expect(JSON.stringify(memberCarets)).not.toContain("Edit Bot");
    expect(memberCarets[0].state).toHaveProperty(
      "user.name",
      "A member's agent",
    );
    expect(outsiderCarets).toHaveLength(0);
    expect(outsider.frames.some((f) => f.type === "agent_edit")).toBe(false);
    await room.stub.saveVersion({
      name: "Named",
      by: {
        kind: "agent",
        key: "agent:private",
        userId: owner.userId,
        agentName: "Edit Bot",
        agentVia: "t:private",
      },
    });
    await mine.ping();
    await member.ping();
    await outsider.ping();
    const lastSaved = (c: Client) =>
      c.frames.filter((f) => f.type === "saved").at(-1);
    expect(lastSaved(mine)).toHaveProperty("by.name", "Edit Bot");
    expect(lastSaved(member)).toHaveProperty("by.name", "Agent");
    expect(lastSaved(outsider)).toHaveProperty("by.kind", "person");
    expect(JSON.stringify(outsider.frames)).not.toContain("Edit Bot");
  } finally {
    await closeOrdinaryClients(room, [mine, member, outsider]);
  }
});

it("append at a block boundary emits a range and persists its caret removal deadline", async () => {
  const room = await fresh();
  const peer = await connect(room);
  try {
    expect(
      (
        await post(room.id, {
          ops: [{ op: "insert", at: "end", markdown: "A new paragraph." }],
        })
      ).status,
    ).toBe(200);
    await peer.ping();
    const highlight = peer.frames.find((f) => f.type === "agent_edit");
    expect(highlight).toBeDefined();
    expect(highlight!.from).not.toBe(highlight!.to);
    const stored = await runInDurableObject(
      room.stub,
      (_r, state) =>
        state.storage.sql
          .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'agent_cursors'")
          .one().v,
    );
    const deadline = JSON.parse(String(stored)) as [
      number,
      { clock: number; clearAt: number },
    ][];
    expect(deadline).toHaveLength(1);
    expect(deadline[0][1].clearAt).toBe(room.clock.t + 3000);
    room.clock.t += 4000;
    await runDurableObjectAlarm(room.stub);
    expect(
      await runInDurableObject(room.stub, (_r, state) =>
        state.storage.sql
          .exec("SELECT v FROM meta WHERE k = 'agent_cursors'")
          .toArray(),
      ),
    ).toEqual([]);
  } finally {
    await closeOrdinaryClients(room, [peer]);
  }
});

it("flushes buffered Yjs edits for migration and accepts further edits in the restored room", async () => {
  const room = await fresh();
  const client = await connect(room);
  write(client, "# Collaborative edit");
  await client.ping();
  await room.stub.compact();
  // Socket writes persist immediately. Stage one more Yjs delta at the
  // pre-flush boundary to prove export also drains pending work.
  await inRoom(room, (r) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(client.doc));
    const before = Y.encodeStateVector(doc);
    docFragment(doc).delete(0, docFragment(doc).length);
    docToYXmlFragment(markdownToDoc("# Buffered edit").doc, docFragment(doc));
    const delta = Y.encodeStateAsUpdate(doc, before);
    const pending = r as unknown as {
      buffer: Uint8Array[];
      bufferBytes: number;
      sv: Map<number, number>;
    };
    pending.buffer.push(delta);
    pending.bufferBytes += delta.byteLength;
    pending.sv = Y.decodeStateVector(Y.encodeStateVector(doc));
    doc.destroy();
  });
  const data = await room.stub.exportMigrationSnapshot();
  const md = await room.stub.markdown();
  expect(md).toContain("Buffered edit");
  for (const name of ["updates", "snapshot", "clients"]) {
    expect(
      data.tables.find((t) => t.name === name)?.rows.length,
    ).toBeGreaterThan(0);
  }
  const target = await fresh("Old state");
  const old = await connect(target);
  expect(
    await target.stub.importMigrationSnapshot(JSON.parse(JSON.stringify(data))),
  ).toEqual({ sha256: data.sha256 });
  await old.closed;
  expect(await target.stub.exportMigrationSnapshot()).toEqual(data);
  expect(await target.stub.markdown()).toBe(md);
  expect(await target.stub.state("u:reader")).toEqual(
    await room.stub.state("u:reader"),
  );
  const next = await connect(target);
  write(next, "# Next edit");
  await next.ping();
  expect(await target.stub.markdown()).toContain("Next edit");
  next.ws.close();
  client.ws.close();
});

it("restores migrated agent cursor deadlines and clears them when importing a room without cursors", async () => {
  const source = await fresh();
  const peer = await connect(source);
  const target = await fresh();
  try {
    expect((await post(source.id, { ops: REPLACE })).status).toBe(200);
    await peer.ping();
    const data = await source.stub.exportMigrationSnapshot();
    await target.stub.importMigrationSnapshot(JSON.parse(JSON.stringify(data)));
    const observe = () =>
      runInDurableObject(target.stub, async (room, state) => ({
        cursors: [
          ...(
            room as unknown as {
              agentCursors: Map<number, { clock: number; clearAt: number }>;
            }
          ).agentCursors,
        ],
        alarm: await state.storage.getAlarm(),
      }));
    const restored = await observe();
    expect(restored.cursors).toHaveLength(1);
    expect(restored.cursors[0][1].clearAt).toBe(source.clock.t + 3000);
    expect(restored.alarm).toBe(source.clock.t + 3000);
    const clean = await fresh();
    await target.stub.importMigrationSnapshot(
      JSON.parse(JSON.stringify(await clean.stub.exportMigrationSnapshot())),
    );
    expect((await observe()).cursors).toEqual([]);
  } finally {
    await closeOrdinaryClients(source, [peer]);
  }
});

it.each([false, true])(
  "rechecks socket clocks and the 2 MB cap after before_agent (full=%s)",
  async (full) => {
    const room = await fresh();
    const peer = await connect(room);
    try {
      write(peer, "Ship on Friday. A dirty paragraph.");
      await peer.ping();
      const sv = Y.encodeStateVector(peer.doc);
      peer.doc.transact(
        () => write(peer, "Ship on Friday. New socket text."),
        "remote",
      );
      const out = encoding.createEncoder();
      encoding.writeVarUint(out, 0);
      syncProtocol.writeUpdate(out, Y.encodeStateAsUpdate(peer.doc, sv));
      const frame = encoding.toUint8Array(out).slice().buffer;
      await runInDurableObject(room.stub, (r, state) => {
        const target = r as unknown as {
          doSave: (arg: unknown) => Promise<unknown>;
          snapBytes: number;
          storedBytes: () => number;
        };
        const save = target.doSave.bind(r);
        target.doSave = async (arg) => {
          target.doSave = save;
          const result = await save(arg);
          // Deliver the next writer frame while the before_agent save is still in flight.
          await r.webSocketMessage(state.getWebSockets()[0]!, frame);
          if (full) target.snapBytes += DOC_MAX_BYTES - target.storedBytes();
          return result;
        };
      });
      const response = await post(room.id, { ops: REPLACE });
      expect(response.status).toBe(full ? 413 : 200);
      const clock = await runInDurableObject(room.stub, (_, state) => {
        const row = state.storage.sql
          .exec<{ v: ArrayBuffer }>("SELECT v FROM meta WHERE k='sv'")
          .one();
        return Y.decodeStateVector(new Uint8Array(row.v)).get(
          peer.doc.clientID,
        );
      });
      expect(clock).toBe(
        Y.decodeStateVector(Y.encodeStateVector(peer.doc)).get(
          peer.doc.clientID,
        ),
      );
      expect(mdOf(peer)).toContain("New socket text.");
    } finally {
      await closeOrdinaryClients(room, [peer]);
    }
  },
);

it("paid flag off edits without agent presence, cursor rows or edit frames", async () => {
  const room = await fresh();
  const peer = await connect(room);
  const carets = agentCaretFrames(peer);
  const old = env.FLAG_OVERRIDES;
  try {
    env.FLAG_OVERRIDES = "docs.enabled=false";
    expect((await post(room.id, { ops: REPLACE })).status).toBe(200);
    await peer.ping();
    expect(carets).toHaveLength(0);
    expect(peer.frames.some((f) => f.type === "agent_edit")).toBe(false);
    expect(
      await runInDurableObject(room.stub, (_, state) =>
        state.storage.sql
          .exec("SELECT v FROM meta WHERE k='agent_cursors'")
          .toArray(),
      ),
    ).toEqual([]);
  } finally {
    env.FLAG_OVERRIDES = old;
    await closeOrdinaryClients(room, [peer]);
  }
});

it("binds live comments to the exact selected text and the viewer flag", async () => {
  const room = await fresh("Hello world.");
  const peer = await connect(room);
  const old = env.FLAG_OVERRIDES;
  try {
    const text = (docFragment(peer.doc).get(0) as Y.XmlElement).get(
      0,
    ) as Y.XmlText;
    const pos = (i: number) =>
      btoa(
        String.fromCharCode(
          ...Y.encodeRelativePosition(
            Y.createRelativePositionFromTypeIndex(text, i),
          ),
        ),
      );
    const comment = (exact: string, end = 5) =>
      api(app, R.comments(room.id), owner.cookie, {
        method: "POST",
        body: {
          body: "Review this",
          anchor: {
            kind: "text",
            exact,
            prefix: "",
            suffix: "",
            yjs: { from: pos(0), to: pos(end) },
          },
        },
      });
    env.FLAG_OVERRIDES = "docs.enabled=false";
    expect((await comment("Hello")).status).toBe(400);
    env.FLAG_OVERRIDES = "docs.enabled=true";
    expect((await comment("world")).status).toBe(400);
    expect((await comment("Hello", 11)).status).toBe(400);
    expect((await comment("Hello")).status).toBe(201);
  } finally {
    env.FLAG_OVERRIDES = old;
    await closeOrdinaryClients(room, [peer]);
  }
});

it("Free edit_doc spends the direct room budget and refuses exhausted credits", async () => {
  const prior = env.PLAN;
  try {
    (env as { PLAN?: string }).PLAN = "free";
    const room = await fresh();
    expect((await post(room.id, { ops: REPLACE })).status).toBe(200);
    await runInDurableObject(room.stub, (r, state) => {
      const reserved = state.storage.sql
        .exec<{ v: string }>("SELECT v FROM meta WHERE k='free_edit'")
        .one().v;
      const day = Math.floor(room.clock.t / 86400000);
      expect(reserved).toBe(`${day}:16`);
      state.storage.sql.exec(
        "UPDATE meta SET v=? WHERE k='free_edit'",
        `${day}:1600`,
      );
      (r as unknown as { credits: Map<string, unknown> }).credits.clear();
    });
    expect(
      (
        await post(room.id, {
          ops: [{ op: "replace", quote: "Monday", with: "Tuesday" }],
        })
      ).status,
    ).toBe(429);
  } finally {
    (env as { PLAN?: string }).PLAN = prior;
  }
});

describe("tableIndex structural table operations over REST and MCP (#6150)", () => {
  const EMPTY_TABLE = "|  |  |  |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |";

  it("reads empty tables as GFM Markdown and deletes/replaces tables by tableIndex over REST", async () => {
    const room = await fresh(
      `# Notes\n\n${EMPTY_TABLE}\n\nMiddle\n\n<!-- oa:table-no-header -->\n|  |  |\n| --- | --- |\n|  |  |\n\nEnd\n`,
    );

    // Live doc read exposes both empty tables so agents can count tableIndex reliably.
    const liveBefore = await room.stub.markdown();
    expect(liveBefore).toContain("|  |  |  |");
    expect(liveBefore).toContain("<!-- oa:table-no-header -->");

    // Out-of-bounds tableIndex returns structured invalid_op with tableCount without mutating.
    const oob = await post(room.id, {
      ops: [{ op: "delete", tableIndex: 5 }],
    });
    expect(oob.status).toBe(400);
    expect(await errOf(oob)).toMatchObject({
      code: "bad_request",
      details: { path: "ops", reason: "invalid_op", tableCount: 2 },
    });
    expect(await room.stub.markdown()).toBe(liveBefore);

    // Ambiguous both quote & tableIndex and missing both fail cleanly.
    const both = await post(room.id, {
      ops: [{ op: "delete", quote: "Middle", tableIndex: 0 }],
    });
    expect(both.status).toBe(400);
    expect(await errOf(both)).toMatchObject({
      code: "bad_request",
      details: { path: "ops", reason: "invalid_op" },
    });

    const neither = await post(room.id, { ops: [{ op: "delete" }] });
    expect(neither.status).toBe(400);
    expect(await errOf(neither)).toMatchObject({
      code: "bad_request",
      details: { path: "ops", reason: "invalid_op" },
    });

    // Delete 2nd table (tableIndex: 1) cleanly while keeping 1st empty table intact.
    const delSecond = await post(room.id, {
      ops: [{ op: "delete", tableIndex: 1 }],
    });
    expect(delSecond.status).toBe(200);
    expect(await room.stub.markdown()).toBe(
      `# Notes\n\n${EMPTY_TABLE}\n\nMiddle\n\nEnd\n`,
    );

    // Replace 1st empty table (tableIndex: 0) with a populated GFM table.
    const repFirst = await post(room.id, {
      ops: [
        {
          op: "replace",
          tableIndex: 0,
          with: "| Owner | Status |\n| --- | --- |\n| Leo | Shipped |",
        },
      ],
    });
    expect(repFirst.status).toBe(200);
    expect(await room.stub.markdown()).toBe(
      "# Notes\n\n| Owner | Status |\n| --- | --- |\n| Leo | Shipped |\n\nMiddle\n\nEnd\n",
    );

    // Delete the now-populated table via tableIndex: 0.
    const delFirst = await post(room.id, {
      ops: [{ op: "delete", tableIndex: 0 }],
    });
    expect(delFirst.status).toBe(200);
    expect(await room.stub.markdown()).toBe("# Notes\n\nMiddle\n\nEnd\n");
  });

  it("deletes the sole empty table in a Doc over MCP and exposes strict tableIndex schemas", async () => {
    const room = await fresh(`${EMPTY_TABLE}\n`);
    const client = await mcpConnect(ownerPat);
    try {
      // Advertised MCP schema includes strictly-typed tableIndex delete & replace branches (zero additionalProperties maps).
      const { tools } = await client.listTools();
      const editTool = tools.find((t) => t.name === "edit_doc");
      expect(editTool).toBeDefined();
      expect(editTool?.description).toContain("tableIndex");
      const opsItems = (
        editTool?.inputSchema?.properties as
          | Record<string, { items?: { anyOf?: Record<string, unknown>[] } }>
          | undefined
      )?.ops?.items?.anyOf;
      expect(Array.isArray(opsItems)).toBe(true);
      const tableBranches = (opsItems ?? []).filter((b) => {
        const props = b.properties as Record<string, unknown> | undefined;
        return props && "tableIndex" in props;
      });
      expect(tableBranches).toHaveLength(2);
      for (const branch of tableBranches) {
        expect(branch.additionalProperties).toBe(false);
        expect(
          (branch.properties as Record<string, Record<string, unknown>>)
            .tableIndex,
        ).toMatchObject({ type: "integer", minimum: 0 });
      }

      // get_artifact shows the empty table as GFM Markdown.
      const readRes = await tool(client, "get_artifact", {
        id: room.id,
        includeContent: true,
      });
      expect(readRes.isError).toBeFalsy();
      expect(readRes.structuredContent?.content).toContain("|  |  |  |");

      // Delete the sole empty table in one MCP edit_doc call.
      const delRes = await tool(client, "edit_doc", {
        id: room.id,
        ops: [{ op: "delete", tableIndex: 0 }],
      });
      expect(delRes.isError).toBeFalsy();
      expect(await room.stub.markdown()).toBe("");

      // Subsequent out-of-range tableIndex: 0 fails cleanly with 0 tables.
      const oobRes = await tool(client, "edit_doc", {
        id: room.id,
        ops: [{ op: "delete", tableIndex: 0 }],
      });
      expect(oobRes.isError).toBe(true);
      expect(textOf(oobRes)).toContain("0 tables");
    } finally {
      await client.close();
    }
  });
});
