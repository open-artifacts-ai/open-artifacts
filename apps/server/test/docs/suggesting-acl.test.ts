// #4142 Slice 1: Server-side Commenter ACL enforcement in DocRoom & R.doc,
// behind Quonfig flag `docs.suggesting_and_ask_bar`.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  docFragment,
  docSchema,
  docToMarkdown,
  docToYXmlFragment,
  extractSuggestions,
  SUGGESTION_DELETE_MARK,
  SUGGESTION_INSERT_MARK,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import {
  COMMENT_STATUS_CHANGED_HEADER,
  DOCS_SUGGESTING_FLAG,
  type Member,
  newId,
  R,
} from "@oa/shared";
import * as encoding from "lib0/encoding";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createApp } from "../../src/app.js";
import { DOC_MAX_BYTES } from "../../src/docs/room.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { putShare } from "../../src/services/shares.js";
import { getUser } from "../../src/services/users.js";
import { api, login } from "../helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

type U = { cookie: string; userId: string; member: Member; email: string };
let owner: U;
let editor: U;
let commenter: U;
let commenterB: U;
let viewer: U;
let guestCommenter: U;
let guestViewer: U;

const savedPlan = (env as { PLAN?: string }).PLAN;
const savedFlagOverrides = (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES;
const savedDocSwitch = DOC_SWITCH.creation;
DOC_SWITCH.creation = true;

async function mk(prefix: string, role: Member["role"]): Promise<U> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, role);
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  return { ...l, member: m, email };
}

beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  owner = await mk("sug-owner", "member");
  editor = await mk("sug-editor", "member");
  commenter = await mk("sug-commenter", "member");
  commenterB = await mk("sug-commenter-b", "member");
  viewer = await mk("sug-viewer", "member");
  guestCommenter = await mk("sug-gcomm", "guest");
  guestViewer = await mk("sug-gview", "guest");
});

afterAll(() => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES = savedFlagOverrides;
  DOC_SWITCH.creation = savedDocSwitch;
});

async function mkDoc(
  opts: {
    visibility?: "private" | "team" | "public";
    comments?: boolean;
    content?: string;
  } = {},
) {
  const r = await api(app, R.artifacts, owner.cookie, {
    method: "POST",
    body: {
      title: "Launch Plan",
      format: "doc",
      content: opts.content ?? "Hello world today.\n",
      visibility: opts.visibility ?? "private",
      ...(opts.comments === false ? { comments: false } : {}),
    },
  });
  expect(r.status).toBe(201);
  const id = ((await r.json()) as { id: string }).id;
  await putShare(env, owner.member, id, {
    email: editor.email,
    role: "editor",
  });
  await putShare(env, owner.member, id, {
    email: commenter.email,
    role: "commenter",
  });
  await putShare(env, owner.member, id, {
    email: commenterB.email,
    role: "commenter",
  });
  await putShare(env, owner.member, id, {
    email: viewer.email,
    role: "viewer",
  });
  await putShare(env, owner.member, id, {
    email: guestCommenter.email,
    role: "commenter",
  });
  await putShare(env, owner.member, id, {
    email: guestViewer.email,
    role: "viewer",
  });
  return id;
}

type Hello = {
  type: string;
  role: string;
  reason?: string;
  bytes: number;
  cap: number;
  version: number;
};

type Sock = {
  ws: WebSocket;
  hello: Promise<Hello>;
  textFrames: string[];
  binaryFrames: Uint8Array[];
  closed: Promise<{ code: number; reason: string }>;
};

function wrap(ws: WebSocket): Sock {
  const textFrames: string[] = [];
  const binaryFrames: Uint8Array[] = [];
  let resolveHello: (h: Hello) => void = () => {};
  const hello = new Promise<Hello>((r) => {
    resolveHello = r;
  });
  ws.addEventListener("message", (e) => {
    if (typeof e.data === "string") {
      textFrames.push(e.data);
      const parsed = JSON.parse(e.data) as Hello;
      if (parsed.type === "hello") resolveHello(parsed);
    } else if (e.data instanceof ArrayBuffer) {
      binaryFrames.push(new Uint8Array(e.data));
    }
  });
  const closed = new Promise<{ code: number; reason: string }>((res) =>
    ws.addEventListener("close", (e) => {
      const ev = e as CloseEvent;
      res({ code: ev.code, reason: ev.reason });
    }),
  );
  ws.accept();
  return { ws, hello, textFrames, binaryFrames, closed };
}

let ipSeq = 0;
const ip = () => `198.51.101.${(++ipSeq % 250) + 1}`;

function roomOf(id: string) {
  if (!env.DOC_ROOM) throw new Error("no DOC_ROOM binding");
  return env.DOC_ROOM.get(env.DOC_ROOM.idFromName(id));
}

async function openSock(
  id: string,
  auth: string | null,
  headers: Record<string, string> = {},
): Promise<Sock> {
  const r = await api(app, R.doc(id), auth, {
    headers: { upgrade: "websocket", "cf-connecting-ip": ip(), ...headers },
  });
  if (!r.webSocket) throw new Error(`expected websocket, got ${r.status}`);
  return wrap(r.webSocket);
}

function syncUpdateFrame(update: Uint8Array, sub = 2): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0); // MSG_SYNC
  encoding.writeVarUint(enc, sub); // SYNC_UPDATE=2 or SYNC_STEP2=1
  encoding.writeVarUint8Array(enc, update);
  return encoding.toUint8Array(enc);
}

function syncStep1Frame(ydoc: Y.Doc): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0);
  encoding.writeVarUint(enc, 0);
  encoding.writeVarUint8Array(enc, Y.encodeStateVector(ydoc));
  return encoding.toUint8Array(enc);
}

async function syncClientDoc(sock: Sock): Promise<Y.Doc> {
  const ydoc = new Y.Doc();
  sock.ws.send(syncStep1Frame(ydoc));
  await vi.waitFor(() =>
    expect(sock.binaryFrames.length).toBeGreaterThanOrEqual(2),
  );
  for (const frame of sock.binaryFrames) {
    // Frame 0 is server's SYNC_STEP1; subsequent frames are SYNC_UPDATE / SYNC_STEP2
    if (frame[0] === 0 && (frame[1] === 1 || frame[1] === 2)) {
      // Decode varUint8Array payload from lib0
      const lenOff = 2;
      let len = 0;
      let shift = 0;
      let i = lenOff;
      while (i < frame.length) {
        const b = frame[i++] as number;
        len |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) break;
        shift += 7;
      }
      const payload = frame.slice(i, i + len);
      if (payload.byteLength > 0) Y.applyUpdate(ydoc, payload);
    }
  }
  return ydoc;
}

