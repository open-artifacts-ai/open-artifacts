// #4270 (P30): what Open Artifacts Desktop needs from the server to sync a
// local .md as a live Doc. The token is the one the desktop sign-in mints
// (/auth/desktop/token), never a stand-in: it creates a Doc from Markdown,
// joins the Doc room, applies an update and reads state. GET .../doc/state
// (the room's live Yjs state over REST) is new and sits behind
// desktop.local_sync.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { applyDocOps, MAX_DOC_BYTES, readDoc } from "@oa/doc-ops";
import {
  DESKTOP_APP_FLAG,
  DESKTOP_LOCAL_SYNC_FLAG,
  LIMITS,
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
import { DOC_TOO_LARGE_FRAME, type DocRoom } from "../../src/docs/room.js";
import type { Env } from "../../src/env.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { putShare } from "../../src/services/shares.js";
import { getUser } from "../../src/services/users.js";
import { b64urlEncode } from "../../src/util/crypto.js";
import { api, errOf, fetchAndWait, login } from "../helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const savedPlan = (env as { PLAN?: string }).PLAN;
const savedDocSwitch = DOC_SWITCH.creation;
DOC_SWITCH.creation = true;

/** The Worker's env with these runtime flags on (the rest at their defaults). */
const withFlags = (...on: string[]): Env =>
  ({
    ...env,
    FLAG_OVERRIDES: ["docs.enabled", ...on.map((f) => `${f}=true`)].join(","),
  }) as Env;
/** Desktop sign-in on, local sync off: production with only desktop.app open. */
const SYNC_OFF = () => withFlags(DESKTOP_APP_FLAG);
/** Both desktop flags on. */
const SYNC_ON = () => withFlags(DESKTOP_APP_FLAG, DESKTOP_LOCAL_SYNC_FLAG);

type U = {
  cookie: string;
  userId: string;
  member: Member;
  email: string;
  /** The token the desktop sign-in minted for this person. */
  token: string;
};
let owner: U;
let peer: U;
let viewer: U;
let stranger: U;

async function pkce() {
  const verifier = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return {
    verifier,
    challenge: b64urlEncode(new Uint8Array(digest)),
    state: b64urlEncode(crypto.getRandomValues(new Uint8Array(24))),
  };
}

const hidden = (html: string, name: string): string => {
  const m = new RegExp(`name="${name}"\\s+value="([^"]+)"`, "i").exec(html);
  if (!m?.[1]) throw new Error(`no hidden input ${name}`);
  return m[1];
};

const form = (
  path: string,
  cookie: string | null,
  body: URLSearchParams,
  e: Env,
) =>
  fetchAndWait(
    app,
    new Request(`http://app.localhost${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(cookie ? { cookie } : {}),
      },
      body: body.toString(),
    }),
    e,
  );

/** The desktop sign-in, end to end: consent in the browser session, code, token. */
async function desktopToken(
  cookie: string,
  e: Env = SYNC_ON(),
): Promise<Response> {
  const { verifier, challenge, state } = await pkce();
  const redirectUri = "http://127.0.0.1:49200/auth/callback";
  const q = new URLSearchParams({
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    redirect_uri: redirectUri,
  });
  const consent = await fetchAndWait(
    app,
    new Request(`http://app.localhost/auth/desktop/authorize?${q}`, {
      headers: { cookie },
    }),
    e,
  );
  if (consent.status !== 200) return consent;
  const html = await consent.text();
  const approve = await form(
    "/auth/desktop/authorize",
    cookie,
    new URLSearchParams({
      csrf: hidden(html, "csrf"),
      request: hidden(html, "request"),
      decision: "approve",
    }),
    e,
  );
  expect(approve.status).toBe(302);
  const code =
    new URL(approve.headers.get("location") ?? "").searchParams.get("code") ??
    "";
  return form(
    "/auth/desktop/token",
    null,
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    }),
    e,
  );
}

async function mk(prefix: string, role: Member["role"] = "member"): Promise<U> {
  const email = `${prefix}-${tag}@example.com`;
  const l = await login(email, role);
  const member = await getUser(env, l.userId);
  if (!member) throw new Error("no user");
  const r = await desktopToken(l.cookie);
  expect(r.status, await r.clone().text()).toBe(200);
  const { session_token: token } = (await r.json()) as {
    session_token: string;
  };
  return { ...l, member, email, token };
}

beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  owner = await mk("ds-owner");
  peer = await mk("ds-peer");
  viewer = await mk("ds-viewer");
  stranger = await mk("ds-stranger");
});
afterAll(() => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  DOC_SWITCH.creation = savedDocSwitch;
});

