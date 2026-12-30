// The room binds each Yjs clientID to the actor that first used it (#2177).
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  docFragment,
  docToYXmlFragment,
  markdownToDoc,
  SUGGESTION_INSERT_MARK,
} from "@oa/doc-schema";
import { type Member, newId, R } from "@oa/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import {
  AUTOSAVE_IDLE_MS,
  DOC_MAX_BYTES,
  DOC_ROLE_HEADER,
  type DocRoom,
} from "../../src/docs/room.js";
import { ACTOR_HEADER, AUTHZ_AT_HEADER } from "../../src/runtime/do.js";
import {
  restoreDocVersion,
  saveDocVersion,
} from "../../src/services/doc-edit.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { putShare } from "../../src/services/shares.js";
import { getUser } from "../../src/services/users.js";
import { api, errOf, login } from "../helpers.js";
import { E, connect as mcpConnect, textOf, tool } from "../mcp-helpers.js";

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
    doc?: Y.Doc;
  } = {},
): Promise<Client> {
  const res = await room.stub.fetch("https://room/ws", {
    headers: {
      Upgrade: "websocket",
      [ACTOR_HEADER]: o.actor ?? `u:${owner.userId}`,
      [DOC_ROLE_HEADER]: o.role ?? "edit",
      [AUTHZ_AT_HEADER]: String(Date.now()),
      ...(o.name ? { "X-OA-Doc-Name": o.name } : {}),
    },
  });
  const ws = res.webSocket as WebSocket;
  ws.accept();
  const doc = o.doc ?? new Y.Doc();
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

/** A raw update frame: one struct run for `client` at `clock`: a GC of `len` clocks. */
function gcUpdate(client: number, clock: number, len: number) {
  const u = encoding.createEncoder();
  encoding.writeVarUint(u, 1); // one client
  encoding.writeVarUint(u, 1); // one struct
  encoding.writeVarUint(u, client);
  encoding.writeVarUint(u, clock);
  encoding.writeUint8(u, 0); // GC
  encoding.writeVarUint(u, len);
  encoding.writeVarUint(u, 0); // empty delete set
  const f = encoding.createEncoder();
  encoding.writeVarUint(f, 0);
  encoding.writeVarUint(f, 2);
  encoding.writeVarUint8Array(f, encoding.toUint8Array(u));
  return encoding.toUint8Array(f);
}
const clockOf = (c: Client) => Y.getState(c.doc.store, c.doc.clientID);
const BOB = "u:bob-actor";

describe("clientID ownership (#2177)", () => {
  it("refuses a forged update for another actor's clientID; the victim's later edits survive", async () => {
    const room = await fresh();
    const a = await connect(room);
    const b = await connect(room, { actor: BOB });
    write(a, "# Plan\n\nAlice typed this.\n");
    await a.ping();
    await b.until(() => mdOf(b).includes("Alice typed"));
    b.ws.send(gcUpdate(a.doc.clientID, clockOf(a), 50));
    await b.closed;
    expect(b.frames.some((f) => f.code === "bad_update")).toBe(true);
    // The victim keeps editing: nothing was discarded.
    write(a, "# Plan\n\nAlice typed this, and more.\n");
    await a.ping();
    expect(await inRoom(room, (x) => x.markdown())).toContain("and more");
    expect(await inRoom(room, (x) => x.markdown())).toContain("Alice typed");
    a.ws.close();
  });

  it("refuses a huge GC length, even for a new clientID", async () => {
    const room = await fresh();
    const b = await connect(room, { actor: BOB });
    b.ws.send(gcUpdate(123456789, 0, 1_000_000_000));
    await b.closed;
    const b2 = await connect(room, { actor: BOB });
    b2.ws.send(gcUpdate(123456790, 0, 900_000)); // under 1e6, far over 64x its bytes
    await b2.closed;
    const n = await inRoom(room, (x) => x.size());
    expect(n).toBeGreaterThan(0);
    expect(await inRoom(room, (x) => x.markdown())).toContain("Friday");
  });

  it("ownership survives a room reload", async () => {
    const room = await fresh();
    const a = await connect(room);
    write(a, "# Plan\n\nAlice typed this.\n");
    await a.ping();
    const id = a.doc.clientID;
    const row = await inRoom(room, (x) =>
      (x as unknown as { sql: SqlStorage }).sql
        .exec<{ actor: string }>(
          "SELECT actor FROM clients WHERE client = ?",
          id,
        )
        .toArray(),
    );
    expect(row).toEqual([{ actor: `u:${owner.userId}` }]);
    // A cold room: the in-memory map is gone, the table is not.
    await inRoom(room, (x) => {
      (x as unknown as { clientOwners: unknown }).clientOwners = null;
    });
    const b = await connect(room, { actor: BOB });
    b.ws.send(gcUpdate(id, clockOf(a), 5));
    await b.closed;
    a.ws.close();
  });

  it("two people editing normally are unaffected", async () => {
    const room = await fresh();
    const a = await connect(room);
    const b = await connect(room, { actor: BOB });
    write(a, "# Plan\n\nFrom Alice.\n");
    await a.ping();
    await b.until(() => mdOf(b).includes("From Alice"));
    write(b, "# Plan\n\nFrom Alice.\n\nFrom Bob.\n");
    await b.ping();
    await a.until(() => mdOf(a).includes("From Bob"));
    expect(b.ws.readyState).toBe(1);
    expect(a.ws.readyState).toBe(1);
    // A second socket of the same actor (a reconnect) keeps its clientID.
    const a2 = await connect(room);
    a2.ws.send(gcUpdate(a.doc.clientID, clockOf(a), 1));
    await a2.ping();
    a.ws.close();
    b.ws.close();
    a2.ws.close();
  });

  it("edit_doc and restore write under the server's clientID", async () => {
    const room = await fresh();
    const a = await connect(room);
    const r = await api(app, R.docOps(room.id), ownerPat, {
      method: "POST",
      body: { ops: [{ op: "replace", quote: "Friday", with: "Monday" }] },
    });
    expect(r.status).toBe(200);
    await a.until(() => mdOf(a).includes("Monday"));
    const owners = await inRoom(room, (x) =>
      (x as unknown as { sql: SqlStorage }).sql
        .exec<{ client: number; actor: string }>(
          "SELECT client, actor FROM clients",
        )
        .toArray(),
    );
    const server = owners.filter((o) => o.actor === "server");
    expect(server).toHaveLength(1);
    // The person cannot forge the server's clientID.
    const c = (server[0] as { client: number }).client;
    const b = await connect(room, { actor: BOB });
    b.ws.send(gcUpdate(c, 1_000, 5));
    await b.closed;
    // Restore also goes through it: still exactly one server clientID.
    const rr = await api(app, R.docRestore(room.id, 1), owner.cookie, {
      method: "POST",
      body: {},
    });
    expect(rr.status).toBe(201);
    const after = await inRoom(room, (x) =>
      (x as unknown as { sql: SqlStorage }).sql
        .exec<{ n: number }>(
          "SELECT count(*) n FROM clients WHERE actor = 'server'",
        )
        .one(),
    );
    expect(after.n).toBe(1);
    a.ws.close();
  });
});

describe("accepted updates are stored before they are broadcast (#2177)", () => {
  it("a peer's resync after a room restart is accepted and the doc converges", async () => {
    const room = await fresh();
    const a = await connect(room);
    const b = await connect(room, { actor: BOB });
    write(b, "# Plan\n\nShip it on Friday.\n\nBob typed this.\n");
    await b.ping();
    // Broadcast to A, which now holds Bob's structs.
    await a.until(() => mdOf(a).includes("Bob typed this."));
    // The room restarts inside the flush window: memory is gone, storage is
    // all that is left.
    await inRoom(room, (x) => {
      const r = x as unknown as {
        buffer: Uint8Array[];
        bufferBytes: number;
        clientOwners: unknown;
        sv: Map<number, number>;
        sql: SqlStorage;
      };
      r.buffer = [];
      r.bufferBytes = 0;
      r.clientOwners = null;
      const row = r.sql
        .exec<{ v: ArrayBuffer }>("SELECT v FROM meta WHERE k = 'sv'")
        .toArray()[0];
      r.sv = row ? Y.decodeStateVector(new Uint8Array(row.v)) : new Map();
    });
    a.ws.close();
    b.ws.close();
    // A reconnects with its doc, Bob's structs included: the sync resends
    // only what the room lacks, which must be nothing of Bob's.
    const a2 = await connect(room, { doc: a.doc });
    await a2.ping();
    expect(a2.ws.readyState).toBe(1);
    expect(a2.frames.some((f) => f.code === "bad_update")).toBe(false);
    expect(await inRoom(room, (x) => x.markdown())).toContain(
      "Bob typed this.",
    );
    const c = await connect(room);
    await c.until(() => mdOf(c).includes("Bob typed this."));
    a2.ws.close();
    c.ws.close();
  });
});

describe("rooms from before ownership existed (#2615)", () => {
  it("records the ids already in the doc as the server's, once, on first load", async () => {
    const room = await fresh();
    const OLD = 424242;
    // A room as the old code left it: state, no clients rows, no flag.
    await inRoom(room, (x) => {
      const r = x as unknown as {
        sql: SqlStorage;
        rowCount: number;
        rowBytes: number;
        sv: Map<number, number>;
      };
      const d = new Y.Doc();
      d.clientID = OLD;
      d.getText("t").insert(0, "old text");
      const u = Y.encodeStateAsUpdate(d);
      r.sql.exec("INSERT INTO updates (data, at) VALUES (?, ?)", u, 0);
      r.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('seeded', 1)");
      r.rowCount = 1;
      r.rowBytes = u.byteLength;
      r.sv = Y.decodeStateVector(Y.encodeStateVector(d));
    });
    const b = await connect(room, { actor: BOB });
    // Nobody can take the old id: a forged update for it is refused.
    b.ws.send(gcUpdate(OLD, 8, 1));
    await b.closed;
    expect(b.frames.some((f) => f.code === "bad_update")).toBe(true);
    const rows = await inRoom(room, (x) =>
      (x as unknown as { sql: SqlStorage }).sql
        .exec<{ actor: string }>(
          "SELECT actor FROM clients WHERE client = ?",
          OLD,
        )
        .toArray(),
    );
    expect(rows).toEqual([{ actor: "server" }]);
    // Once: a later load does not re-run it.
    const flag = await inRoom(room, (x) =>
      (x as unknown as { sql: SqlStorage }).sql
        .exec("SELECT 1 FROM meta WHERE k = 'owners_seeded'")
        .toArray(),
    );
    expect(flag).toHaveLength(1);
  });

  it("a new room is not seeded from its first state", async () => {
    const room = await fresh();
    const a = await connect(room);
    write(a, "# Plan\n\nTyped.\n");
    await a.ping();
    const n = await inRoom(room, (x) =>
      (x as unknown as { sql: SqlStorage }).sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM clients WHERE actor = 'server'",
        )
        .one(),
    );
    // Only the room's own seed id, never the person's.
    expect(n.n).toBeLessThanOrEqual(1);
    a.ws.close();
  });
});

