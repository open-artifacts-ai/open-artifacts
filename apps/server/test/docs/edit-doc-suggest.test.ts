// #4142 Slice 4: Agent `edit_doc({ suggest: true })` Server & MCP support
// behind Quonfig feature flag `docs.suggesting_and_ask_bar`.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { acceptSuggestionOnYDoc, rejectSuggestionOnYDoc } from "@oa/doc-ops";
import {
  docFragment,
  docToMarkdown,
  extractSuggestions,
  SUGGESTION_INSERT_MARK,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import {
  type CommentList,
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
import { ACTOR_HEADER, AUTHZ_AT_HEADER } from "../../src/runtime/do.js";
import { editDoc } from "../../src/services/doc-edit.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { putShare } from "../../src/services/shares.js";
import { getUser } from "../../src/services/users.js";
import { api, errOf, fetchAndWait, login } from "../helpers.js";
import { connect as mcpConnect, textOf, tool } from "../mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

type UserCtx = {
  cookie: string;
  userId: string;
  member: Member;
  email: string;
  pat: string;
  patId: string;
};

let owner: UserCtx;
let editor: UserCtx;
let commenter: UserCtx;
let commenterB: UserCtx;
let viewer: UserCtx;
let stranger: UserCtx;
let guestCommenter: {
  cookie: string;
  userId: string;
  member: Member;
  email: string;
};

const savedPlan = (env as { PLAN?: string }).PLAN;
const savedFlagOverrides = (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES;
const savedDocSwitch = DOC_SWITCH.creation;
DOC_SWITCH.creation = true;

async function mkMember(prefix: string, patLabel: string): Promise<UserCtx> {
  const email = `${prefix}-${tag}@x.com`;
  const l = await login(email, "member");
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  const p = await createPat(env, l.userId, patLabel);
  return { ...l, member: m, email, pat: p.token, patId: p.id };
}

beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  owner = await mkMember("s4-owner", "Edit Bot");
  editor = await mkMember("s4-editor", "Editor Bot");
  commenter = await mkMember("s4-commenter", "Review Bot");
  commenterB = await mkMember("s4-commenter-b", "Spoof Bot");
  viewer = await mkMember("s4-viewer", "View Bot");
  stranger = await mkMember("s4-stranger", "Stranger Bot");
  const gEmail = `s4-guest-${tag}@x.com`;
  const gl = await login(gEmail, "guest");
  const gm = await getUser(env, gl.userId);
  if (!gm) throw new Error("no guest");
  guestCommenter = { ...gl, member: gm, email: gEmail };
});

afterAll(() => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES = savedFlagOverrides;
  DOC_SWITCH.creation = savedDocSwitch;
});

async function mkDoc(
  opts: {
    content?: string;
    comments?: boolean;
    visibility?: "private" | "team" | "public";
  } = {},
): Promise<{ id: string; stub: DurableObjectStub<DocRoom> }> {
  const r = await api(app, R.artifacts, owner.cookie, {
    method: "POST",
    body: {
      title: "Launch Plan",
      format: "doc",
      content: opts.content ?? "# Plan\n\nShip it on Friday.\n",
      ...(opts.visibility ? { visibility: opts.visibility } : {}),
      ...(opts.comments === false ? { comments: false } : {}),
    },
  });
  expect(r.status).toBe(201);
  const { id } = (await r.json()) as { id: string };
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
  const ns = env.DOC_ROOM;
  if (!ns) throw new Error("DOC_ROOM unbound");
  const stub = ns.get(ns.idFromName(id));
  await runInDurableObject(stub, (room: DocRoom) => {
    (room as unknown as { budgetCap: number }).budgetCap = 1_000_000;
  });
  return { id, stub };
}

const postOps = (id: string, body: unknown, auth: string | null = owner.pat) =>
  api(app, R.docOps(id), auth, {
    method: "POST",
    body,
  });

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

const REPLACE_OP = [{ op: "replace", quote: "Friday", with: "Monday" }];