describe("DocRoom Commenter ACL & Quonfig flag gating (#4142)", () => {
  it("fails closed when docs.suggesting_and_ask_bar is OFF (Commenter stays read-only)", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}=false`;
    const id = await mkDoc();
    const s = await openSock(id, commenter.cookie);
    const h = await s.hello;
    expect(h.role).toBe("read");
    expect(h.reason).toBe("access");
    s.ws.close();
  });

  it("grants edit / suggest / read roles accurately when flag is ON", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc();

    const sOwner = await openSock(id, owner.cookie);
    expect((await sOwner.hello).role).toBe("edit");
    sOwner.ws.close();

    const sEditor = await openSock(id, editor.cookie);
    expect((await sEditor.hello).role).toBe("edit");
    sEditor.ws.close();

    const sCommenter = await openSock(id, commenter.cookie);
    expect((await sCommenter.hello).role).toBe("suggest");
    sCommenter.ws.close();

    // Signed-in guests with a Commenter share stay read-only ("read") per OA's
    // guest isolation model and cannot submit suggestions.
    const sGuestCommenter = await openSock(id, guestCommenter.cookie);
    const guestHello = await sGuestCommenter.hello;
    expect(guestHello.role).toBe("read");
    expect(guestHello.reason).toBe("access");
    const guestDoc = await syncClientDoc(sGuestCommenter);
    const beforeGuest = Y.encodeStateVector(guestDoc);
    guestDoc.transact(() => {
      const para = docFragment(guestDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "GuestSug ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "guest-sug",
          authorId: guestCommenter.userId,
          authorName: "Guest",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    sGuestCommenter.ws.send(
      syncUpdateFrame(Y.encodeStateAsUpdate(guestDoc, beforeGuest)),
    );
    sGuestCommenter.ws.close();
    expect(await roomOf(id).markdown()).toBe("Hello world today.\n");

    const sViewer = await openSock(id, viewer.cookie);
    expect((await sViewer.hello).role).toBe("read");
    sViewer.ws.close();

    const sGuestViewer = await openSock(id, guestViewer.cookie);
    expect((await sGuestViewer.hello).role).toBe("read");
    sGuestViewer.ws.close();

    // Anonymous, embed, and signed-in Viewers stay read-only even on public/team docs.
    const pub = await mkDoc({ visibility: "public" });
    const sAnon = await openSock(pub, null);
    expect((await sAnon.hello).role).toBe("read");
    sAnon.ws.close();

    const sPubViewer = await openSock(pub, viewer.cookie);
    expect((await sPubViewer.hello).role).toBe("read");
    sPubViewer.ws.close();

    const teamDoc = await mkDoc({ visibility: "team" });
    const sTeamViewer = await openSock(teamDoc, viewer.cookie);
    expect((await sTeamViewer.hello).role).toBe("read");
    sTeamViewer.ws.close();

    const sEmbed = await openSock(pub, commenter.cookie, { "x-oa-embed": "1" });
    expect((await sEmbed.hello).role).toBe("read");
    sEmbed.ws.close();

    // Comments disabled on doc: Commenter falls back to read.
    const noComments = await mkDoc({ comments: false });
    const sNoComm = await openSock(noComments, commenter.cookie);
    expect((await sNoComm.hello).role).toBe("read");
    sNoComm.ws.close();
  });

  it("allows a Commenter to create and withdraw their own tracked suggestion", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Hello world.\n" });

    const sCommenter = await openSock(id, commenter.cookie);
    expect((await sCommenter.hello).role).toBe("suggest");
    const ydoc = await syncClientDoc(sCommenter);

    // Build a legitimate Replace suggestion owned by commenter.userId.
    const before = Y.encodeStateVector(ydoc);
    ydoc.transact(() => {
      const frag = docFragment(ydoc);
      const para = frag.get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      const attrs = {
        suggestionId: "sug-c1",
        authorId: commenter.userId,
        authorName: "Commenter",
        authorKind: "user",
        createdAt: "2026-12-09T04:00:00.000Z",
      };
      // Mark "Hello" as suggestionDelete, insert "Goodbye" as suggestionInsert.
      ytext.format(0, 5, { [SUGGESTION_DELETE_MARK]: attrs });
      ytext.insert(5, "Goodbye", { [SUGGESTION_INSERT_MARK]: attrs });
    });
    const update = Y.encodeStateAsUpdate(ydoc, before);
    sCommenter.ws.send(syncUpdateFrame(update));

    // Verify stored doc on server has the suggestion.
    const sOwner = await openSock(id, owner.cookie);
    await sOwner.hello;
    const ownerDoc = await syncClientDoc(sOwner);
    const sugs = extractSuggestions(yXmlFragmentToDoc(docFragment(ownerDoc)));
    expect(sugs).toHaveLength(1);
    expect(sugs[0]).toMatchObject({
      suggestionId: "sug-c1",
      authorId: commenter.userId,
      kind: "replace",
      deletedText: "Hello",
      insertedText: "Goodbye",
    });

    // Now Commenter withdraws their own suggestion (unwraps delete, removes insert).
    const beforeWithdraw = Y.encodeStateVector(ydoc);
    ydoc.transact(() => {
      const frag = docFragment(ydoc);
      const para = frag.get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.format(0, 5, { [SUGGESTION_DELETE_MARK]: null });
      ytext.delete(5, 7);
    });
    sCommenter.ws.send(
      syncUpdateFrame(Y.encodeStateAsUpdate(ydoc, beforeWithdraw)),
    );

    // Verify room reflects withdrawal cleanly.
    const sCheck = await openSock(id, owner.cookie);
    await sCheck.hello;
    const checkDoc = await syncClientDoc(sCheck);
    expect(
      extractSuggestions(yXmlFragmentToDoc(docFragment(checkDoc))),
    ).toEqual([]);
    expect(docToMarkdown(yXmlFragmentToDoc(docFragment(checkDoc)))).toBe(
      "Hello world.\n",
    );

    sCommenter.ws.close();
    sOwner.ws.close();
    sCheck.ws.close();
  });

  it("rejects forged direct edit (unmarked text) from a Commenter socket", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Committed prose.\n" });
    const sCommenter = await openSock(id, commenter.cookie);
    expect((await sCommenter.hello).role).toBe("suggest");
    const ydoc = await syncClientDoc(sCommenter);

    const before = Y.encodeStateVector(ydoc);
    ydoc.transact(() => {
      const para = docFragment(ydoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "FORGED ");
    });
    sCommenter.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(ydoc, before)));

    const closed = await sCommenter.closed;
    expect(closed.code).toBe(1007);
    expect(
      sCommenter.textFrames.some((f) => f.includes('"code":"forbidden_edit"')),
    ).toBe(true);

    // Committed doc on server must remain untouched.
    expect(await roomOf(id).markdown()).toBe("Committed prose.\n");
  });

  it("rejects forged direct edit sent via SYNC_STEP2 from a Commenter socket", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Committed prose.\n" });
    const sCommenter = await openSock(id, commenter.cookie);
    await sCommenter.hello;
    const ydoc = await syncClientDoc(sCommenter);

    const before = Y.encodeStateVector(ydoc);
    ydoc.transact(() => {
      const para = docFragment(ydoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.delete(0, 9);
    });
    // Send as SYNC_STEP2 (sub=1) instead of SYNC_UPDATE (sub=2).
    sCommenter.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(ydoc, before), 1));

    const closed = await sCommenter.closed;
    expect(closed.code).toBe(1007);
    expect(await roomOf(id).markdown()).toBe("Committed prose.\n");
  });

  it("rejects authorId spoofing and authorKind spoofing from a Commenter socket", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Committed prose.\n" });

    // Spoof owner's userId.
    const s1 = await openSock(id, commenter.cookie);
    await s1.hello;
    const ydoc1 = await syncClientDoc(s1);
    const b1 = Y.encodeStateVector(ydoc1);
    ydoc1.transact(() => {
      const para = docFragment(ydoc1).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "Spoof ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "spoof-1",
          authorId: owner.userId,
          authorName: "Owner",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    s1.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(ydoc1, b1)));
    expect((await s1.closed).code).toBe(1007);

    // Spoof authorKind: "agent".
    const s2 = await openSock(id, commenter.cookie);
    await s2.hello;
    const ydoc2 = await syncClientDoc(s2);
    const b2 = Y.encodeStateVector(ydoc2);
    ydoc2.transact(() => {
      const para = docFragment(ydoc2).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "Bot ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "spoof-2",
          authorId: commenter.userId,
          authorName: "Fake Bot",
          authorKind: "agent",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    s2.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(ydoc2, b2)));
    expect((await s2.closed).code).toBe(1007);

    expect(await roomOf(id).markdown()).toBe("Committed prose.\n");
  });

  it("rejects Commenter attempting to accept or strip another author's suggestion marks", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Alpha beta.\n" });

    // Owner writes a suggestion first.
    const sOwner = await openSock(id, owner.cookie);
    await sOwner.hello;
    const ownerDoc = await syncClientDoc(sOwner);
    const b0 = Y.encodeStateVector(ownerDoc);
    ownerDoc.transact(() => {
      const para = docFragment(ownerDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "Intro ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "owner-sug",
          authorId: owner.userId,
          authorName: "Owner",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    sOwner.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(ownerDoc, b0)));
    sOwner.ws.close();

    // Commenter connects and attempts to forge an Accept (strip owner's mark).
    const sCommenter = await openSock(id, commenter.cookie);
    await sCommenter.hello;
    const cDoc = await syncClientDoc(sCommenter);
    const b1 = Y.encodeStateVector(cDoc);
    cDoc.transact(() => {
      const para = docFragment(cDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.format(0, 6, { [SUGGESTION_INSERT_MARK]: null });
    });
    sCommenter.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(cDoc, b1)));
    expect((await sCommenter.closed).code).toBe(1007);

    // Owner's suggestion must still be intact.
    const sVerify = await openSock(id, owner.cookie);
    await sVerify.hello;
    const vDoc = await syncClientDoc(sVerify);
    const sugs = extractSuggestions(yXmlFragmentToDoc(docFragment(vDoc)));
    expect(sugs).toHaveLength(1);
    expect(sugs[0]?.suggestionId).toBe("owner-sug");
    sVerify.ws.close();
  });

  it("rejects Commenter attempting to write to another Y.Doc root outside default", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Safe text.\n" });

    const sCommenter = await openSock(id, commenter.cookie);
    await sCommenter.hello;
    const cDoc = await syncClientDoc(sCommenter);
    const b = Y.encodeStateVector(cDoc);
    cDoc.transact(() => {
      cDoc.getMap("evil").set("pwn", true);
    });
    sCommenter.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(cDoc, b)));
    expect((await sCommenter.closed).code).toBe(1007);
  });

  it("rejects Commenter attempting to self-accept their own suggestion", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Base text.\n" });

    const sCommenter = await openSock(id, commenter.cookie);
    await sCommenter.hello;
    const cDoc = await syncClientDoc(sCommenter);

    // Legitimately add own insertion.
    const b1 = Y.encodeStateVector(cDoc);
    cDoc.transact(() => {
      const para = docFragment(cDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "Suggested ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "self-sug",
          authorId: commenter.userId,
          authorName: "Commenter",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    sCommenter.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(cDoc, b1)));

    // Wait for server to hold it.
    const sCheck = await openSock(id, owner.cookie);
    await sCheck.hello;
    await vi.waitFor(async () => {
      const d = await syncClientDoc(sCheck);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(d))),
      ).toHaveLength(1);
    });
    sCheck.ws.close();

    // Now Commenter tries to self-accept (strip own suggestionInsert mark).
    const b2 = Y.encodeStateVector(cDoc);
    cDoc.transact(() => {
      const para = docFragment(cDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.format(0, 10, { [SUGGESTION_INSERT_MARK]: null });
    });
    sCommenter.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(cDoc, b2)));
    expect((await sCommenter.closed).code).toBe(1007);

    // Verify suggestion is still pending (not committed).
    const sVerify = await openSock(id, owner.cookie);
    await sVerify.hello;
    const vDoc = await syncClientDoc(sVerify);
    expect(
      extractSuggestions(yXmlFragmentToDoc(docFragment(vDoc))),
    ).toHaveLength(1);
    sVerify.ws.close();
  });

  it("rejects Yjs pending deletion (future-clock DeleteSet) smuggling from a Commenter socket", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Hello.\n" });

    // Owner and Commenter sync the initial doc.
    const sOwner = await openSock(id, owner.cookie);
    await sOwner.hello;
    const ownerDoc = await syncClientDoc(sOwner);

    const sCommenter = await openSock(id, commenter.cookie);
    await sCommenter.hello;
    const commenterDoc = await syncClientDoc(sCommenter);

    // Owner prepares a future edit (" world") that has NOT been sent to the room yet.
    const beforeOwner = Y.encodeStateVector(ownerDoc);
    ownerDoc.transact(() => {
      const para = docFragment(ownerDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(5, " world");
    });
    const futureEditorUpdate = Y.encodeStateAsUpdate(ownerDoc, beforeOwner);

    // Attacker applies that future update locally, deletes " world", and sends
    // ONLY the delete-only update (which would hide in Yjs pendingDs until the
    // editor writes).
    Y.applyUpdate(commenterDoc, futureEditorUpdate);
    const beforeDel = Y.encodeStateVector(commenterDoc);
    commenterDoc.transact(() => {
      const para = docFragment(commenterDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.delete(5, 6);
    });
    const maliciousPendingDelete = Y.encodeStateAsUpdate(
      commenterDoc,
      beforeDel,
    );

    sCommenter.ws.send(syncUpdateFrame(maliciousPendingDelete));
    const closed = await sCommenter.closed;
    expect(closed.code).toBe(1007);
    expect(
      sCommenter.textFrames.some((f) => f.includes('"code":"forbidden_edit"')),
    ).toBe(true);

    // Now the Owner sends their legitimate update: committed prose must NOT be
    // silently deleted by any smuggled pendingDs.
    sOwner.ws.send(syncUpdateFrame(futureEditorUpdate));
    await vi.waitFor(async () => {
      expect(await roomOf(id).markdown()).toBe("Hello world.\n");
    });
    sOwner.ws.close();
  });

  it("rejects Yjs pending future-clock struct smuggling from a Commenter socket", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Hello.\n" });

    const sOwner = await openSock(id, owner.cookie);
    await sOwner.hello;
    const ownerDoc = await syncClientDoc(sOwner);

    const sCommenter = await openSock(id, commenter.cookie);
    await sCommenter.hello;
    const commenterDoc = await syncClientDoc(sCommenter);

    // Owner writes a future update not yet sent to the room.
    const beforeOwner = Y.encodeStateVector(ownerDoc);
    ownerDoc.transact(() => {
      const para = docFragment(ownerDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(5, " world");
    });
    const futureEditorUpdate = Y.encodeStateAsUpdate(ownerDoc, beforeOwner);

    // Attacker applies the unseen owner update locally and inserts unmarked
    // prose anchored after the owner's unseen item (creates a pendingStruct
    // waiting on owner's future clock).
    Y.applyUpdate(commenterDoc, futureEditorUpdate);
    const beforeEvil = Y.encodeStateVector(commenterDoc);
    commenterDoc.transact(() => {
      const para = docFragment(commenterDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(11, " PWNED");
    });
    const maliciousPendingStruct = Y.encodeStateAsUpdate(
      commenterDoc,
      beforeEvil,
    );

    sCommenter.ws.send(syncUpdateFrame(maliciousPendingStruct));
    const closed = await sCommenter.closed;
    expect(closed.code).toBe(1007);
    expect(
      sCommenter.textFrames.some((f) => f.includes('"code":"forbidden_edit"')),
    ).toBe(true);

    // When the Owner's real edit arrives, zero smuggled text activates.
    sOwner.ws.send(syncUpdateFrame(futureEditorUpdate));
    await vi.waitFor(async () => {
      expect(await roomOf(id).markdown()).toBe("Hello world.\n");
    });
    sOwner.ws.close();
  });

  it("rejects Commenter B reusing Commenter A's suggestionId", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Alpha beta.\n" });

    // Commenter A creates a legitimate suggestion "shared-id".
    const sA = await openSock(id, commenter.cookie);
    await sA.hello;
    const docA = await syncClientDoc(sA);
    const bA = Y.encodeStateVector(docA);
    docA.transact(() => {
      const para = docFragment(docA).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "One ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "shared-id",
          authorId: commenter.userId,
          authorName: "Commenter A",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    sA.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docA, bA)));

    // Wait for server to hold Commenter A's suggestion.
    const sCheck = await openSock(id, owner.cookie);
    await sCheck.hello;
    await vi.waitFor(async () => {
      const d = await syncClientDoc(sCheck);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(d))),
      ).toHaveLength(1);
    });
    sCheck.ws.close();
    sA.ws.close();

    // Commenter B tries to attach their own mark under "shared-id".
    const sB = await openSock(id, commenterB.cookie);
    expect((await sB.hello).role).toBe("suggest");
    const docB = await syncClientDoc(sB);
    const bB = Y.encodeStateVector(docB);
    docB.transact(() => {
      const para = docFragment(docB).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " Two", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "shared-id",
          authorId: commenterB.userId,
          authorName: "Commenter B",
          authorKind: "user",
          createdAt: "2026-12-09T04:01:00.000Z",
        },
      });
    });
    sB.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docB, bB)));
    const closed = await sB.closed;
    expect(closed.code).toBe(1007);
    expect(
      sB.textFrames.some((f) => f.includes('"code":"forbidden_edit"')),
    ).toBe(true);

    // Server must still contain ONLY Commenter A's suggestion.
    const sVerify = await openSock(id, owner.cookie);
    await sVerify.hello;
    const vDoc = await syncClientDoc(sVerify);
    const sugs = extractSuggestions(yXmlFragmentToDoc(docFragment(vDoc)));
    expect(sugs).toHaveLength(1);
    expect(sugs[0]?.authorId).toBe(commenter.userId);
    sVerify.ws.close();
  });

  it("allows a Commenter to type the first suggestion into an empty paragraph (Y.XmlText child)", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    // Empty markdown seeds a doc with an empty <paragraph/> (0 children, no Y.XmlText yet).
    const id = await mkDoc({ content: "" });

    const sCommenter = await openSock(id, commenter.cookie);
    expect((await sCommenter.hello).role).toBe("suggest");
    const ydoc = await syncClientDoc(sCommenter);

    const before = Y.encodeStateVector(ydoc);
    ydoc.transact(() => {
      const para = docFragment(ydoc).get(0) as Y.XmlElement;
      expect(para.length).toBe(0);
      const ytext = new Y.XmlText();
      ytext.insert(0, "First draft", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "empty-para-sug",
          authorId: commenter.userId,
          authorName: "Commenter",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
      para.insert(0, [ytext]);
    });
    sCommenter.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(ydoc, before)));

    const sOwner = await openSock(id, owner.cookie);
    await sOwner.hello;
    await vi.waitFor(async () => {
      const ownerDoc = await syncClientDoc(sOwner);
      const sugs = extractSuggestions(yXmlFragmentToDoc(docFragment(ownerDoc)));
      expect(sugs).toHaveLength(1);
      expect(sugs[0]).toMatchObject({
        suggestionId: "empty-para-sug",
        authorId: commenter.userId,
        kind: "insert",
        insertedText: "First draft",
      });
    });

    sCommenter.ws.close();
    sOwner.ws.close();
  });

  it("still rejects Commenter inserting Y.XmlElement or placing Y.XmlText outside a textblock", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "" });

    // 1. Inserting a new Y.XmlElement (e.g. a second paragraph) must be rejected.
    const s1 = await openSock(id, commenter.cookie);
    await s1.hello;
    const doc1 = await syncClientDoc(s1);
    const b1 = Y.encodeStateVector(doc1);
    doc1.transact(() => {
      const frag = docFragment(doc1);
      const p2 = new Y.XmlElement("paragraph");
      frag.insert(frag.length, [p2]);
    });
    s1.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(doc1, b1)));
    expect((await s1.closed).code).toBe(1007);

    // 2. Inserting a Y.XmlText directly into the root Y.XmlFragment must be rejected.
    const s2 = await openSock(id, commenter.cookie);
    await s2.hello;
    const doc2 = await syncClientDoc(s2);
    const b2 = Y.encodeStateVector(doc2);
    doc2.transact(() => {
      const frag = docFragment(doc2);
      const stray = new Y.XmlText();
      frag.insert(frag.length, [stray]);
    });
    s2.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(doc2, b2)));
    expect((await s2.closed).code).toBe(1007);
  });

  it("rejects Commenter Y.XmlText item that inherits a non-null parentSub (map key) during integration", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    // A heading textblock has an existing "level" map attribute (parentSub="level").
    const id = await mkDoc({ content: "# Heading\n" });

    const sCommenter = await openSock(id, commenter.cookie);
    expect((await sCommenter.hello).role).toBe("suggest");
    const cDoc = await syncClientDoc(sCommenter);

    const before = Y.encodeStateVector(cDoc);
    cDoc.transact(() => {
      const heading = docFragment(cDoc).get(0) as Y.XmlElement;
      // Overwriting an existing map key links `origin` to the prior map item,
      // so Yjs omits parentSub on the wire (decoded.parentSub === null) and
      // inherits parentSub = "level" during integration.
      heading.setAttribute("level", new Y.XmlText() as unknown as string);
    });
    const attackUpdate = Y.encodeStateAsUpdate(cDoc, before);
    // Prove the crafted update bypasses the pre-integration decoded.parentSub check.
    const decoded = Y.decodeUpdate(attackUpdate);
    expect(
      decoded.structs.some(
        (st) =>
          st instanceof Y.Item &&
          st.parentSub === null &&
          st.content instanceof Y.ContentType &&
          st.content.type instanceof Y.XmlText,
      ),
    ).toBe(true);

    sCommenter.ws.send(syncUpdateFrame(attackUpdate));
    const closed = await sCommenter.closed;
    expect(closed.code).toBe(1007);
    expect(
      sCommenter.textFrames.some((f) => f.includes('"code":"forbidden_edit"')),
    ).toBe(true);

    // Heading attribute on server must remain intact.
    const sVerify = await openSock(id, owner.cookie);
    await sVerify.hello;
    const vDoc = await syncClientDoc(sVerify);
    const heading = docFragment(vDoc).get(0) as Y.XmlElement;
    expect(heading.getAttribute("level")).toBe(1);
    sVerify.ws.close();
  });

  it("seeds suggestion_authors from a pre-upgrade snapshot so resolved legacy IDs cannot be reused", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Alpha beta.\n" });

    // 1. Commenter A creates a suggestion, then compact it into `snapshot`.
    const sA = await openSock(id, commenter.cookie);
    await sA.hello;
    const docA = await syncClientDoc(sA);
    const bA = Y.encodeStateVector(docA);
    docA.transact(() => {
      const para = docFragment(docA).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "Legacy ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "legacy-snap-sug",
          authorId: commenter.userId,
          authorName: "Commenter A",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    sA.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docA, bA)));

    const sSync = await openSock(id, owner.cookie);
    await sSync.hello;
    let ownerDoc!: Y.Doc;
    await vi.waitFor(async () => {
      ownerDoc = await syncClientDoc(sSync);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(ownerDoc))),
      ).toHaveLength(1);
    });
    sA.ws.close();

    // Compact into snapshot, then wipe suggestion_authors + seed marker + cache
    // to simulate a pre-upgrade room snapshot loaded after upgrade.
    await runInDurableObject(roomOf(id), (r) => {
      r.compact();
      const internal = r as unknown as {
        sql: SqlStorage;
        suggestionAuthorMap: Map<string, string> | null;
      };
      internal.sql.exec("DELETE FROM suggestion_authors");
      internal.sql.exec(
        "DELETE FROM meta WHERE k = 'suggestion_authors_seeded_v2'",
      );
      internal.suggestionAuthorMap = null;
      const count = internal.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM suggestion_authors")
        .one().n;
      expect(count).toBe(0);
    });

    // 2. Owner resolves the pre-upgrade suggestion (strips its mark completely).
    const bAccept = Y.encodeStateVector(ownerDoc);
    ownerDoc.transact(() => {
      const para = docFragment(ownerDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.format(0, 7, { [SUGGESTION_INSERT_MARK]: null });
    });
    sSync.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(ownerDoc, bAccept)));
    await vi.waitFor(async () => {
      expect(await roomOf(id).markdown()).toBe("Legacy Alpha beta.\n");
    });
    sSync.ws.close();

    // Verify ownership was seeded from the snapshot before the resolve cleared it.
    await runInDurableObject(roomOf(id), (r) => {
      const internal = r as unknown as { sql: SqlStorage };
      const row = internal.sql
        .exec<{ author_id: string }>(
          "SELECT author_id FROM suggestion_authors WHERE suggestion_id = ?",
          "legacy-snap-sug",
        )
        .toArray()[0];
      expect(row?.author_id).toBe(commenter.userId);
    });

    // 3. Commenter B tries to reuse "legacy-snap-sug" -> must be rejected!
    const sB = await openSock(id, commenterB.cookie);
    await sB.hello;
    const docB = await syncClientDoc(sB);
    const bB = Y.encodeStateVector(docB);
    docB.transact(() => {
      const para = docFragment(docB).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " Reused", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "legacy-snap-sug",
          authorId: commenterB.userId,
          authorName: "Commenter B",
          authorKind: "user",
          createdAt: "2026-12-09T04:05:00.000Z",
        },
      });
    });
    sB.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docB, bB)));
    const closed = await sB.closed;
    expect(closed.code).toBe(1007);
    expect(
      sB.textFrames.some((f) => f.includes('"code":"forbidden_edit"')),
    ).toBe(true);
  });

  it("reports X-OA-Status-Changed header accurately on thread resolution transitions", async () => {
    const id = await mkDoc({ content: "Hello.\n" });
    const create = await api(app, R.comments(id), owner.cookie, {
      method: "POST",
      body: {
        anchor: { kind: "note", suggestionId: "sug-hdr" },
        body: "Discuss",
      },
    });
    expect(create.status).toBe(201);
    const threadId = ((await create.json()) as { id: string }).id;

    // First resolve: transitions open -> resolved ("1").
    const r1 = await api(app, R.commentThread(id, threadId), owner.cookie, {
      method: "PATCH",
      body: { status: "resolved" },
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get(COMMENT_STATUS_CHANGED_HEADER)).toBe("1");

    // Second resolve (already resolved concurrently): no transition ("0").
    const r2 = await api(app, R.commentThread(id, threadId), editor.cookie, {
      method: "PATCH",
      body: { status: "resolved" },
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get(COMMENT_STATUS_CHANGED_HEADER)).toBe("0");
  });

  it("rejects Commenter B reusing Commenter A's suggestionId even AFTER A's suggestion is resolved", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Alpha beta.\n" });

    // Commenter A creates suggestion "reused-after-resolve".
    const sA = await openSock(id, commenter.cookie);
    await sA.hello;
    const docA = await syncClientDoc(sA);
    const bA = Y.encodeStateVector(docA);
    docA.transact(() => {
      const para = docFragment(docA).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "One ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "reused-after-resolve",
          authorId: commenter.userId,
          authorName: "Commenter A",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    sA.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docA, bA)));

    // Owner accepts Commenter A's suggestion (removing all marks for "reused-after-resolve").
    const sOwner = await openSock(id, owner.cookie);
    await sOwner.hello;
    let ownerDoc!: Y.Doc;
    await vi.waitFor(async () => {
      ownerDoc = await syncClientDoc(sOwner);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(ownerDoc))),
      ).toHaveLength(1);
    });
    sA.ws.close();
    const bAccept = Y.encodeStateVector(ownerDoc);
    ownerDoc.transact(() => {
      const para = docFragment(ownerDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.format(0, 4, { [SUGGESTION_INSERT_MARK]: null });
    });
    sOwner.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(ownerDoc, bAccept)));
    await vi.waitFor(async () => {
      expect(await roomOf(id).markdown()).toBe("One Alpha beta.\n");
    });
    sOwner.ws.close();

    // Now Commenter B tries to create a suggestion reusing "reused-after-resolve".
    const sB = await openSock(id, commenterB.cookie);
    await sB.hello;
    const docB = await syncClientDoc(sB);
    const bB = Y.encodeStateVector(docB);
    docB.transact(() => {
      const para = docFragment(docB).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " Two", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "reused-after-resolve",
          authorId: commenterB.userId,
          authorName: "Commenter B",
          authorKind: "user",
          createdAt: "2026-12-09T04:02:00.000Z",
        },
      });
    });
    sB.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docB, bB)));
    const closed = await sB.closed;
    expect(closed.code).toBe(1007);
    expect(
      sB.textFrames.some((f) => f.includes('"code":"forbidden_edit"')),
    ).toBe(true);
  });

  it("blocks an already-connected Commenter socket immediately when the flag flips off mid-session", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Hello world.\n" });

    const sCommenter = await openSock(id, commenter.cookie);
    expect((await sCommenter.hello).role).toBe("suggest");
    const cDoc = await syncClientDoc(sCommenter);

    // While flag is ON, first suggestion succeeds.
    const b1 = Y.encodeStateVector(cDoc);
    cDoc.transact(() => {
      const para = docFragment(cDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "First ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "before-flip",
          authorId: commenter.userId,
          authorName: "Commenter",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    sCommenter.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(cDoc, b1)));

    const sCheck = await openSock(id, owner.cookie);
    await sCheck.hello;
    await vi.waitFor(async () => {
      const d = await syncClientDoc(sCheck);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(d))),
      ).toHaveLength(1);
    });
    sCheck.ws.close();

    // Flip the Quonfig flag OFF mid-session while Commenter socket stays open!
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}=false`;

    const b2 = Y.encodeStateVector(cDoc);
    cDoc.transact(() => {
      const para = docFragment(cDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " Second", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "after-flip",
          authorId: commenter.userId,
          authorName: "Commenter",
          authorKind: "user",
          createdAt: "2026-12-09T04:01:00.000Z",
        },
      });
    });
    sCommenter.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(cDoc, b2)));

    const closed = await sCommenter.closed;
    expect(closed.code).toBe(4403);
    expect(closed.reason).toBe("flag_disabled");
    expect(
      sCommenter.textFrames.some((f) => f.includes('"code":"forbidden_edit"')),
    ).toBe(true);

    // Second suggestion must NEVER be persisted.
    const sVerify = await openSock(id, owner.cookie);
    await sVerify.hello;
    const vDoc = await syncClientDoc(sVerify);
    const sugs = extractSuggestions(yXmlFragmentToDoc(docFragment(vDoc)));
    expect(sugs.map((s) => s.suggestionId)).toEqual(["before-flip"]);
    sVerify.ws.close();
  });

  it("keeps docToYXmlFragment / yXmlFragmentToDoc compatible when seeding and saving with suggestions", () => {
    const doc = docSchema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "old",
              marks: [
                {
                  type: SUGGESTION_DELETE_MARK,
                  attrs: {
                    suggestionId: "s1",
                    authorId: "u1",
                    authorName: "A",
                    authorKind: "user",
                    createdAt: "2026-12-09T00:00:00Z",
                  },
                },
              ],
            },
            {
              type: "text",
              text: "new",
              marks: [
                {
                  type: SUGGESTION_INSERT_MARK,
                  attrs: {
                    suggestionId: "s1",
                    authorId: "u1",
                    authorName: "A",
                    authorKind: "user",
                    createdAt: "2026-12-09T00:00:00Z",
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    const ydoc = new Y.Doc();
    docToYXmlFragment(doc, docFragment(ydoc));
    const read = yXmlFragmentToDoc(docFragment(ydoc));
    expect(read.eq(doc)).toBe(true);
  });

  it("keeps pure editor relay zero-doc-load on an unseeded legacy room and lazily seeds on commenter validation", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Alpha beta.\n" });

    // 1. Commenter A creates a suggestion, then compact it into `snapshot`.
    const sA = await openSock(id, commenter.cookie);
    await sA.hello;
    const docA = await syncClientDoc(sA);
    const bA = Y.encodeStateVector(docA);
    docA.transact(() => {
      const para = docFragment(docA).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "Legacy ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "legacy-zero-load-sug",
          authorId: commenter.userId,
          authorName: "Commenter A",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    sA.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docA, bA)));

    const sOwner = await openSock(id, owner.cookie);
    await sOwner.hello;
    let ownerDoc!: Y.Doc;
    await vi.waitFor(async () => {
      ownerDoc = await syncClientDoc(sOwner);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(ownerDoc))),
      ).toHaveLength(1);
    });
    sA.ws.close();

    // Simulate a pre-upgrade legacy room: snapshot present, suggestion_authors
    // empty, suggestion_authors_seeded_v2 unset, cache cleared, docLoads = 0.
    await runInDurableObject(roomOf(id), (r) => {
      r.compact();
      const internal = r as unknown as {
        sql: SqlStorage;
        suggestionAuthorMap: Map<string, string> | null;
      };
      internal.sql.exec("DELETE FROM suggestion_authors");
      internal.sql.exec(
        "DELETE FROM meta WHERE k = 'suggestion_authors_seeded_v2'",
      );
      internal.suggestionAuthorMap = null;
      r.docLoads = 0;
    });

    // 2. Pure editor relay update (even resolving the legacy suggestion!) MUST
    // NOT load the Y.Doc.
    const sPeer = await openSock(id, editor.cookie);
    await sPeer.hello;
    const peerStartFrames = sPeer.binaryFrames.length;
    const bResolve = Y.encodeStateVector(ownerDoc);
    ownerDoc.transact(() => {
      const para = docFragment(ownerDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.format(0, 7, { [SUGGESTION_INSERT_MARK]: null });
    });
    sOwner.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(ownerDoc, bResolve)));
    await vi.waitFor(() => {
      expect(sPeer.binaryFrames.length).toBeGreaterThan(peerStartFrames);
    });

    // Assert ZERO doc loads occurred on the editor relay path (keep sockets
    // open so lastEditorLeft autosave does not load the doc), and legacy
    // seeding has not run yet.
    await runInDurableObject(roomOf(id), (r) => {
      const internal = r as unknown as { sql: SqlStorage };
      expect(r.docLoads).toBe(0);
      const seeded = internal.sql
        .exec("SELECT 1 FROM meta WHERE k = 'suggestion_authors_seeded_v2'")
        .toArray();
      expect(seeded).toHaveLength(0);
    });

    // 3. Commenter B tries to reuse "legacy-zero-load-sug" -> triggers lazy
    // seeding on the commenter validation path (1 docLoad) and blocks reuse!
    const sB = await openSock(id, commenterB.cookie);
    await sB.hello;
    const docB = await syncClientDoc(sB);
    const bB = Y.encodeStateVector(docB);
    docB.transact(() => {
      const para = docFragment(docB).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " Reused", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "legacy-zero-load-sug",
          authorId: commenterB.userId,
          authorName: "Commenter B",
          authorKind: "user",
          createdAt: "2026-12-09T04:05:00.000Z",
        },
      });
    });
    sB.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docB, bB)));
    const closed = await sB.closed;
    expect(closed.code).toBe(1007);
    expect(
      sB.textFrames.some((f) => f.includes('"code":"forbidden_edit"')),
    ).toBe(true);

    await runInDurableObject(roomOf(id), (r) => {
      const internal = r as unknown as { sql: SqlStorage };
      expect(r.docLoads).toBe(1);
      const row = internal.sql
        .exec<{ author_id: string }>(
          "SELECT author_id FROM suggestion_authors WHERE suggestion_id = ?",
          "legacy-zero-load-sug",
        )
        .toArray()[0];
      expect(row?.author_id).toBe(commenter.userId);
    });
    sOwner.ws.close();
    sPeer.ws.close();
  });

  it("does not poison suggestionAuthorMap cache when legacy seeding fails, and retries cleanly", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Cache safety.\n" });

    // Create a suggestion and compact it into snapshot.
    const sA = await openSock(id, commenter.cookie);
    await sA.hello;
    const docA = await syncClientDoc(sA);
    const bA = Y.encodeStateVector(docA);
    docA.transact(() => {
      const para = docFragment(docA).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "Owned ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "seed-retry-sug",
          authorId: commenter.userId,
          authorName: "Commenter A",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    sA.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docA, bA)));

    const sSync = await openSock(id, owner.cookie);
    await sSync.hello;
    await vi.waitFor(async () => {
      const d = await syncClientDoc(sSync);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(d))),
      ).toHaveLength(1);
    });
    sA.ws.close();
    sSync.ws.close();

    // Reset to unseeded legacy state, inject a transient failure during legacy
    // seeding, and verify the cache remains null and retries cleanly.
    await runInDurableObject(roomOf(id), (r) => {
      r.compact();
      const internal = r as unknown as {
        sql: SqlStorage;
        suggestionAuthorMap: Map<string, string> | null;
        suggestionAuthors: (opts?: {
          seedLegacy?: boolean;
        }) => Map<string, string>;
        seedLegacySuggestionAuthors: (authors: Map<string, string>) => void;
      };
      internal.sql.exec("DELETE FROM suggestion_authors");
      internal.sql.exec(
        "DELETE FROM meta WHERE k = 'suggestion_authors_seeded_v2'",
      );
      internal.suggestionAuthorMap = null;

      const origSeed = internal.seedLegacySuggestionAuthors.bind(r);
      internal.seedLegacySuggestionAuthors = () => {
        throw new Error("transient_seed_failure");
      };
      expect(() => internal.suggestionAuthors({ seedLegacy: true })).toThrow(
        "transient_seed_failure",
      );
      // Cache must remain null (never poisoned with an unseeded partial map).
      expect(internal.suggestionAuthorMap).toBeNull();
      expect(
        internal.sql
          .exec("SELECT 1 FROM meta WHERE k = 'suggestion_authors_seeded_v2'")
          .toArray(),
      ).toHaveLength(0);

      // Restore seeding and retry: must populate both cache and DB completely.
      internal.seedLegacySuggestionAuthors = origSeed;
      const map = internal.suggestionAuthors({ seedLegacy: true });
      expect(map.get("seed-retry-sug")).toBe(commenter.userId);
      expect(internal.suggestionAuthorMap).toBe(map);
    });
  });

  it("validates large multi-struct histories via binary search and rejects inherited parentSub", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "# Heading\n\nBody.\n" });

    // Build a client history with many separate structs on the commenter client.
    const sCommenter = await openSock(id, commenter.cookie);
    await sCommenter.hello;
    const cDoc = await syncClientDoc(sCommenter);
    const bValid = Y.encodeStateVector(cDoc);
    cDoc.transact(() => {
      const para = docFragment(cDoc).get(1) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      for (let i = 0; i < 40; i++) {
        ytext.insert(ytext.length, ` w${i}`, {
          [SUGGESTION_INSERT_MARK]: {
            suggestionId: `batch-sug-${i}`,
            authorId: commenter.userId,
            authorName: "Commenter",
            authorKind: "user",
            createdAt: "2026-12-09T04:00:00.000Z",
          },
        });
      }
    });
    sCommenter.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(cDoc, bValid)));

    const sCheck = await openSock(id, owner.cookie);
    await sCheck.hello;
    await vi.waitFor(async () => {
      const d = await syncClientDoc(sCheck);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(d))),
      ).toHaveLength(40);
    });
    sCheck.ws.close();

    // Now send an inherited-parentSub attack at the end of that large struct history.
    const bAttack = Y.encodeStateVector(cDoc);
    cDoc.transact(() => {
      const heading = docFragment(cDoc).get(0) as Y.XmlElement;
      heading.setAttribute("level", 2 as unknown as string);
    });
    sCommenter.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(cDoc, bAttack)));
    const closed = await sCommenter.closed;
    expect(closed.code).toBe(1007);
    expect(
      sCommenter.textFrames.some((f) => f.includes('"code":"forbidden_edit"')),
    ).toBe(true);
  });

  it("does not reserve suggestion_authors when an oversized restore is rejected with doc_too_large", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Small doc.\n" });

    // Store a synthetic version 2 whose doc.json has a suggestion mark AND
    // exceeds DOC_MAX_BYTES so restore() rejects it with "doc_too_large".
    const hugeBody = "x".repeat(DOC_MAX_BYTES + 64 * 1024);
    const oversizedDocJson = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Oversized suggestion",
              marks: [
                {
                  type: SUGGESTION_INSERT_MARK,
                  attrs: {
                    suggestionId: "oversized-restore-sug",
                    authorId: commenter.userId,
                    authorName: "Commenter A",
                    authorKind: "user",
                    createdAt: "2026-12-09T04:00:00.000Z",
                  },
                },
              ],
            },
            {
              type: "text",
              text: hugeBody,
            },
          ],
        },
      ],
    };
    const key = `files/${id}/oversized-v2.json`;
    const body = JSON.stringify(oversizedDocJson);
    await env.FILES.put(key, body, {
      httpMetadata: { contentType: "application/json" },
    });
    const manifest = JSON.stringify([
      {
        path: "doc.json",
        key,
        size: body.length,
        contentType: "application/json",
      },
    ]);
    await env.DB.prepare(
      `INSERT INTO versions (artifact_id, version, entry, manifest, created_by, created_at, format)
       VALUES (?, 99, 'doc.md', ?, ?, ?, 'markdown')`,
    )
      .bind(id, manifest, owner.userId, new Date().toISOString())
      .run();

    const restoreErr = await runInDurableObject(roomOf(id), async (r) => {
      try {
        await r.restore({
          version: 99,
          by: { kind: "person", key: owner.userId, userId: owner.userId },
        });
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    });
    expect(restoreErr).toBe("doc_too_large");

    // Rejected restore must NOT reserve "oversized-restore-sug" in DB or cache.
    await runInDurableObject(roomOf(id), (r) => {
      const internal = r as unknown as {
        sql: SqlStorage;
        suggestionAuthorMap: Map<string, string> | null;
      };
      const rows = internal.sql
        .exec<{ author_id: string }>(
          "SELECT author_id FROM suggestion_authors WHERE suggestion_id = ?",
          "oversized-restore-sug",
        )
        .toArray();
      expect(rows).toHaveLength(0);
      expect(
        internal.suggestionAuthorMap?.has("oversized-restore-sug"),
      ).toBeFalsy();
    });

    // Commenter B can still legitimately claim "oversized-restore-sug".
    const sB = await openSock(id, commenterB.cookie);
    await sB.hello;
    const docB = await syncClientDoc(sB);
    const bB = Y.encodeStateVector(docB);
    docB.transact(() => {
      const para = docFragment(docB).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "Allowed ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "oversized-restore-sug",
          authorId: commenterB.userId,
          authorName: "Commenter B",
          authorKind: "user",
          createdAt: "2026-12-09T04:10:00.000Z",
        },
      });
    });
    sB.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docB, bB)));

    const sCheck = await openSock(id, owner.cookie);
    await sCheck.hello;
    await vi.waitFor(async () => {
      const d = await syncClientDoc(sCheck);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(d))).map(
          (s) => s.suggestionId,
        ),
      ).toEqual(["oversized-restore-sug"]);
    });
    sB.ws.close();
    sCheck.ws.close();
    await Promise.all([sB.closed, sCheck.closed]);
  });

  it("seeds unseeded legacy suggestion ownership before an editor relay claims suggestion IDs, while keeping normal editor relays zero-doc-load", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Alpha beta.\n" });

    // 1. Author A creates "legacy-id", then compact into snapshot.
    const sA = await openSock(id, commenter.cookie);
    await sA.hello;
    const docA = await syncClientDoc(sA);
    const bA = Y.encodeStateVector(docA);
    docA.transact(() => {
      const para = docFragment(docA).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "Legacy ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "legacy-id",
          authorId: commenter.userId,
          authorName: "Author A",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    sA.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docA, bA)));

    const sOwner = await openSock(id, owner.cookie);
    await sOwner.hello;
    let ownerDoc!: Y.Doc;
    await vi.waitFor(async () => {
      ownerDoc = await syncClientDoc(sOwner);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(ownerDoc))),
      ).toHaveLength(1);
    });
    sA.ws.close();

    // Reset to unseeded legacy state with docLoads = 0.
    await runInDurableObject(roomOf(id), (r) => {
      r.compact();
      const internal = r as unknown as {
        sql: SqlStorage;
        suggestionAuthorMap: Map<string, string> | null;
      };
      internal.sql.exec("DELETE FROM suggestion_authors");
      internal.sql.exec(
        "DELETE FROM meta WHERE k = 'suggestion_authors_seeded_v2'",
      );
      internal.suggestionAuthorMap = null;
      r.docLoads = 0;
    });

    // Keep a peer editor open to observe relayed frames without triggering autosave.
    const sPeer = await openSock(id, editor.cookie);
    await sPeer.hello;

    // 2. Editor relay with normal text (no suggestion format structs) stays zero-doc-load.
    const peerFramesBeforeNormal = sPeer.binaryFrames.length;
    const bNormal = Y.encodeStateVector(ownerDoc);
    ownerDoc.transact(() => {
      const para = docFragment(ownerDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " normal");
    });
    sOwner.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(ownerDoc, bNormal)));
    await vi.waitFor(() => {
      expect(sPeer.binaryFrames.length).toBeGreaterThan(peerFramesBeforeNormal);
    });

    await runInDurableObject(roomOf(id), (r) => {
      const internal = r as unknown as { sql: SqlStorage };
      expect(r.docLoads).toBe(0);
      expect(
        internal.sql
          .exec("SELECT 1 FROM meta WHERE k = 'suggestion_authors_seeded_v2'")
          .toArray(),
      ).toHaveLength(0);
    });

    // 3. Editor relay containing "legacy-id" by Author B triggers legacy seeding
    // FIRST so Author A retains ownership of "legacy-id".
    const peerFramesBeforeClaim = sPeer.binaryFrames.length;
    const bClaim = Y.encodeStateVector(ownerDoc);
    ownerDoc.transact(() => {
      const para = docFragment(ownerDoc).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " hijacked", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "legacy-id",
          authorId: commenterB.userId,
          authorName: "Author B",
          authorKind: "user",
          createdAt: "2026-12-09T04:05:00.000Z",
        },
      });
    });
    sOwner.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(ownerDoc, bClaim)));
    await vi.waitFor(() => {
      expect(sPeer.binaryFrames.length).toBeGreaterThan(peerFramesBeforeClaim);
    });

    await runInDurableObject(roomOf(id), (r) => {
      const internal = r as unknown as { sql: SqlStorage };
      expect(r.docLoads).toBe(1);
      expect(
        internal.sql
          .exec("SELECT 1 FROM meta WHERE k = 'suggestion_authors_seeded_v2'")
          .toArray(),
      ).toHaveLength(1);
      const row = internal.sql
        .exec<{ author_id: string }>(
          "SELECT author_id FROM suggestion_authors WHERE suggestion_id = ?",
          "legacy-id",
        )
        .toArray()[0];
      expect(row?.author_id).toBe(commenter.userId);
    });

    sOwner.ws.close();
    sPeer.ws.close();
  });

  it("rejects known suggestion ownership conflict in a seeded room with zero doc loads", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const id = await mkDoc({ content: "Seeded conflict.\n" });

    // 1. Commenter A creates "seeded-owned-id" in an already-seeded room.
    const sA = await openSock(id, commenter.cookie);
    await sA.hello;
    const docA = await syncClientDoc(sA);
    const bA = Y.encodeStateVector(docA);
    docA.transact(() => {
      const para = docFragment(docA).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "Owned ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "seeded-owned-id",
          authorId: commenter.userId,
          authorName: "Commenter A",
          authorKind: "user",
          createdAt: "2026-12-09T04:00:00.000Z",
        },
      });
    });
    sA.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docA, bA)));

    const sOwner = await openSock(id, owner.cookie);
    await sOwner.hello;
    await vi.waitFor(async () => {
      const d = await syncClientDoc(sOwner);
      expect(
        extractSuggestions(yXmlFragmentToDoc(docFragment(d))),
      ).toHaveLength(1);
    });
    sA.ws.close();

    // 2. Commenter B connects and syncs, then clear the in-memory cache and
    // zero docLoads to prove a seeded room rejects conflicts via table lookup
    // without replaying the Y.Doc.
    const sB = await openSock(id, commenterB.cookie);
    expect((await sB.hello).role).toBe("suggest");
    const docB = await syncClientDoc(sB);

    await runInDurableObject(roomOf(id), (r) => {
      const internal = r as unknown as {
        sql: SqlStorage;
        suggestionAuthorMap: Map<string, string> | null;
      };
      expect(
        internal.sql
          .exec("SELECT 1 FROM meta WHERE k = 'suggestion_authors_seeded_v2'")
          .toArray(),
      ).toHaveLength(1);
      internal.suggestionAuthorMap = null;
      r.docLoads = 0;
    });

    const bB = Y.encodeStateVector(docB);
    docB.transact(() => {
      const para = docFragment(docB).get(0) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(ytext.length, " Conflict", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: "seeded-owned-id",
          authorId: commenterB.userId,
          authorName: "Commenter B",
          authorKind: "user",
          createdAt: "2026-12-09T04:02:00.000Z",
        },
      });
    });
    sB.ws.send(syncUpdateFrame(Y.encodeStateAsUpdate(docB, bB)));

    const closed = await sB.closed;
    expect(closed.code).toBe(1007);
    expect(
      sB.textFrames.some((f) => f.includes('"code":"forbidden_edit"')),
    ).toBe(true);

    // Must have rejected before calling loadDoc()!
    await runInDurableObject(roomOf(id), (r) => {
      expect(r.docLoads).toBe(0);
    });

    sOwner.ws.close();
  });
});