const PLAN_MD = "# Plan\n\nShip the desktop app.\n";

/** The desktop creates a Doc from a local .md with its token, and shares it. */
async function mkDoc(
  content: string | undefined = PLAN_MD,
  e: Env = SYNC_ON(),
) {
  const r = await api(
    app,
    R.artifacts,
    owner.token,
    {
      method: "POST",
      body: {
        title: "notes/plan.md",
        format: "doc",
        ...(content === undefined ? {} : { content }),
      },
    },
    e,
  );
  expect(r.status, await r.clone().text()).toBe(201);
  const made = (await r.json()) as { id: string; version: number };
  await putShare(env, owner.member, made.id, {
    email: peer.email,
    role: "editor",
  });
  await putShare(env, owner.member, made.id, {
    email: viewer.email,
    role: "viewer",
  });
  return made.id;
}

const roomOf = (id: string) => {
  const ns = env.DOC_ROOM;
  if (!ns) throw new Error("DOC_ROOM unbound");
  return ns.get(ns.idFromName(id));
};
const inRoom = <T>(id: string, f: (r: DocRoom) => T | Promise<T>) =>
  runInDurableObject(roomOf(id), (r: DocRoom) => f(r));

type Hello = { type: string; role: string; bytes: number; cap: number };

/** A Yjs client on the Doc room socket, as the desktop's sync engine is. */
interface Client {
  ws: WebSocket;
  doc: Y.Doc;
  hello: Hello;
  /** The room's text frames after hello (errors, saved). */
  texts: string[];
  /** Resolves when `pred` holds (checked on every frame). */
  until: (pred: () => boolean) => Promise<void>;
  /** A step 1 round trip: the room has processed every earlier frame. */
  ping: () => Promise<void>;
  md: () => string;
  /** An edit to the file: one Yjs update that touches only what changed. */
  edit: (...ops: Op[]) => void;
}

type Op =
  | { op: "insert"; at: "start" | "end"; markdown: string }
  | { op: "replace"; quote: string; with: string };

/** Applies `ops` to a replica as the sync engine applies a changed file: by diff. */
function edit(doc: Y.Doc, ...ops: Op[]): void {
  const r = applyDocOps(doc, ops);
  if (!r.ok) throw new Error(`edit refused: ${r.error.code}`);
}

let ipSeq = 0;

async function join(
  id: string,
  auth: string,
  o: { doc?: Y.Doc; e?: Env } = {},
): Promise<Client | Response> {
  const r = await api(
    app,
    R.doc(id),
    auth,
    {
      headers: {
        upgrade: "websocket",
        "cf-connecting-ip": `198.51.100.${(++ipSeq % 250) + 1}`,
      },
    },
    o.e ?? SYNC_ON(),
  );
  if (!r.webSocket) return r;
  const ws = r.webSocket;
  const doc = o.doc ?? new Y.Doc();
  const texts: string[] = [];
  const checks = new Set<() => void>();
  let hello: Hello | undefined;
  let serverStep1 = 0;
  let pongs = 0;
  ws.addEventListener("message", (ev) => {
    if (typeof ev.data === "string") {
      if (!hello) hello = JSON.parse(ev.data) as Hello;
      else texts.push(ev.data);
    } else {
      const dec = decoding.createDecoder(
        new Uint8Array(ev.data as ArrayBuffer),
      );
      if (decoding.readVarUint(dec) === 0) {
        const sub = decoding.peekVarUint(dec);
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, 0);
        // The room's step 1 is answered with what it lacks (step 2).
        syncProtocol.readSyncMessage(dec, enc, doc, "remote");
        if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
        if (sub === 0) serverStep1++;
        if (sub === 1) pongs++;
      }
    }
    for (const c of [...checks]) c();
  });
  ws.accept();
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
        if (!pred()) return;
        checks.delete(check);
        resolve();
      };
      checks.add(check);
      check();
    });
  const ping = async () => {
    const want = pongs + 1;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeSyncStep1(enc, doc);
    ws.send(encoding.toUint8Array(enc));
    await until(() => pongs >= want);
  };
  await until(() => hello !== undefined && serverStep1 > 0);
  // Our step 1: the room answers with its whole state (step 2).
  await ping();
  return {
    ws,
    doc,
    hello: hello as unknown as Hello,
    texts,
    until,
    ping,
    md: () => readDoc(doc),
    edit: (...ops) => edit(doc, ...ops),
  };
}

async function joined(...a: Parameters<typeof join>): Promise<Client> {
  const c = await join(...a);
  if (c instanceof Response) throw new Error(`no websocket (${c.status})`);
  return c;
}