describe("flag OFF (docs.suggesting_and_ask_bar = false): fail closed", () => {
  it("rejects edit_doc({ suggest: true }) over REST, MCP, and DocRoom.applyOps while keeping direct edits unchanged", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}=false`;
    const { id, stub } = await mkDoc();

    // REST suggest: true fails closed with 403 feature_disabled for Owner, Editor, Commenter.
    for (const auth of [owner.pat, editor.pat, commenter.pat]) {
      const r = await postOps(id, { ops: REPLACE_OP, suggest: true }, auth);
      expect(r.status).toBe(403);
      const err = await errOf(r);
      expect(err.code).toBe("forbidden");
      expect(err.details).toMatchObject({
        path: "suggest",
        reason: "feature_disabled",
      });
    }

    // Direct DocRoom.applyOps({ suggest: true }) also fails closed.
    const directRoom = await stub.applyOps({
      ops: REPLACE_OP,
      by: {
        kind: "agent",
        key: `agent:t:${owner.patId}`,
        userId: owner.userId,
        agentName: "Edit Bot",
      },
      suggest: true,
    });
    expect(directRoom).toMatchObject({
      ok: false,
      error: { code: "feature_disabled" },
    });

    // MCP edit_doc({ suggest: true }) fails closed with clean error.
    const mc = await mcpConnect(owner.pat);
    try {
      const mr = await tool(mc, "edit_doc", {
        id,
        ops: REPLACE_OP,
        suggest: true,
      });
      expect(mr.isError).toBe(true);
      expect(textOf(mr)).toMatch(/forbidden:.*disabled/i);
    } finally {
      await mc.close();
    }

    // Doc unchanged and no comment threads created.
    expect(await stub.markdown()).toBe("# Plan\n\nShip it on Friday.\n");
    const commentsRes = await api(app, R.comments(id), owner.cookie);
    const comments = (await commentsRes.json()) as CommentList;
    expect(comments.threads).toHaveLength(0);

    // Direct edits (suggest omitted or false) still work 100% unchanged!
    const directRes = await postOps(
      id,
      { ops: REPLACE_OP, suggest: false },
      owner.pat,
    );
    expect(directRes.status).toBe(200);
    const out = (await directRes.json()) as EditDocResult;
    expect(out.suggested).toBeUndefined();
    expect(out.suggestionIds).toBeUndefined();
    expect(await stub.markdown()).toBe("# Plan\n\nShip it on Monday.\n");

    // Viewer and Commenter still receive 404 for direct edits when flag is OFF.
    expect((await postOps(id, { ops: REPLACE_OP }, viewer.pat)).status).toBe(
      404,
    );
    expect((await postOps(id, { ops: REPLACE_OP }, commenter.pat)).status).toBe(
      404,
    );

    // Flag-off compatibility: malformed bodies from non-editors get 404 (NOT 400),
    // matching the pre-Slice-4 publish gate.
    for (const auth of [viewer.pat, viewer.cookie, commenter.pat]) {
      const badSchema = await postOps(id, { ops: "invalid" }, auth);
      expect(badSchema.status).toBe(404);
      const badHeaders: Record<string, string> = {
        "x-oa-request": "1",
        "content-type": "application/json",
      };
      if (auth.startsWith("oa_pat_"))
        badHeaders.authorization = `Bearer ${auth}`;
      else badHeaders.cookie = auth;
      const badJson = await fetchAndWait(
        app,
        new Request(`http://app.localhost${R.docOps(id)}`, {
          method: "POST",
          headers: badHeaders,
          body: "{not-json",
        }),
        env,
      );
      expect(badJson.status).toBe(404);
    }
  });
});