describe("concurrent edit_doc and cached offline replay (#6089)", () => {
  it("handles concurrent edit_doc with live open tab and strips already-held server structs on cached replay", async () => {
    const room = await fresh("# Plan\n\nShip it on Friday.\n");
    const a = await connect(room);

    // Concurrent agent edit_doc while browser tab is open and editing.
    const editRes = await api(app, R.docOps(room.id), ownerPat, {
      method: "POST",
      body: { ops: [{ op: "replace", quote: "Friday", with: "Monday" }] },
    });
    expect(editRes.status).toBe(200);
    await a.until(() => mdOf(a).includes("Monday"));
    expect(a.ws.readyState).toBe(1);
    expect(a.frames.some((f) => f.code === "bad_update")).toBe(false);

    // Simulate a cached offline client that persisted server structs (seed + edit_doc)
    // and then added a local offline edit under a fresh clientID before reconnecting.
    const cached = new Y.Doc();
    Y.applyUpdate(cached, Y.encodeStateAsUpdate(a.doc));
    const offlineSnapshot = Y.encodeStateAsUpdate(cached);

    // 1. Pure duplicate cached replay (contains only server's already-held structs)
    // must NOT trigger 1007 bad frame.
    const res1 = await room.stub.fetch("https://room/ws?acks=1", {
      headers: {
        Upgrade: "websocket",
        [ACTOR_HEADER]: `u:${owner.userId}`,
        [DOC_ROLE_HEADER]: "edit",
        [AUTHZ_AT_HEADER]: String(Date.now()),
      },
    });
    const ws1 = res1.webSocket as WebSocket;
    ws1.accept();
    const frames1: { type: string; [k: string]: unknown }[] = [];
    let closed1 = false;
    ws1.addEventListener("close", () => {
      closed1 = true;
    });
    const gotAck1 = new Promise<void>((resolve) => {
      ws1.addEventListener("message", (e) => {
        if (typeof e.data === "string") {
          const f = JSON.parse(e.data) as {
            type: string;
            [k: string]: unknown;
          };
          frames1.push(f);
          if (f.type === "update_ack") resolve();
        }
      });
    });
    const dupFrame = encoding.createEncoder();
    encoding.writeVarUint(dupFrame, 0);
    syncProtocol.writeUpdate(dupFrame, offlineSnapshot);
    ws1.send(encoding.toUint8Array(dupFrame));
    await gotAck1;
    expect(closed1).toBe(false);
    expect(frames1.some((f) => f.code === "bad_update")).toBe(false);

    // 2. Mixed cached replay (already-held server structs + user's new offline edit)
    // strips server structs and applies only the user's new edit cleanly.
    const frag = docFragment(cached);
    const p = frag.get(1) as Y.XmlElement;
    const t = p.get(0) as Y.XmlText;
    t.insert(t.length, " Offline note.");
    const mixedUpdate = Y.encodeStateAsUpdate(cached);

    const gotAck2 = new Promise<void>((resolve) => {
      const onMsg = (e: MessageEvent) => {
        if (typeof e.data === "string") {
          const f = JSON.parse(e.data) as {
            type: string;
            [k: string]: unknown;
          };
          if (f.type === "update_ack") {
            ws1.removeEventListener("message", onMsg);
            resolve();
          }
        }
      };
      ws1.addEventListener("message", onMsg);
    });
    const mixedFrame = encoding.createEncoder();
    encoding.writeVarUint(mixedFrame, 0);
    syncProtocol.writeUpdate(mixedFrame, mixedUpdate);
    ws1.send(encoding.toUint8Array(mixedFrame));
    await gotAck2;
    expect(closed1).toBe(false);
    expect(frames1.some((f) => f.code === "bad_update")).toBe(false);
    await a.until(() => mdOf(a).includes("Offline note."));
    expect(await inRoom(room, (x) => x.markdown())).toContain("Offline note.");

    // 3. Forging NEW clocks past server's state vector is still strictly rejected with 1007.
    const serverRow = await inRoom(room, (x) =>
      (x as unknown as { sql: SqlStorage }).sql
        .exec<{ client: number }>(
          "SELECT client FROM clients WHERE actor = 'server'",
        )
        .one(),
    );
    const attacker = await connect(room, { actor: BOB });
    attacker.ws.send(gcUpdate(serverRow.client, 10_000, 5));
    await attacker.closed;
    expect(attacker.frames.some((f) => f.code === "bad_update")).toBe(true);

    cached.destroy();
    ws1.close();
    a.ws.close();
    await inRoom(room, async (r) => {
      await (r as unknown as { chain: Promise<unknown> }).chain;
    });
  });

  it("strips historical DeleteSets, enforces cap on post-trim delta, and handles mixed cached replay for edit and suggest roles (#6089)", async () => {
    const room = await fresh("# Plan\n\nShip it on Friday.\n");
    const a = await connect(room);

    // edit_doc creates a historical DeleteSet entry ("Friday" deleted, "Monday" inserted).
    const editRes = await api(app, R.docOps(room.id), ownerPat, {
      method: "POST",
      body: { ops: [{ op: "replace", quote: "Friday", with: "Monday" }] },
    });
    expect(editRes.status).toBe(200);
    await a.until(() => mdOf(a).includes("Monday"));

    const cached = new Y.Doc();
    Y.applyUpdate(cached, Y.encodeStateAsUpdate(a.doc));
    const pureReplayWithHistDel = Y.encodeStateAsUpdate(cached);

    // Push storedBytes to exactly 60 B below the 2 MB cap so raw
    // pureReplayWithHistDel and editMixed (> 60 B) would exceed DOC_MAX_BYTES
    // if checked pre-trim, while a tiny post-trim delta (~27 B) still fits.
    await inRoom(room, (r) => {
      const x = r as unknown as {
        bufferBytes: number;
        rowBytes: number;
        snapBytes: number;
      };
      x.bufferBytes = Math.max(
        0,
        DOC_MAX_BYTES - 60 - x.snapBytes - x.rowBytes,
      );
    });

    const rowsBefore = await inRoom(
      room,
      (r) =>
        (r as unknown as { sql: SqlStorage }).sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM updates")
          .one().n,
    );

    // 1. Pure cached replay with historical DeleteSet at near-cap:
    // ZERO doc_too_large, ZERO new DB rows, ZERO broadcast, receives update_ack!
    const res1 = await room.stub.fetch("https://room/ws?acks=1", {
      headers: {
        Upgrade: "websocket",
        [ACTOR_HEADER]: `u:${owner.userId}`,
        [DOC_ROLE_HEADER]: "edit",
        [AUTHZ_AT_HEADER]: String(Date.now()),
      },
    });
    const ws1 = res1.webSocket as WebSocket;
    ws1.accept();
    const frames1: { type: string; [k: string]: unknown }[] = [];
    const waitAck = (ws: WebSocket) =>
      new Promise<void>((resolve) => {
        const onMsg = (e: MessageEvent) => {
          if (typeof e.data === "string") {
            const f = JSON.parse(e.data) as {
              type: string;
              [k: string]: unknown;
            };
            frames1.push(f);
            if (f.type === "update_ack") {
              ws.removeEventListener("message", onMsg);
              resolve();
            }
          }
        };
        ws.addEventListener("message", onMsg);
      });
    const ack1 = waitAck(ws1);
    const f1 = encoding.createEncoder();
    encoding.writeVarUint(f1, 0);
    syncProtocol.writeUpdate(f1, pureReplayWithHistDel);
    ws1.send(encoding.toUint8Array(f1));
    await ack1;

    expect(frames1.some((f) => f.code === "doc_too_large")).toBe(false);
    expect(frames1.some((f) => f.code === "bad_update")).toBe(false);
    const rowsAfterPure = await inRoom(
      room,
      (r) =>
        (r as unknown as { sql: SqlStorage }).sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM updates")
          .one().n,
    );
    expect(rowsAfterPure).toBe(rowsBefore);

    // 2. Editor mixed cached replay near the cap: raw snapshot > 150B remaining,
    // but post-trim delta is tiny -> fits under DOC_MAX_BYTES and converges!
    const editCached = new Y.Doc();
    Y.applyUpdate(editCached, pureReplayWithHistDel);
    const pEdit = docFragment(editCached).get(1) as Y.XmlElement;
    const tEdit = pEdit.get(0) as Y.XmlText;
    tEdit.insert(tEdit.length, " Ok.");
    const editMixed = Y.encodeStateAsUpdate(editCached);
    expect(editMixed.byteLength).toBeGreaterThan(60);

    const ack2 = waitAck(ws1);
    const f2 = encoding.createEncoder();
    encoding.writeVarUint(f2, 0);
    syncProtocol.writeUpdate(f2, editMixed);
    ws1.send(encoding.toUint8Array(f2));
    await ack2;
    expect(frames1.some((f) => f.code === "doc_too_large")).toBe(false);
    await a.until(() => mdOf(a).includes("Ok."));

    // 3. Commenter ("suggest") mixed cached replay: strips server structs +
    // historical deletes and accepts valid tracked suggestion.
    await inRoom(room, (r) => {
      (r as unknown as { bufferBytes: number }).bufferBytes = 0;
    });
    const sugCached = new Y.Doc();
    Y.applyUpdate(sugCached, Y.encodeStateAsUpdate(a.doc));
    const pSug = docFragment(sugCached).get(1) as Y.XmlElement;
    const tSug = pSug.get(0) as Y.XmlText;
    tSug.insert(tSug.length, " Maybe.", {
      [SUGGESTION_INSERT_MARK]: {
        suggestionId: `sug_${newId()}`,
        authorId: viewer.userId,
        authorName: "Viewer",
        authorKind: "user",
        createdAt: new Date().toISOString(),
      },
    });
    const sugMixed = Y.encodeStateAsUpdate(sugCached);

    const resSug = await room.stub.fetch(
      "https://room/ws?acks=1&policyClose=1",
      {
        headers: {
          Upgrade: "websocket",
          [ACTOR_HEADER]: `u:${viewer.userId}`,
          [DOC_ROLE_HEADER]: "suggest",
          [AUTHZ_AT_HEADER]: String(Date.now()),
        },
      },
    );
    const wsSug = resSug.webSocket as WebSocket;
    wsSug.accept();
    const sugAck = waitAck(wsSug);
    const fSug = encoding.createEncoder();
    encoding.writeVarUint(fSug, 0);
    syncProtocol.writeUpdate(fSug, sugMixed);
    wsSug.send(encoding.toUint8Array(fSug));
    await sugAck;
    await a.until(() => mdOf(a).includes("Maybe."));

    // 4. Mixed-version forbidden_edit close code:
    // - Updated client (?policyClose=1) receives 1008 "forbidden_edit".
    // - Legacy client (no policyClose param) receives 1007 "forbidden_edit".
    const makeForbiddenUpdate = () => {
      const d = new Y.Doc();
      Y.applyUpdate(d, Y.encodeStateAsUpdate(a.doc));
      const before = Y.encodeStateVector(d);
      const p = docFragment(d).get(1) as Y.XmlElement;
      (p.get(0) as Y.XmlText).insert(0, "FORGED ");
      const u = Y.encodeStateAsUpdate(d, before);
      d.destroy();
      return u;
    };
    const closedUpdated = new Promise<{ code: number; reason: string }>((r) =>
      wsSug.addEventListener("close", (e) =>
        r({ code: e.code, reason: e.reason }),
      ),
    );
    const fBad = encoding.createEncoder();
    encoding.writeVarUint(fBad, 0);
    syncProtocol.writeUpdate(fBad, makeForbiddenUpdate());
    wsSug.send(encoding.toUint8Array(fBad));
    expect(await closedUpdated).toEqual({
      code: 1008,
      reason: "forbidden_edit",
    });

    const resLegacy = await room.stub.fetch("https://room/ws?acks=1", {
      headers: {
        Upgrade: "websocket",
        [ACTOR_HEADER]: `u:${viewer.userId}`,
        [DOC_ROLE_HEADER]: "suggest",
        [AUTHZ_AT_HEADER]: String(Date.now()),
      },
    });
    const wsLegacy = resLegacy.webSocket as WebSocket;
    wsLegacy.accept();
    const closedLegacy = new Promise<{ code: number; reason: string }>((r) =>
      wsLegacy.addEventListener("close", (e) =>
        r({ code: e.code, reason: e.reason }),
      ),
    );
    const fBadLegacy = encoding.createEncoder();
    encoding.writeVarUint(fBadLegacy, 0);
    syncProtocol.writeUpdate(fBadLegacy, makeForbiddenUpdate());
    wsLegacy.send(encoding.toUint8Array(fBadLegacy));
    expect(await closedLegacy).toEqual({
      code: 1007,
      reason: "forbidden_edit",
    });

    cached.destroy();
    editCached.destroy();
    sugCached.destroy();
    ws1.close();
    a.ws.close();
    await inRoom(room, async (r) => {
      await (r as unknown as { chain: Promise<unknown> }).chain;
    });
  });

  it("strips delete-only historical replays on SYNC_STEP2 and SYNC_UPDATE at 1 byte under DOC_MAX_BYTES for owner and editor while keeping genuinely new deletes (#6089)", async () => {
    const room = await fresh("# Plan\n\nShip it on Friday.\n");
    const a = await connect(room);

    // edit_doc creates a historical DeleteSet entry ("Friday" deleted, "Monday" inserted).
    const editRes = await api(app, R.docOps(room.id), ownerPat, {
      method: "POST",
      body: { ops: [{ op: "replace", quote: "Friday", with: "Monday" }] },
    });
    expect(editRes.status).toBe(200);
    await a.until(() => mdOf(a).includes("Monday"));

    // Build a normal SYNC_STEP2 diff against the server's matching state vector:
    // Y.encodeStateAsUpdate(cached, serverSV) emits 0 structs + 1 historical delete range.
    const serverSv = await inRoom(room, (r) =>
      Y.encodeStateVector((r as unknown as { sv: Map<number, number> }).sv),
    );
    const cached = new Y.Doc();
    Y.applyUpdate(cached, Y.encodeStateAsUpdate(a.doc));
    const deleteOnlyHistorical = Y.encodeStateAsUpdate(cached, serverSv);
    const decodedDel = Y.decodeUpdate(deleteOnlyHistorical);
    expect(decodedDel.structs).toHaveLength(0);
    expect(decodedDel.ds.clients.size).toBeGreaterThan(0);
    expect(deleteOnlyHistorical.byteLength).toBeGreaterThan(1);

    // Leave EXACTLY 1 byte remaining under DOC_MAX_BYTES.
    const beforeState = await inRoom(room, (r) => {
      const x = r as unknown as {
        bufferBytes: number;
        rowBytes: number;
        snapBytes: number;
        storedBytes: () => number;
        sql: SqlStorage;
      };
      x.bufferBytes = Math.max(0, DOC_MAX_BYTES - 1 - x.snapBytes - x.rowBytes);
      return {
        stored: x.storedBytes(),
        rows: x.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM updates")
          .one().n,
      };
    });
    expect(beforeState.stored).toBe(DOC_MAX_BYTES - 1);

    let peerBinaryCount = 0;
    const onPeerMsg = (e: MessageEvent) => {
      if (e.data instanceof ArrayBuffer) peerBinaryCount++;
    };
    a.ws.addEventListener("message", onPeerMsg);

    const openSocket = async (actor: string) => {
      const res = await room.stub.fetch("https://room/ws?acks=1", {
        headers: {
          Upgrade: "websocket",
          [ACTOR_HEADER]: actor,
          [DOC_ROLE_HEADER]: "edit",
          [AUTHZ_AT_HEADER]: String(Date.now()),
        },
      });
      const ws = res.webSocket as WebSocket;
      ws.accept();
      const frames: { type: string; [k: string]: unknown }[] = [];
      let closed = false;
      ws.addEventListener("close", () => {
        closed = true;
      });
      ws.addEventListener("message", (e) => {
        if (typeof e.data === "string") {
          frames.push(
            JSON.parse(e.data) as { type: string; [k: string]: unknown },
          );
        }
      });
      const waitAck = () =>
        new Promise<void>((resolve) => {
          const onMsg = (e: MessageEvent) => {
            if (typeof e.data === "string") {
              const f = JSON.parse(e.data) as { type: string };
              if (f.type === "update_ack") {
                ws.removeEventListener("message", onMsg);
                resolve();
              }
            }
          };
          ws.addEventListener("message", onMsg);
        });
      return { ws, frames, isClosed: () => closed, waitAck };
    };

    const wsOwner = await openSocket(`u:${owner.userId}`);
    const wsEditor = await openSocket(`u:${viewer.userId}`);

    // Send delete-only historical replay as BOTH SYNC_STEP2 (sub=1) and SYNC_UPDATE (sub=2)
    // from BOTH owner and another editor with only 1 byte left under DOC_MAX_BYTES.
    for (const sock of [wsOwner, wsEditor]) {
      const step2 = encoding.createEncoder();
      encoding.writeVarUint(step2, 0); // messageSync
      encoding.writeVarUint(step2, 1); // messageYjsSyncStep2
      encoding.writeVarUint8Array(step2, deleteOnlyHistorical);
      sock.ws.send(encoding.toUint8Array(step2));

      const ackP = sock.waitAck();
      const upd = encoding.createEncoder();
      encoding.writeVarUint(upd, 0); // messageSync
      syncProtocol.writeUpdate(upd, deleteOnlyHistorical);
      sock.ws.send(encoding.toUint8Array(upd));
      await ackP;

      expect(sock.isClosed()).toBe(false);
      expect(sock.frames.some((f) => f.code === "doc_too_large")).toBe(false);
      expect(sock.frames.some((f) => f.code === "bad_update")).toBe(false);
    }

    const afterState = await inRoom(room, (r) => {
      const x = r as unknown as {
        storedBytes: () => number;
        sql: SqlStorage;
      };
      return {
        stored: x.storedBytes(),
        rows: x.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM updates")
          .one().n,
      };
    });
    expect(afterState).toEqual(beforeState);
    expect(peerBinaryCount).toBe(0);
    a.ws.removeEventListener("message", onPeerMsg);

    // Now confirm genuinely new deletes combined with historical deletes in a
    // delete-only replay ARE retained and broadcast after stripping historical ones.
    await inRoom(room, (r) => {
      (r as unknown as { bufferBytes: number }).bufferBytes = 0;
    });
    const delDoc = new Y.Doc();
    Y.applyUpdate(delDoc, Y.encodeStateAsUpdate(cached));
    const p = docFragment(delDoc).get(1) as Y.XmlElement;
    const t = p.get(0) as Y.XmlText;
    const mondayIdx = t.toString().indexOf("Monday");
    expect(mondayIdx).toBeGreaterThanOrEqual(0);
    t.delete(mondayIdx, "Monday".length);
    const mixedDelOnly = Y.encodeStateAsUpdate(delDoc, serverSv);
    expect(Y.decodeUpdate(mixedDelOnly).structs).toHaveLength(0);

    const editorAck = wsEditor.waitAck();
    const updNewDel = encoding.createEncoder();
    encoding.writeVarUint(updNewDel, 0);
    syncProtocol.writeUpdate(updNewDel, mixedDelOnly);
    wsEditor.ws.send(encoding.toUint8Array(updNewDel));
    await editorAck;

    await a.until(() => !mdOf(a).includes("Monday"));
    expect(await inRoom(room, (x) => x.markdown())).not.toContain("Monday");

    cached.destroy();
    delDoc.destroy();
    wsOwner.ws.close();
    wsEditor.ws.close();
    a.ws.close();
    await inRoom(room, async (r) => {
      await (r as unknown as { chain: Promise<unknown> }).chain;
    });
  });
});