const state = (id: string, auth: string | null, e: Env, sv?: Uint8Array) =>
  api(
    app,
    `${R.docState(id)}${sv ? `?sv=${b64urlEncode(sv)}` : ""}`,
    auth,
    {},
    e,
  );

/** A fresh Yjs doc holding the bytes a state read answered. */
async function docFrom(r: Response, into = new Y.Doc()): Promise<Y.Doc> {
  expect(r.status, await r.clone().text()).toBe(200);
  Y.applyUpdate(into, new Uint8Array(await r.arrayBuffer()), "remote");
  return into;
}

describe("the token the desktop sign-in mints, on a Doc room", () => {
  it("creates a Doc from a .md, joins its room as an editor and reads the room's state", async () => {
    const id = await mkDoc();
    const got = await api(app, R.artifact(id), owner.token, {}, SYNC_ON());
    expect(((await got.json()) as { format: string }).format).toBe("doc");
    const desk = await joined(id, owner.token);
    expect(desk.hello).toMatchObject({
      type: "hello",
      role: "edit",
      cap: MAX_DOC_BYTES,
    });
    expect(desk.hello.bytes).toBeGreaterThan(0);
    expect(desk.md()).toBe(PLAN_MD);
    desk.ws.close();
  });

  it("applies a disk edit as a Yjs update: a second signed-in session sees it live, and that session's edit comes back", async () => {
    const id = await mkDoc();
    const desk = await joined(id, owner.token);
    // The second person, in a browser session (a cookie, not a token).
    const browser = await joined(id, peer.cookie);
    expect(browser.hello.role).toBe("edit");
    desk.edit({
      op: "insert",
      at: "end",
      markdown: "Sync Markdown as live Docs.",
    });
    const edited = `${PLAN_MD}\nSync Markdown as live Docs.\n`;
    expect(desk.md()).toBe(edited);
    await browser.until(() => browser.md() === edited);
    browser.edit({ op: "replace", quote: "Plan", with: "Plan for launch" });
    const both =
      "# Plan for launch\n\nShip the desktop app.\n\nSync Markdown as live Docs.\n";
    expect(browser.md()).toBe(both);
    await desk.until(() => desk.md() === both);
    // A third client that joins now reads the whole state, both edits in it.
    const late = await joined(id, owner.token);
    expect(late.md()).toBe(both);
    for (const c of [desk, browser, late]) c.ws.close();
  });

  it("merges an edit made offline: the desktop's own replica rejoins and nothing is lost", async () => {
    const id = await mkDoc();
    const desk = await joined(id, owner.token);
    desk.ws.close();
    // Offline: the file changes on disk while a person types in the browser.
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(desk.doc));
    edit(replica, { op: "insert", at: "end", markdown: "Written offline." });
    const browser = await joined(id, peer.cookie);
    browser.edit({ op: "replace", quote: "Plan", with: "Plan for launch" });
    await browser.ping();
    // Back online with the same replica: both edits survive, in both places.
    const back = await joined(id, owner.token, { doc: replica });
    const merged =
      "# Plan for launch\n\nShip the desktop app.\n\nWritten offline.\n";
    await back.until(() => back.md() === merged);
    await browser.until(() => browser.md() === merged);
    for (const c of [browser, back]) c.ws.close();
  });

  it("a viewer's desktop token joins read-only: the room drops its update", async () => {
    const id = await mkDoc();
    const v = await joined(id, viewer.token);
    expect(v.hello.role).toBe("read");
    v.edit({ op: "replace", quote: "Plan", with: "Defaced" });
    await v.ping();
    const desk = await joined(id, owner.token);
    expect(desk.md()).toBe(PLAN_MD);
    for (const c of [v, desk]) c.ws.close();
  });

  it("a .md over the inline limit becomes a Doc through the room: an empty Doc, then one update", async () => {
    const big =
      `${"A long paragraph of plain words for the sync proof. ".repeat(40)}\n\n`.repeat(
        160,
      );
    expect(new TextEncoder().encode(big).length).toBeGreaterThan(
      LIMITS.inlineBytes,
    );
    // Inline creation stops at LIMITS.inlineBytes (413).
    const refused = await api(
      app,
      R.artifacts,
      owner.token,
      {
        method: "POST",
        body: { title: "notes/big.md", format: "doc", content: big },
      },
      SYNC_ON(),
    );
    expect(refused.status).toBe(413);
    const id = await mkDoc(undefined);
    const desk = await joined(id, owner.token);
    desk.edit({ op: "insert", at: "end", markdown: big });
    await desk.ping();
    expect(desk.texts).toEqual([]);
    const late = await joined(id, peer.cookie);
    expect(late.md()).toBe(desk.md());
    expect(late.md()).toContain("A long paragraph of plain words");
    expect(late.hello.bytes).toBeGreaterThan(LIMITS.inlineBytes);
    expect(late.hello.bytes).toBeLessThan(MAX_DOC_BYTES);
    for (const c of [desk, late]) c.ws.close();
  });

  it("refuses an update past the 2 MB cap with doc_too_large, and keeps what it held", async () => {
    const id = await mkDoc();
    const desk = await joined(id, owner.token);
    const huge = new Y.Doc();
    huge.getText("pad").insert(0, "x".repeat(MAX_DOC_BYTES));
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(huge));
    desk.ws.send(encoding.toUint8Array(enc));
    await desk.ping();
    expect(desk.texts).toEqual([DOC_TOO_LARGE_FRAME]);
    const late = await joined(id, owner.token);
    expect(late.md()).toBe(PLAN_MD);
    for (const c of [desk, late]) c.ws.close();
  });

  it("is refused while docs are off for the install, and is never minted while desktop.app is off", async () => {
    const id = await mkDoc();
    DOC_SWITCH.creation = false;
    try {
      const r = await join(id, owner.token);
      expect(r).toBeInstanceOf(Response);
      expect((r as Response).status).toBe(400);
      expect((await errOf(r as Response)).code).toBe("docs_unavailable");
    } finally {
      DOC_SWITCH.creation = true;
    }
    const off = await desktopToken(owner.cookie, withFlags());
    expect(off.status).toBe(404);
  });
});