describe("flag ON (docs.suggesting_and_ask_bar = true): tracked suggestions, ledger, paired cards & Accept/Reject", () => {
  it("writes agent-attributed marks, records suggestion_authors ownership, creates paired Comments cards, and supports human Accept & Reject", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const original = "# Plan\n\nShip it on Friday.\n\nKeep this note.\n";
    const { id, stub } = await mkDoc({ content: original });

    const editorWs = await connectRoom(stub, {
      actor: `u:${editor.userId}`,
      role: "edit",
    });

    // Agent proposes replace + inline insert + delete in one call.
    const res = await postOps(
      id,
      {
        suggest: true,
        ops: [
          { op: "replace", quote: "Friday", with: "Monday" },
          { op: "insert", at: "end", markdown: "Budget approved." },
          { op: "delete", quote: "Keep this note." },
        ],
      },
      owner.pat,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as EditDocResult;
    expect(body).toMatchObject({
      ok: true,
      id,
      applied: 3,
      suggested: true,
    });
    expect(body.suggestionIds).toHaveLength(3);
    expect(body.threadIds).toHaveLength(3);
    const [replaceSid, insertSid, deleteSid] = body.suggestionIds as [
      string,
      string,
      string,
    ];

    // Live WebSocket editor receives the tracked suggestions immediately.
    await editorWs.until(
      () =>
        extractSuggestions(yXmlFragmentToDoc(docFragment(editorWs.doc)))
          .length === 3,
    );
    const extracted = extractSuggestions(
      yXmlFragmentToDoc(docFragment(editorWs.doc)),
    );
    expect(extracted).toHaveLength(3);
    // Shared Yjs suggestion marks cannot carry the credential owner's private PAT label.
    expect(JSON.stringify(extracted)).not.toContain("Edit Bot");
    const expectedAuthorId = `agent:t:${owner.patId}`;
    expect(extracted[0]).toMatchObject({
      suggestionId: replaceSid,
      authorId: expectedAuthorId,
      authorName: "A member's agent",
      authorKind: "agent",
      kind: "replace",
      deletedText: "Friday",
      insertedText: "Monday",
    });
    expect(extracted[1]).toMatchObject({
      suggestionId: deleteSid,
      authorId: expectedAuthorId,
      authorName: "A member's agent",
      authorKind: "agent",
      kind: "delete",
      deletedText: "Keep this note.",
    });
    expect(extracted[2]).toMatchObject({
      suggestionId: insertSid,
      authorId: expectedAuthorId,
      authorName: "A member's agent",
      authorKind: "agent",
      kind: "insert",
      insertedText: "Budget approved.",
    });

    // DocRoom SQLite suggestion_authors ledger records durable ownership for all 3 IDs.
    const owners = await runInDurableObject(stub, (room: DocRoom) => {
      const sql = (room as unknown as { sql: SqlStorage }).sql;
      return sql
        .exec<{ suggestion_id: string; author_id: string }>(
          "SELECT suggestion_id, author_id FROM suggestion_authors",
        )
        .toArray();
    });
    for (const sid of [replaceSid, insertSid, deleteSid]) {
      expect(owners).toContainEqual({
        suggestion_id: sid,
        author_id: expectedAuthorId,
      });
    }

    // Paired Comments sidebar threads exist with anchor { kind: "note", suggestionId }.
    const commentsRes = await api(app, R.comments(id), owner.cookie);
    expect(commentsRes.status).toBe(200);
    const comments = (await commentsRes.json()) as CommentList;
    expect(comments.threads).toHaveLength(3);
    const bySid = new Map(
      comments.threads.map((t) => [
        t.anchor.kind === "note" ? t.anchor.suggestionId : undefined,
        t,
      ]),
    );
    expect(bySid.get(replaceSid)?.comments[0]?.body).toContain("Friday");
    expect(bySid.get(replaceSid)?.comments[0]?.body).toContain("Monday");
    expect(bySid.get(replaceSid)?.comments[0]?.author).toMatchObject({
      kind: "agent",
      name: "Edit Bot",
    });
    expect(bySid.get(insertSid)?.comments[0]?.body).toContain(
      "Budget approved.",
    );
    expect(bySid.get(deleteSid)?.comments[0]?.body).toContain(
      "Keep this note.",
    );

    // Commenter B tries to spoof/hijack the agent's suggestionId over WebSocket -> REJECTED!
    const spoofWs = await connectRoom(stub, {
      actor: `u:${commenterB.userId}`,
      role: "suggest",
    });
    spoofWs.doc.transact(() => {
      const para = docFragment(spoofWs.doc).get(1) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "Hijack ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: replaceSid,
          authorId: commenterB.userId,
          authorName: "Spoof",
          authorKind: "user",
          createdAt: "2026-12-09T12:05:00.000Z",
        },
      });
    });
    await spoofWs.until(() =>
      spoofWs.textFrames.includes(FORBIDDEN_EDIT_FRAME),
    );
    spoofWs.ws.close();

    // Human Editor ACCEPTS the replace + insert suggestions, and REJECTS the delete suggestion.
    expect(acceptSuggestionOnYDoc(editorWs.doc, replaceSid)).toBe(true);
    expect(acceptSuggestionOnYDoc(editorWs.doc, insertSid)).toBe(true);
    expect(rejectSuggestionOnYDoc(editorWs.doc, deleteSid)).toBe(true);
    await editorWs.ping();

    const finalPm = await loadRoomPM(stub);
    expect(extractSuggestions(finalPm)).toHaveLength(0);
    expect(docToMarkdown(finalPm)).toBe(
      "# Plan\n\nShip it on Monday.\n\nKeep this note.\n\nBudget approved.\n",
    );

    // Even AFTER resolution, Commenter B still cannot reuse the agent's suggestionId!
    const spoofAfterWs = await connectRoom(stub, {
      actor: `u:${commenterB.userId}`,
      role: "suggest",
    });
    spoofAfterWs.doc.transact(() => {
      const para = docFragment(spoofAfterWs.doc).get(1) as Y.XmlElement;
      const ytext = para.get(0) as Y.XmlText;
      ytext.insert(0, "Reuse ", {
        [SUGGESTION_INSERT_MARK]: {
          suggestionId: replaceSid,
          authorId: commenterB.userId,
          authorName: "Spoof",
          authorKind: "user",
          createdAt: "2026-12-09T12:06:00.000Z",
        },
      });
    });
    await spoofAfterWs.until(() =>
      spoofAfterWs.textFrames.includes(FORBIDDEN_EDIT_FRAME),
    );
    spoofAfterWs.ws.close();
    editorWs.ws.close();
  });

  it("human Editor rejecting all agent suggestions restores the original doc verbatim", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const original = "# Plan\n\nShip it on Friday.\n";
    const { id, stub } = await mkDoc({ content: original });

    const res = await postOps(
      id,
      {
        suggest: true,
        ops: [
          { op: "replace", quote: "Friday", with: "Tuesday" },
          { op: "insert", at: "end", markdown: "Extra line." },
        ],
      },
      owner.pat,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as EditDocResult;
    const [s1, s2] = body.suggestionIds as [string, string];

    const editorWs = await connectRoom(stub, {
      actor: `u:${editor.userId}`,
      role: "edit",
    });
    expect(rejectSuggestionOnYDoc(editorWs.doc, s1)).toBe(true);
    expect(rejectSuggestionOnYDoc(editorWs.doc, s2)).toBe(true);
    await editorWs.ping();
    const pm = await loadRoomPM(stub);
    expect(extractSuggestions(pm)).toHaveLength(0);
    expect(docToMarkdown(pm)).toBe(original);
    editorWs.ws.close();
  });
});

