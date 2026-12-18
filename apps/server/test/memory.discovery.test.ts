import { env } from "cloudflare:workers";
import {
  type Inbox,
  type Me,
  type Member,
  newId,
  OnboardingSchema,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import { addThread, type CommentWho } from "../src/services/comments.js";
import {
  createSealedFolder,
  createSealedPage,
} from "../src/services/folders.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

// #1217: a personal token never learns a Memory page exists through the
// onboarding checklist, the inbox (and its badge) or the search owner picker.
// The browser session on the same account keeps all of them.

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

let cookie: string;
let token: string;
let userId: string;
let member: Member;
let peer: { userId: string; member: Member };
let memId: string;
let normalId: string;

const ID_RE = (id: string) => new RegExp(id);

beforeAll(async () => {
  const l = await login(`disc-${tag}@x.com`);
  cookie = l.cookie;
  userId = l.userId;
  member = (await getUser(E, userId)) as Member;
  token = (await createPat(env, userId, "disc")).token;
  const p = await login(`disc-peer-${tag}@x.com`);
  peer = { userId: p.userId, member: (await getUser(E, p.userId)) as Member };
  // Memory is the first real page on the account.
  const root = await createSealedFolder(E, userId, null, "Memory");
  const mem = await createSealedPage(E, member, root.id, {
    title: `Memory page ${tag}`,
    format: "markdown",
    content: "private rules",
    comments: "everyone",
  } as never);
  memId = mem.id;
  normalId = (
    await publish(
      E,
      member,
      {
        title: `Ordinary page ${tag}`,
        format: "markdown",
        content: "hello",
        visibility: "private",
      } as never,
      null,
    )
  ).id;
  // Pin the order directly: Memory is the first page on the account.
  await E.DB.prepare("update artifacts set created_at = 1 where id = ?")
    .bind(memId)
    .run();
  await E.DB.prepare("update artifacts set created_at = 2 where id = ?")
    .bind(normalId)
    .run();
});

const OPTS = [
  { id: "a", label: "A" },
  { id: "b", label: "B" },
];
const askOwner = (id: string, question: string) =>
  addThread(
    E,
    { id, format: "markdown", currentVersion: 1 } as never,
    { kind: "user", id: peer.userId } as CommentWho,
    { userId: peer.userId, short: null, moderator: true },
    {
      anchor: { kind: "note" },
      body: "Which?",
      ask: { question, options: OPTS, to: [{ key: userId }] },
    },
    { moderator: true },
  );
const note = (
  artifactId: string,
  level: "needs_you" | "update",
  kind: string,
  at: number,
) =>
  E.DB.prepare(
    `insert into inbox_items (id, user_id, kind, level, key, artifact_id, actor, excerpt, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      newId(),
      userId,
      kind,
      level,
      `${kind}:${newId()}`,
      artifactId,
      JSON.stringify({ kind: "user", ref: peer.userId }),
      `excerpt ${tag}`,
      at,
    )
    .run();

describe("onboarding", () => {
  const read = async (auth: string) => {
    const r = await api(app, R.onboarding, auth);
    expect(r.status).toBe(200);
    return OnboardingSchema.parse(await r.json());
  };
  it("the token's checklist names the ordinary page, not Memory; the session's names Memory", async () => {
    const viaToken = await read(token);
    expect(viaToken.hasArtifacts).toBe(true);
    expect(viaToken.firstArtifact?.id).toBe(normalId);
    const viaSession = await read(cookie);
    expect(viaSession.firstArtifact?.id).toBe(memId);
  });

  it.each(["0", "1"])(
    "the Library excludes Memory on reads and saves, preserving session and token defaults (HOSTED=%s)",
    async (HOSTED) => {
      const e = { ...env, HOSTED };
      const library = `${R.onboarding}?excludeMemory=true`;
      for (const init of [{}, { method: "PUT", body: { dismissed: false } }]) {
        const response = await api(app, library, cookie, init, e);
        expect(response.status).toBe(200);
        const state = OnboardingSchema.parse(await response.json());
        expect(state.hasArtifacts).toBe(true);
        expect(state.firstArtifact?.id).toBe(normalId);
      }
      const session = await api(app, R.onboarding, cookie, {}, e);
      expect(
        OnboardingSchema.parse(await session.json()).firstArtifact?.id,
      ).toBe(memId);
      const tokenRead = await api(
        app,
        `${R.onboarding}?excludeMemory=false`,
        token,
        {},
        e,
      );
      expect(
        OnboardingSchema.parse(await tokenRead.json()).firstArtifact?.id,
      ).toBe(normalId);
    },
  );

  it("with only Memory on the account the token sees no page at all", async () => {
    const l = await login(`disc-solo-${tag}@x.com`);
    const m = (await getUser(E, l.userId)) as Member;
    const t = (await createPat(env, l.userId, "solo")).token;
    const root = await createSealedFolder(E, l.userId, null, "Memory");
    const mem = await createSealedPage(E, m, root.id, {
      title: "Solo memory",
      format: "markdown",
      content: "x",
      comments: "everyone",
    } as never);
    const viaToken = await read(t);
    expect(viaToken.hasArtifacts).toBe(false);
    expect(viaToken.firstArtifact).toBeNull();
    const viaSession = await read(l.cookie);
    expect(viaSession.hasArtifacts).toBe(true);
    expect(viaSession.firstArtifact?.id).toBe(mem.id);
    const library = await api(
      app,
      `${R.onboarding}?excludeMemory=true`,
      l.cookie,
    );
    expect(OnboardingSchema.parse(await library.json())).toMatchObject({
      hasArtifacts: false,
      firstArtifact: null,
    });
  });

  it("a first comment on Memory names no page to the token", async () => {
    const l = await login(`disc-fc-${tag}@x.com`);
    const m = (await getUser(E, l.userId)) as Member;
    const t = (await createPat(env, l.userId, "fc")).token;
    const root = await createSealedFolder(E, l.userId, null, "Memory");
    const mem = await createSealedPage(E, m, root.id, {
      title: "Commented memory",
      format: "markdown",
      content: "x",
      comments: "everyone",
    } as never);
    const c = await api(app, R.comments(mem.id), l.cookie, {
      method: "POST",
      body: { body: "my first comment", anchor: { kind: "note" } },
    });
    expect(c.status).toBe(201);
    const viaToken = await read(t);
    expect(viaToken.firstComment).toEqual({
      artifactId: "",
      title: "a page",
    });
    expect(JSON.stringify(viaToken)).not.toMatch(ID_RE(mem.id));
    const viaSession = await read(l.cookie);
    expect(viaSession.firstComment?.artifactId).toBe(mem.id);
  });
});

describe("inbox", () => {
  it("the token's inbox and badge leave out Memory rows; the session's keep them", async () => {
    await askOwner(memId, `Sealed question ${tag}`);
    await askOwner(normalId, `Ordinary question ${tag}`);
    await note(memId, "update", "comment", Date.now());
    await note(normalId, "update", "comment", Date.now() - 1);
    await note(memId, "needs_you", "mention", Date.now());
    await note(normalId, "needs_you", "mention", Date.now() - 1);
    const get = async (auth: string) => {
      const r = await api(app, R.meInbox, auth);
      expect(r.status).toBe(200);
      return (await r.json()) as Inbox;
    };
    const pagesOf = (i: Inbox) =>
      [...i.needsYou, ...i.updates].map((x) => x.artifact?.id);
    const viaToken = await get(token);
    expect(pagesOf(viaToken)).toContain(normalId);
    expect(pagesOf(viaToken)).not.toContain(memId);
    expect(JSON.stringify(viaToken)).not.toContain("Sealed question");
    expect(viaToken.needsYou.map((i) => i.kind)).toEqual(["ask"]);
    expect(viaToken.updates.map((i) => i.kind).sort()).toEqual([
      "comment",
      "mention",
    ]);
    const viaSession = await get(cookie);
    expect(pagesOf(viaSession)).toContain(memId);
    expect(pagesOf(viaSession)).toContain(normalId);
    // The badge on /me counts the same rows.
    const meOf = async (auth: string) =>
      ((await (await api(app, R.me, auth)).json()) as Me).inbox;
    expect(await meOf(token)).toMatchObject({ needsYou: 1, unreadUpdates: 2 });
    expect(await meOf(cookie)).toMatchObject({ needsYou: 2, unreadUpdates: 4 });
  });
});

describe("search owner picker", () => {
  it("an owner known only by a Memory page is not offered to the token", async () => {
    const l = await login(`disc-own-${tag}@x.com`);
    const m = (await getUser(E, l.userId)) as Member;
    await E.DB.prepare("update users set handle=? where id=?")
      .bind(`mem${tag}`, l.userId)
      .run();
    const root = await createSealedFolder(E, l.userId, null, "Memory");
    await createSealedPage(E, m, root.id, {
      title: "Only memory",
      format: "markdown",
      content: "x",
      comments: "everyone",
    } as never);
    const t = (await createPat(env, l.userId, "own")).token;
    const owners = async (auth: string) => {
      const r = await api(
        app,
        `${R.searchOwners}?q=${encodeURIComponent(`@mem${tag}`)}`,
        auth,
      );
      expect(r.status).toBe(200);
      return ((await r.json()) as { items: { id: string }[] }).items.map(
        (p) => p.id,
      );
    };
    expect(await owners(t)).toEqual([]);
    expect(await owners(l.cookie)).toEqual([l.userId]);
  });
});