describe(`GET .../doc/state (${DESKTOP_LOCAL_SYNC_FLAG})`, () => {
  it("is 404 for everyone while the flag is off, the Doc's owner included", async () => {
    const id = await mkDoc();
    for (const auth of [
      owner.token,
      owner.cookie,
      viewer.token,
      stranger.token,
    ])
      expect((await state(id, auth, SYNC_OFF())).status).toBe(404);
    expect((await state(id, null, SYNC_OFF())).status).toBe(404);
    // The room socket, which shipped with docs, does not depend on the flag.
    const desk = await joined(id, owner.token, { e: SYNC_OFF() });
    expect(desk.hello.role).toBe("edit");
    desk.ws.close();
  });

  it("answers the room's live state as one Yjs update, edits not yet saved as a version included", async () => {
    const id = await mkDoc();
    const first = await state(id, owner.token, SYNC_ON());
    expect(first.headers.get("content-type")).toBe("application/octet-stream");
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("x-oa-doc-cap")).toBe(String(MAX_DOC_BYTES));
    expect(first.headers.get("x-oa-doc-version")).toBe("1");
    expect(Number(first.headers.get("x-oa-doc-bytes"))).toBeGreaterThan(0);
    expect(readDoc(await docFrom(first))).toBe(PLAN_MD);
    // A person types in the browser; no version is saved yet.
    const browser = await joined(id, peer.cookie);
    const typed = `${PLAN_MD}\nTyped a moment ago.\n`;
    browser.edit({ op: "insert", at: "end", markdown: "Typed a moment ago." });
    await browser.ping();
    const live = await state(id, owner.token, SYNC_ON());
    expect(live.headers.get("x-oa-doc-version")).toBe("1");
    expect(readDoc(await docFrom(live))).toBe(typed);
    // The session cookie reads the same state (the app's own window).
    expect(
      readDoc(await docFrom(await state(id, owner.cookie, SYNC_ON()))),
    ).toBe(typed);
    browser.ws.close();
  });

  it("with the caller's state vector (?sv=), answers only what the caller lacks", async () => {
    const id = await mkDoc(
      `# Plan\n\n${"Ship the desktop app. ".repeat(400)}\n`,
    );
    const replica = await docFrom(await state(id, owner.token, SYNC_ON()));
    const before = readDoc(replica);
    const browser = await joined(id, peer.cookie);
    const typed = `${before}\nOne more line.\n`;
    browser.edit({ op: "insert", at: "end", markdown: "One more line." });
    await browser.ping();
    const full = await state(id, owner.token, SYNC_ON());
    const diff = await state(
      id,
      owner.token,
      SYNC_ON(),
      Y.encodeStateVector(replica),
    );
    const fullBytes = (await full.arrayBuffer()).byteLength;
    const diffBytes = (await diff.clone().arrayBuffer()).byteLength;
    expect(diffBytes).toBeLessThan(fullBytes / 10);
    expect(readDoc(await docFrom(diff, replica))).toBe(typed);
    browser.ws.close();
  });

  it("lets a viewer read, and refuses a stranger (404), an anonymous caller (401), a page that is not a Doc and a bad ?sv=", async () => {
    const id = await mkDoc();
    expect(
      readDoc(await docFrom(await state(id, viewer.token, SYNC_ON()))),
    ).toBe(PLAN_MD);
    expect((await state(id, stranger.token, SYNC_ON())).status).toBe(404);
    expect((await state(id, null, SYNC_ON())).status).toBe(401);
    const page = await api(
      app,
      R.artifacts,
      owner.token,
      {
        method: "POST",
        body: { title: "notes/page.md", format: "markdown", content: PLAN_MD },
      },
      SYNC_ON(),
    );
    const pageId = ((await page.json()) as { id: string }).id;
    const notDoc = await state(pageId, owner.token, SYNC_ON());
    expect(notDoc.status).toBe(400);
    expect((await errOf(notDoc)).details).toMatchObject({
      reason: "not_a_doc",
    });
    for (const sv of ["!!!", b64urlEncode(new Uint8Array([200, 200, 200]))]) {
      const bad = await api(
        app,
        `${R.docState(id)}?sv=${sv}`,
        owner.token,
        {},
        SYNC_ON(),
      );
      expect(bad.status).toBe(400);
      expect((await errOf(bad)).details).toMatchObject({
        path: "sv",
        reason: "bad_state_vector",
      });
    }
    const long = await state(
      id,
      owner.token,
      SYNC_ON(),
      new Uint8Array(8 * 1024 + 1),
    );
    expect(long.status).toBe(400);
    expect((await errOf(long)).details).toMatchObject({
      path: "sv",
      reason: "state_vector_too_large",
    });
  });

  it("is refused while docs are off for the install", async () => {
    const id = await mkDoc();
    DOC_SWITCH.creation = false;
    try {
      const r = await state(id, owner.token, SYNC_ON());
      expect(r.status).toBe(400);
      expect((await errOf(r)).code).toBe("docs_unavailable");
    } finally {
      DOC_SWITCH.creation = true;
    }
  });

  it.each(["free", undefined, "paid"])(
    "gates authorized stored-doc socket/state access when docs.enabled=false on plan %s",
    async (plan) => {
      const id = await mkDoc();
      const prior = (env as { PLAN?: string }).PLAN;
      (env as { PLAN?: string }).PLAN = plan;
      const closed = {
        ...SYNC_ON(),
        PLAN: plan,
        FLAG_OVERRIDES: `${DESKTOP_APP_FLAG},${DESKTOP_LOCAL_SYNC_FLAG},docs.enabled=false`,
      } as Env;
      try {
        if (plan !== "paid") {
          expect((await state(id, owner.token, closed)).status).toBe(400);
        } else {
          const desk = await joined(id, owner.token, { e: closed });
          try {
            expect(desk.hello.role).toBe("edit");
            desk.edit({
              op: "insert",
              at: "end",
              markdown: "Still collaborative.",
            });
            await desk.ping();
            const got = await state(id, owner.token, closed);
            expect(readDoc(await docFrom(got))).toContain(
              "Still collaborative.",
            );
          } finally {
            desk.ws.close();
          }
        }
        const create = await api(
          app,
          R.artifacts,
          owner.token,
          {
            method: "POST",
            body: { format: "doc", title: "Closed creation", content: "" },
          },
          closed,
        );
        // Workers Paid stays GA (#4843); Workers Free requires docs.enabled.
        expect(create.status).toBe(plan === "paid" ? 201 : 400);
        if (plan !== "paid")
          expect((await errOf(create)).code).toBe("docs_unavailable");
        expect((await state(id, stranger.token, closed)).status).toBe(404);
        expect((await state(id, null, closed)).status).toBe(401);
      } finally {
        (env as { PLAN?: string }).PLAN = prior;
      }
    },
  );

  it("is budgeted per person and per Doc (429 with Retry-After), apart from that person's sockets", async () => {
    const id = await mkDoc();
    await inRoom(id, (r) => {
      r.budgetCap = 2;
    });
    expect((await state(id, owner.token, SYNC_ON())).status).toBe(200);
    expect((await state(id, owner.token, SYNC_ON())).status).toBe(200);
    const third = await state(id, owner.token, SYNC_ON());
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBe("10");
    expect((await errOf(third)).code).toBe("rate_limited");
    // Another person's reads, and the same person's socket, still go through.
    expect((await state(id, peer.token, SYNC_ON())).status).toBe(200);
    const desk = await joined(id, owner.token);
    expect(desk.md()).toBe(PLAN_MD);
    desk.ws.close();
  });
});
