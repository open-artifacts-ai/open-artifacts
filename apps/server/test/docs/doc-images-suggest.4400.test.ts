// #4400 Slice 3: images in Suggesting mode and edit_doc. Image blocks in
// edit_doc need `docs.images` and an imageId uploaded to THIS doc; with
// `suggest: true` they are tracked inserts. A commenter's room socket may add
// only tracked image suggestions, never direct image edits.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { acceptSuggestionOnYDoc } from "@oa/doc-ops";
import {
  docFragment,
  extractSuggestions,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import {
  DOCS_IMAGES_FLAG,
  DOCS_SUGGESTING_FLAG,
  type EditDocResult,
  type Member,
  newId,
  R,
} from "@oa/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import {
  DOC_ROLE_HEADER,
  type DocRoom,
  FORBIDDEN_EDIT_FRAME,
} from "../../src/docs/room.js";
import { resetFlagsMemoryCache } from "../../src/flags/index.js";
import { ACTOR_HEADER, AUTHZ_AT_HEADER } from "../../src/runtime/do.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { putShare } from "../../src/services/shares.js";
import { getUser } from "../../src/services/users.js";
import { api, fetchAndWait, login } from "../helpers.js";
import { greyPng } from "../pixel-png.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

type UserCtx = {
  cookie: string;
  userId: string;
  member: Member;
  email: string;
  pat: string;
};
let owner: UserCtx;
let commenter: UserCtx;
let viewer: UserCtx;

const savedPlan = (env as { PLAN?: string }).PLAN;
const savedFlags = (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES;
const savedDocSwitch = DOC_SWITCH.creation;
DOC_SWITCH.creation = true;
const setFlags = (...flags: string[]) => {
  (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES = [
    "docs.enabled",
    `${DOCS_SUGGESTING_FLAG}=false`,
    `${DOCS_IMAGES_FLAG}=false`,
    ...flags,
  ].join(",");
  resetFlagsMemoryCache();
};
const BOTH = [DOCS_SUGGESTING_FLAG, DOCS_IMAGES_FLAG];

async function mk(prefix: string): Promise<UserCtx> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, "member");
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  const p = await createPat(env, l.userId, `${prefix} bot`);
  return { ...l, member: m, email, pat: p.token };
}

beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  owner = await mk("s3-owner");
  commenter = await mk("s3-commenter");
  viewer = await mk("s3-viewer");
});
afterAll(() => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES = savedFlags;
  resetFlagsMemoryCache();
  DOC_SWITCH.creation = savedDocSwitch;
});

async function mkDoc(): Promise<{
  id: string;
  stub: DurableObjectStub<DocRoom>;
}> {
  const r = await api(app, R.artifacts, owner.cookie, {
    method: "POST",
    body: {
      title: "Images plan",
      format: "doc",
      content: "# Plan\n\nShip it on Friday.\n",
    },
  });
  expect(r.status, await r.clone().text()).toBe(201);
  const { id } = (await r.json()) as { id: string };
  await putShare(env, owner.member, id, {
    email: commenter.email,
    role: "commenter",
  });
  await putShare(env, owner.member, id, {
    email: viewer.email,
    role: "viewer",
  });
  const ns = env.DOC_ROOM;
  if (!ns) throw new Error("DOC_ROOM unbound");
  const stub = ns.get(ns.idFromName(id));
  await runInDurableObject(stub, (room: DocRoom) => {
    (room as unknown as { budgetCap: number }).budgetCap = 1_000_000;
  });
  return { id, stub };
}

const upload = (who: UserCtx, id: string) =>
  fetchAndWait(
    app,
    new Request(`http://app.localhost/api/v1/artifacts/${id}/doc/images`, {
      method: "POST",
      headers: {
        cookie: who.cookie,
        "x-oa-request": "1",
        "content-type": "application/octet-stream",
      },
      body: greyPng(4, 4) as BodyInit,
    }),
    env as never,
  );
const uploaded = async (who: UserCtx, id: string): Promise<string> => {
  const r = await upload(who, id);
  expect(r.status, await r.clone().text()).toBe(201);
  return ((await r.json()) as { imageId: string }).imageId;
};

const postOps = (id: string, body: unknown, auth: string = owner.pat) =>
  api(app, R.docOps(id), auth, { method: "POST", body });
const imageMd = (imageId: string) =>
  `![Chart](oa-doc-image://${imageId})\n*Q3 revenue*`;