describe("flag ON: ACL matrix (Owner / Editor / Commenter / Viewer / Guest / Unauth)", () => {
  it("allows Owner, Editor, and Commenter with suggest: true, and rejects Viewer, Guest, Unauth, Stranger, and Commenter direct edits", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const { id, stub } = await mkDoc({
      content: "Alpha line.\n\nBeta line.\n\nGamma line.\n\nDelta line.\n",
    });

    // Owner with suggest: true -> 200
    const rOwner = await postOps(
      id,
      {
        suggest: true,
        ops: [{ op: "replace", quote: "Alpha", with: "Alpha2" }],
      },
      owner.pat,
    );
    expect(rOwner.status).toBe(200);

    // Editor with suggest: true -> 200
    const rEditor = await postOps(
      id,
      { suggest: true, ops: [{ op: "replace", quote: "Beta", with: "Beta2" }] },
      editor.pat,
    );
    expect(rEditor.status).toBe(200);

    // Commenter (PAT) with suggest: true -> 200 (attributed as agent)
    const rCommenterPat = await postOps(
      id,
      {
        suggest: true,
        ops: [{ op: "replace", quote: "Gamma", with: "Gamma2" }],
      },
      commenter.pat,
    );
    expect(rCommenterPat.status).toBe(200);
    const cPatBody = (await rCommenterPat.json()) as EditDocResult;
    expect(cPatBody.suggested).toBe(true);
    expect(cPatBody.suggestionIds).toHaveLength(1);
    expect(cPatBody.threadIds).toHaveLength(1);

    // Commenter (cookie session) with suggest: true -> 200 (attributed as user)
    const rCommenterCookie = await postOps(
      id,
      {
        suggest: true,
        ops: [{ op: "replace", quote: "Delta", with: "Delta2" }],
      },
      commenter.cookie,
    );
    expect(rCommenterCookie.status).toBe(200);
    const cCookieBody = (await rCommenterCookie.json()) as EditDocResult;
    const pm = await loadRoomPM(stub);
    const cookieSug = extractSuggestions(pm).find(
      (s) => s.suggestionId === cCookieBody.suggestionIds?.[0],
    );
    expect(cookieSug).toMatchObject({
      authorId: commenter.userId,
      authorKind: "user",
    });

    // Viewer (cookie AND PAT) with suggest: true -> 403 forbidden
    for (const auth of [viewer.cookie, viewer.pat]) {
      const r = await postOps(
        id,
        { suggest: true, ops: [{ op: "insert", at: "end", markdown: "Nope" }] },
        auth,
      );
      expect(r.status).toBe(403);
      expect((await errOf(r)).code).toBe("forbidden");
    }

    // Guest Commenter with suggest: true -> refused (404 at readOnlyCap middleware, 403 forbidden at service layer)
    const rGuest = await postOps(
      id,
      { suggest: true, ops: [{ op: "insert", at: "end", markdown: "Nope" }] },
      guestCommenter.cookie,
    );
    expect(rGuest.status).toBe(404);
    await expect(
      editDoc(env, guestCommenter.member, null, id, {
        suggest: true,
        ops: [{ op: "insert", at: "end", markdown: "Nope" }],
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // Unauthenticated caller with suggest: true -> 401 unauthorized
    const rAnon = await postOps(
      id,
      { suggest: true, ops: [{ op: "insert", at: "end", markdown: "Nope" }] },
      null,
    );
    expect(rAnon.status).toBe(401);

    // Stranger (no access) with suggest: true -> 404 not_found (no oracle)
    const rStranger = await postOps(
      id,
      { suggest: true, ops: [{ op: "insert", at: "end", markdown: "Nope" }] },
      stranger.pat,
    );
    expect(rStranger.status).toBe(404);

    // Commenter with suggest: false or omitted -> 403 forbidden (direct edit refused!)
    for (const payload of [
      {
        ops: [{ op: "insert", at: "end", markdown: "Direct" }],
        suggest: false,
      },
      { ops: [{ op: "insert", at: "end", markdown: "Direct" }] },
    ]) {
      for (const auth of [commenter.cookie, commenter.pat]) {
        const r = await postOps(id, payload, auth);
        expect(r.status).toBe(403);
        expect((await errOf(r)).code).toBe("forbidden");
      }
    }

    // Commenter when comments are disabled on the doc -> 403 forbidden even with suggest: true
    const noComments = await mkDoc({ comments: false });
    const rNoComments = await postOps(
      noComments.id,
      { suggest: true, ops: REPLACE_OP },
      commenter.pat,
    );
    expect(rNoComments.status).toBe(403);
    expect((await errOf(rNoComments)).code).toBe("forbidden");

    // Viewer sending malformed bodies with flag ON still gets 404 (direct) / 403 (suggest), NOT 400.
    expect((await postOps(id, { ops: "invalid" }, viewer.pat)).status).toBe(
      404,
    );
    expect(
      (await postOps(id, { ops: "invalid", suggest: true }, viewer.pat)).status,
    ).toBe(403);
  });

  it("rejects signed-in Viewers (including inherited comment access) on team and public docs with comments enabled", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    for (const visibility of ["team", "public"] as const) {
      const { id } = await mkDoc({
        visibility,
        comments: true,
        content: "# Public Plan\n\nShip it on Friday.\n",
      });

      // Signed-in Viewer (explicit viewer share) AND signed-in member with no
      // share (stranger with inherited team/public comment access) MUST get 403
      // on suggest: true, and 404 on direct edit.
      for (const auth of [
        viewer.cookie,
        viewer.pat,
        stranger.cookie,
        stranger.pat,
      ]) {
        const sug = await postOps(id, { suggest: true, ops: REPLACE_OP }, auth);
        expect(sug.status, `${visibility} viewer suggest`).toBe(403);
        expect((await errOf(sug)).code).toBe("forbidden");

        const direct = await postOps(id, { ops: REPLACE_OP }, auth);
        expect(direct.status, `${visibility} viewer direct`).toBe(404);
      }

      // Explicit Commenter, Editor, and Owner are allowed on the same team/public doc.
      const rCommenter = await postOps(
        id,
        { suggest: true, ops: REPLACE_OP },
        commenter.pat,
      );
      expect(rCommenter.status).toBe(200);
    }
  });
});

describe("compensating rollback when paired thread creation fails", () => {
  it("rolls back DocRoom suggestions (and partial threads) and fails cleanly with 500 instead of returning ok: true", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const original = "# Plan\n\nShip it on Friday.\n\nKeep this note.\n";
    const { id, stub } = await mkDoc({ content: original });

    const realRuntime = env.ARTIFACT_RUNTIME;
    if (!realRuntime) throw new Error("ARTIFACT_RUNTIME unbound");

    // Case 1: first addThread fails immediately -> single suggestion rolled back.
    const failingEnv1 = {
      ...env,
      ARTIFACT_RUNTIME: {
        idFromName: (name: string) => realRuntime.idFromName(name),
        get: (doId: DurableObjectId) => {
          const realStub = realRuntime.get(doId);
          return new Proxy(realStub, {
            get(target, prop) {
              if (prop === "commentsAdd") {
                return () =>
                  Promise.reject(new Error("simulated thread store outage"));
              }
              return (...args: unknown[]) =>
                (
                  target as unknown as Record<
                    string,
                    (...a: unknown[]) => unknown
                  >
                )[prop as string](...args);
            },
          });
        },
      },
    } as typeof env;

    await expect(
      editDoc(failingEnv1, owner.member, null, id, {
        suggest: true,
        ops: [{ op: "replace", quote: "Friday", with: "Monday" }],
      }),
    ).rejects.toMatchObject({ code: "internal" });

    const pmAfter1 = await loadRoomPM(stub);
    expect(extractSuggestions(pmAfter1)).toHaveLength(0);
    expect(docToMarkdown(pmAfter1)).toBe(original);
    const threadsAfter1 = (await (
      await api(app, R.comments(id), owner.cookie)
    ).json()) as CommentList;
    expect(threadsAfter1.threads).toHaveLength(0);

    // Case 2: 2-op suggestion where 1st addThread succeeds and 2nd fails ->
    // BOTH suggestions rolled back in DocRoom AND the 1st thread is deleted.
    let addCalls = 0;
    const failingEnv2 = {
      ...env,
      ARTIFACT_RUNTIME: {
        idFromName: (name: string) => realRuntime.idFromName(name),
        get: (doId: DurableObjectId) => {
          const realStub = realRuntime.get(doId);
          return new Proxy(realStub, {
            get(target, prop) {
              if (prop === "commentsAdd") {
                return (...args: unknown[]) => {
                  addCalls++;
                  if (addCalls >= 2) {
                    return Promise.reject(
                      new Error("simulated second thread failure"),
                    );
                  }
                  return (target.commentsAdd as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              return (...args: unknown[]) =>
                (
                  target as unknown as Record<
                    string,
                    (...a: unknown[]) => unknown
                  >
                )[prop as string](...args);
            },
          });
        },
      },
    } as typeof env;

    await expect(
      editDoc(failingEnv2, owner.member, null, id, {
        suggest: true,
        ops: [
          { op: "replace", quote: "Friday", with: "Tuesday" },
          { op: "delete", quote: "Keep this note." },
        ],
      }),
    ).rejects.toMatchObject({ code: "internal" });

    const pmAfter2 = await loadRoomPM(stub);
    expect(extractSuggestions(pmAfter2)).toHaveLength(0);
    expect(docToMarkdown(pmAfter2)).toBe(original);
    const threadsAfter2 = (await (
      await api(app, R.comments(id), owner.cookie)
    ).json()) as CommentList;
    expect(threadsAfter2.threads).toHaveLength(0);

    // Case 3: commentsAdd succeeds (persisting the thread in ArtifactRuntime),
    // then the subsequent threadViews read (`commentsParticipants`) throws ->
    // BOTH the DocRoom suggestion AND the newly written thread are cleaned up (zero orphans).
    let addedDuringCase3 = 0;
    let participantsThrew = false;
    const failingEnv3 = {
      ...env,
      ARTIFACT_RUNTIME: {
        idFromName: (name: string) => realRuntime.idFromName(name),
        get: (doId: DurableObjectId) => {
          const realStub = realRuntime.get(doId);
          return new Proxy(realStub, {
            get(target, prop) {
              if (prop === "commentsAdd") {
                return (...args: unknown[]) => {
                  addedDuringCase3++;
                  return (target.commentsAdd as (...a: unknown[]) => unknown)(
                    ...args,
                  );
                };
              }
              if (prop === "commentsParticipants") {
                return () => {
                  participantsThrew = true;
                  return Promise.reject(
                    new Error("simulated threadViews read failure"),
                  );
                };
              }
              return (...args: unknown[]) =>
                (
                  target as unknown as Record<
                    string,
                    (...a: unknown[]) => unknown
                  >
                )[prop as string](...args);
            },
          });
        },
      },
    } as typeof env;

    await expect(
      editDoc(failingEnv3, owner.member, null, id, {
        suggest: true,
        ops: [{ op: "replace", quote: "Friday", with: "Wednesday" }],
      }),
    ).rejects.toMatchObject({ code: "internal" });

    expect(addedDuringCase3).toBe(1);
    expect(participantsThrew).toBe(true);
    const pmAfter3 = await loadRoomPM(stub);
    expect(extractSuggestions(pmAfter3)).toHaveLength(0);
    expect(docToMarkdown(pmAfter3)).toBe(original);
    const threadsAfter3 = (await (
      await api(app, R.comments(id), owner.cookie)
    ).json()) as CommentList;
    expect(threadsAfter3.threads).toHaveLength(0);
  });
});

describe("MCP edit_doc({ suggest: true }) end-to-end", () => {
  it("exposes suggest in tools/list and enforces flag + ACL end-to-end over MCP", async () => {
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const { id, stub } = await mkDoc({
      content: "# Notes\n\nLaunch on Friday. Target Q4.\n",
    });

    // Verify tool schema & description advertise `suggest`.
    const ownerClient = await mcpConnect(owner.pat);
    try {
      const { tools } = await ownerClient.listTools();
      const editTool = tools.find((t) => t.name === "edit_doc");
      expect(editTool).toBeDefined();
      expect(editTool?.description).toContain("suggest: true");
      expect(editTool?.description).toMatch(/format.*not supported.*suggest/i);
      expect(
        (editTool?.inputSchema as { properties?: Record<string, unknown> })
          ?.properties,
      ).toHaveProperty("suggest");

      // Owner MCP edit_doc({ suggest: true }) succeeds.
      const res = await tool(ownerClient, "edit_doc", {
        id,
        suggest: true,
        ops: [{ op: "replace", quote: "Friday", with: "Monday" }],
      });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toMatchObject({
        ok: true,
        id,
        suggested: true,
        applied: 1,
      });
      const sids = res.structuredContent?.suggestionIds as string[] | undefined;
      const sid = sids?.[0];
      expect(sid).toBeTruthy();

      // Paired comment thread is visible via MCP list_comments.
      const listed = await tool(ownerClient, "list_comments", { id });
      expect(listed.isError).toBeFalsy();
      const threads = (listed.structuredContent?.threads ?? []) as {
        anchor: { kind: string; suggestionId?: string };
      }[];
      expect(
        threads.some(
          (t) => t.anchor.kind === "note" && t.anchor.suggestionId === sid,
        ),
      ).toBe(true);
    } finally {
      await ownerClient.close();
    }

    // Commenter MCP: suggest: true succeeds, suggest: false fails with forbidden.
    const commenterClient = await mcpConnect(commenter.pat);
    try {
      const sug = await tool(commenterClient, "edit_doc", {
        id,
        suggest: true,
        ops: [{ op: "replace", quote: "Q4", with: "Q1" }],
      });
      expect(sug.isError).toBeFalsy();
      expect(sug.structuredContent).toMatchObject({
        ok: true,
        suggested: true,
        applied: 1,
      });

      const direct = await tool(commenterClient, "edit_doc", {
        id,
        suggest: false,
        ops: [{ op: "insert", at: "end", markdown: "No direct edit" }],
      });
      expect(direct.isError).toBe(true);
      expect(textOf(direct)).toMatch(/^forbidden:/);
    } finally {
      await commenterClient.close();
    }

    // Viewer MCP: suggest: true fails with forbidden.
    const viewerClient = await mcpConnect(viewer.pat);
    try {
      const vr = await tool(viewerClient, "edit_doc", {
        id,
        suggest: true,
        ops: [{ op: "insert", at: "end", markdown: "Viewer nope" }],
      });
      expect(vr.isError).toBe(true);
      expect(textOf(vr)).toMatch(/^forbidden:/);
    } finally {
      await viewerClient.close();
    }

    // Verify both suggestions (Owner + Commenter) exist in live Yjs doc.
    const pm = await loadRoomPM(stub);
    expect(extractSuggestions(pm)).toHaveLength(2);
  });
});