async function loadRoomPM(stub: DurableObjectStub<DocRoom>) {
  const state = await runInDurableObject(stub, async (room: DocRoom) => {
    const internal = room as unknown as {
      ensureSeeded(): Promise<void>;
      loadDoc(): Y.Doc;
    };
    await internal.ensureSeeded();
    const ydoc = internal.loadDoc();
    try {
      return Array.from(Y.encodeStateAsUpdate(ydoc));
    } finally {
      ydoc.destroy();
    }
  });
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, new Uint8Array(state));
  const pm = yXmlFragmentToDoc(docFragment(ydoc));
  ydoc.destroy();
  return pm;
}

interface WsClient {
  ws: WebSocket;
  doc: Y.Doc;
  textFrames: string[];
  until: (pred: () => boolean) => Promise<void>;
  ping: () => Promise<void>;
}

async function connectRoom(
  stub: DurableObjectStub<DocRoom>,
  o: { actor: string; role: "edit" | "suggest" | "read" },
): Promise<WsClient> {
  const res = await stub.fetch("https://room/ws", {
    headers: {
      Upgrade: "websocket",
      [ACTOR_HEADER]: o.actor,
      [DOC_ROLE_HEADER]: o.role,
      [AUTHZ_AT_HEADER]: String(Date.now()),
    },
  });
  const ws = res.webSocket as WebSocket;
  ws.accept();
  const doc = new Y.Doc();
  const textFrames: string[] = [];
  const checks = new Set<() => void>();
  let pongs = 0;
  let step1 = 0;
  ws.addEventListener("message", (e) => {
    if (typeof e.data === "string") {
      textFrames.push(e.data);
    } else {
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
  const client: WsClient = { ws, doc, textFrames, until, ping };
  await client.until(() => step1 > 0);
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0);
  syncProtocol.writeSyncStep1(enc, doc);
  ws.send(encoding.toUint8Array(enc));
  await client.until(() => pongs >= 1);
  return client;
}

/** A docImage element as the editor writes it, optionally a tracked insert. */
function imageElement(
  imageId: string,
  artifactId: string,
  tracked: { suggestionId: string; authorId: string } | null,
): Y.XmlElement {
  const el = new Y.XmlElement("docImage");
  el.setAttribute("imageId", imageId);
  el.setAttribute(
    "src",
    `/api/v1/artifacts/${artifactId}/doc/images/${imageId}`,
  );
  el.setAttribute("width", "fit");
  if (tracked) {
    el.setAttribute("suggestionType", "insert");
    el.setAttribute("suggestionId", tracked.suggestionId);
    el.setAttribute("authorId", tracked.authorId);
    el.setAttribute("authorName", "Sam");
    el.setAttribute("authorKind", "user");
    el.setAttribute("createdAt", "2026-12-09T12:00:00.000Z");
  }
  return el;
}

describe("edit_doc image blocks", () => {
  it("flag off: image ops are refused, nothing applied", async () => {
    setFlags(DOCS_SUGGESTING_FLAG, `${DOCS_IMAGES_FLAG}=false`);
    const { id, stub } = await mkDoc();
    for (const suggest of [false, true]) {
      const r = await postOps(id, {
        ...(suggest ? { suggest: true } : {}),
        ops: [{ op: "insert", at: "end", markdown: imageMd("abc123") }],
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({
        error: { details: { reason: "images_disabled" } },
      });
    }
    expect((await loadRoomPM(stub)).childCount).toBe(2);
  });

  it("flag on: an owner inserts an image directly; a foreign or missing imageId is refused", async () => {
    setFlags(...BOTH);
    const a = await mkDoc();
    const b = await mkDoc();
    const own = await uploaded(owner, a.id);
    const foreign = await uploaded(owner, b.id);

    const ok = await postOps(a.id, {
      ops: [{ op: "insert", at: "end", markdown: imageMd(own) }],
    });
    expect(ok.status, await ok.clone().text()).toBe(200);
    const pm = await loadRoomPM(a.stub);
    expect(pm.lastChild?.type.name).toBe("docImage");
    expect(pm.lastChild?.attrs).toMatchObject({
      imageId: own,
      alt: "Chart",
      caption: "Q3 revenue",
      suggestionType: null,
    });

    for (const bad of [foreign, "neverUploaded1"]) {
      const r = await postOps(a.id, {
        ops: [{ op: "insert", at: "end", markdown: imageMd(bad) }],
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({
        error: { details: { reason: "image_not_found" } },
      });
    }
    expect((await loadRoomPM(a.stub)).childCount).toBe(3);
  });

  it("suggest: true makes a tracked image insert with a paired card; Accept commits it", async () => {
    setFlags(...BOTH);
    const { id, stub } = await mkDoc();
    const imageId = await uploaded(owner, id);
    const r = await postOps(id, {
      suggest: true,
      ops: [{ op: "insert", at: "end", markdown: imageMd(imageId) }],
    });
    expect(r.status, await r.clone().text()).toBe(200);
    const body = (await r.json()) as EditDocResult;
    expect(body.suggestionIds).toHaveLength(1);
    expect(body.threadIds).toHaveLength(1);
    const pm = await loadRoomPM(stub);
    const items = extractSuggestions(pm);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "insert",
      image: { op: "insert", label: "Chart", imageId },
    });
    const c = await api(app, R.comments(id), owner.cookie);
    expect(await c.text()).toContain('Suggested inserting image \\"Chart\\"');

    // Accept on a live room doc clears the suggestion and keeps the image.
    const ydoc = new Y.Doc();
    const state = await runInDurableObject(stub, async (room: DocRoom) => {
      const internal = room as unknown as { loadDoc(): Y.Doc };
      const d = internal.loadDoc();
      try {
        return Array.from(Y.encodeStateAsUpdate(d));
      } finally {
        d.destroy();
      }
    });
    Y.applyUpdate(ydoc, new Uint8Array(state));
    expect(
      acceptSuggestionOnYDoc(ydoc, body.suggestionIds?.[0] as string),
    ).toBe(true);
    const after = yXmlFragmentToDoc(docFragment(ydoc));
    expect(extractSuggestions(after)).toHaveLength(0);
    expect(after.lastChild?.attrs.imageId).toBe(imageId);
  });

  it("an explicit commenter may suggest an image but not insert one directly", async () => {
    setFlags(...BOTH);
    const { id } = await mkDoc();
    const imageId = await uploaded(commenter, id);
    const sug = await postOps(
      id,
      {
        suggest: true,
        ops: [{ op: "insert", at: "end", markdown: imageMd(imageId) }],
      },
      commenter.pat,
    );
    expect(sug.status, await sug.clone().text()).toBe(200);
    const direct = await postOps(
      id,
      { ops: [{ op: "insert", at: "end", markdown: imageMd(imageId) }] },
      commenter.pat,
    );
    expect(direct.status).toBe(403);
  });
});

describe("image upload roles", () => {
  it("owner and commenter upload; viewer does not", async () => {
    setFlags(...BOTH);
    const { id } = await mkDoc();
    expect((await upload(owner, id)).status).toBe(201);
    expect((await upload(commenter, id)).status).toBe(201);
    expect([403, 404]).toContain((await upload(viewer, id)).status);
  });

  it("a commenter cannot upload when Suggesting is off", async () => {
    setFlags(DOCS_IMAGES_FLAG, `${DOCS_SUGGESTING_FLAG}=false`);
    const { id } = await mkDoc();
    expect((await upload(owner, id)).status).toBe(201);
    expect([403, 404]).toContain((await upload(commenter, id)).status);
  });

  it("docs.images off: upload is a 404 for everyone", async () => {
    setFlags(DOCS_SUGGESTING_FLAG, `${DOCS_IMAGES_FLAG}=false`);
    const { id } = await mkDoc();
    expect((await upload(owner, id)).status).toBe(404);
    expect((await upload(commenter, id)).status).toBe(404);
  });
});

describe("room: a commenter's image changes", () => {
  it("accepts a tracked image insert and refuses a direct one", async () => {
    setFlags(...BOTH);
    const { id, stub } = await mkDoc();
    const imageId = await uploaded(commenter, id);
    const author = commenter.userId;

    const tracked = await connectRoom(stub, {
      actor: `u:${author}`,
      role: "suggest",
    });
    tracked.doc.transact(() => {
      const frag = docFragment(tracked.doc);
      frag.insert(frag.length, [
        imageElement(imageId, id, {
          suggestionId: "sugimg1",
          authorId: author,
        }),
      ]);
    });
    await tracked.ping();
    expect(tracked.textFrames).not.toContain(FORBIDDEN_EDIT_FRAME);
    const items = extractSuggestions(await loadRoomPM(stub));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      authorId: author,
      image: { op: "insert" },
    });
    tracked.ws.close();

    const direct = await connectRoom(stub, {
      actor: `u:${author}`,
      role: "suggest",
    });
    direct.doc.transact(() => {
      const frag = docFragment(direct.doc);
      frag.insert(frag.length, [imageElement(imageId, id, null)]);
    });
    await direct.until(() => direct.textFrames.includes(FORBIDDEN_EDIT_FRAME));
    direct.ws.close();
    expect((await loadRoomPM(stub)).childCount).toBe(3);
  });

  it("refuses a tracked insert naming an image that is not this doc's", async () => {
    setFlags(...BOTH);
    const a = await mkDoc();
    const b = await mkDoc();
    const foreign = await uploaded(owner, b.id);
    const ws = await connectRoom(a.stub, {
      actor: `u:${commenter.userId}`,
      role: "suggest",
    });
    ws.doc.transact(() => {
      const frag = docFragment(ws.doc);
      frag.insert(frag.length, [
        imageElement(foreign, a.id, {
          suggestionId: "sugimg2",
          authorId: commenter.userId,
        }),
      ]);
    });
    await ws.until(() => ws.textFrames.includes(FORBIDDEN_EDIT_FRAME));
    ws.ws.close();
    expect(extractSuggestions(await loadRoomPM(a.stub))).toHaveLength(0);
  });

  it("refuses a tracked image insert when docs.images is off", async () => {
    setFlags(...BOTH);
    const { id, stub } = await mkDoc();
    const imageId = await uploaded(commenter, id);
    setFlags(DOCS_SUGGESTING_FLAG, `${DOCS_IMAGES_FLAG}=false`);
    const ws = await connectRoom(stub, {
      actor: `u:${commenter.userId}`,
      role: "suggest",
    });
    ws.doc.transact(() => {
      const frag = docFragment(ws.doc);
      frag.insert(frag.length, [
        imageElement(imageId, id, {
          suggestionId: "sugimg3",
          authorId: commenter.userId,
        }),
      ]);
    });
    await ws.until(() => ws.textFrames.includes(FORBIDDEN_EDIT_FRAME));
    ws.ws.close();
  });

  it("a commenter can track a delete of an existing image but not remove it", async () => {
    setFlags(...BOTH);
    const { id, stub } = await mkDoc();
    const imageId = await uploaded(owner, id);
    const r = await postOps(id, {
      ops: [{ op: "insert", at: "end", markdown: imageMd(imageId) }],
    });
    expect(r.status).toBe(200);

    const del = await connectRoom(stub, {
      actor: `u:${commenter.userId}`,
      role: "suggest",
    });
    const frag = docFragment(del.doc);
    const img = frag.get(frag.length - 1) as Y.XmlElement;
    expect(img.nodeName).toBe("docImage");
    del.doc.transact(() => {
      img.setAttribute("suggestionType", "delete");
      img.setAttribute("suggestionId", "sugimg4");
      img.setAttribute("authorId", commenter.userId);
      img.setAttribute("authorName", "Sam");
      img.setAttribute("authorKind", "user");
      img.setAttribute("createdAt", "2026-12-09T12:00:00.000Z");
    });
    await del.ping();
    expect(del.textFrames).not.toContain(FORBIDDEN_EDIT_FRAME);
    expect(extractSuggestions(await loadRoomPM(stub))[0]).toMatchObject({
      kind: "delete",
      image: { op: "delete" },
    });
    del.ws.close();

    const rm = await connectRoom(stub, {
      actor: `u:${commenter.userId}`,
      role: "suggest",
    });
    rm.doc.transact(() => {
      const f = docFragment(rm.doc);
      f.delete(f.length - 1, 1);
    });
    await rm.until(() => rm.textFrames.includes(FORBIDDEN_EDIT_FRAME));
    rm.ws.close();
  });

  it("a commenter cannot set editor-local attrs on an existing image", async () => {
    setFlags(...BOTH);
    const { id, stub } = await mkDoc();
    const imageId = await uploaded(owner, id);
    const r = await postOps(id, {
      ops: [{ op: "insert", at: "end", markdown: imageMd(imageId) }],
    });
    expect(r.status).toBe(200);

    const c = await connectRoom(stub, {
      actor: `u:${commenter.userId}`,
      role: "suggest",
    });
    const frag = docFragment(c.doc);
    const img = frag.get(frag.length - 1) as Y.XmlElement;
    expect(img.nodeName).toBe("docImage");
    c.doc.transact(() => {
      img.setAttribute("error", "boom");
    });
    await c.until(() => c.textFrames.includes(FORBIDDEN_EDIT_FRAME));
    c.ws.close();
    // Fail closed: the room refuses the update (the schema cannot read an
    // image with editor-local attrs), so the doc stays loadable.
    expect((await loadRoomPM(stub)).childCount).toBe(3);
  });
});
