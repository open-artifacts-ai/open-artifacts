// #5256 Slice 1: real-time Live Presentation room & API.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type ArtifactEvent,
  ArtifactEventSchema,
  EVENTS_GONE_CLOSE,
  LIVE_PRESENTATION_IDLE_MS,
  LivePresentationResponseSchema,
  type Member,
  newId,
  R,
  SLIDES_MANIFEST_PATH,
  type SlidesManifest,
  VIEWER_PRESENCE_FLAG,
} from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import type { FlagSnapshot } from "../src/flags/evaluator.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import { appOrigin } from "../src/http/errors.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import {
  LIVE_PRESENT_STATE_KEY,
  LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS,
} from "../src/runtime/live-presentation.js";
import { VIEWER_TAG } from "../src/runtime/viewer-presence.js";
import { publish } from "../src/services/artifacts.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { fetchAndWait, login } from "./helpers.js";

const app = createApp();

const FLAG_ON_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
} as Env;

const HOSTED_FLAG_ON_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  HOSTED: "1",
} as Env;

const BASE_DECK_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Live Deck</title></head>
<body>
<div class="os-stage">
<div class="os-page" data-idx="0"><main data-slide-id="intro"><h1>Intro</h1></main></div>
<div class="os-page" data-idx="1" hidden><main data-slide-id="demo"><h1>Demo</h1></main></div>
</div>
</body>
</html>`;

const BASE_MANIFEST: SlidesManifest = {
  schemaVersion: 1,
  assets: [],
  slides: [
    { id: "intro", title: "Intro", text: "Welcome", alt: [] },
    { id: "demo", title: "Demo", text: "Walkthrough", alt: [] },
  ],
};

const SECRET_NOTE = "TOP_SECRET_SPEAKER_NOTE_DO_NOT_LEAK_5256";

type U = { cookie: string; userId: string; member: Member; email: string };
type DoStub = DurableObjectStub<ArtifactRuntime>;

let ipSeq = 0;
const nextIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;

type Sock = {
  ws: WebSocket;
  frames: ArtifactEvent[];
  next: () => Promise<ArtifactEvent>;
  closed: Promise<number>;
};

function wrap(ws: WebSocket): Sock {
  const frames: ArtifactEvent[] = [];
  const waiters: ((f: ArtifactEvent) => void)[] = [];
  let read = 0;
  ws.addEventListener("message", (e) => {
    const f = ArtifactEventSchema.parse(JSON.parse(String(e.data)));
    frames.push(f);
    waiters.shift()?.(f);
  });
  const closed = new Promise<number>((res) =>
    ws.addEventListener("close", (e) => res((e as CloseEvent).code)),
  );
  ws.accept();
  return {
    ws,
    frames,
    closed,
    next: () => {
      const i = read++;
      const f = frames[i];
      if (f) return Promise.resolve(f);
      return new Promise((res) => waiters.push(res));
    },
  };
}

function doStub(targetEnv: Env, artifactId: string): DoStub {
  return runtimeStub(targetEnv, artifactId) as unknown as DoStub;
}

function inDo<R>(
  stub: DoStub,
  fn: (instance: ArtifactRuntime, state: DurableObjectState) => R | Promise<R>,
): Promise<R> {
  return runInDurableObject(stub, (instance, state) =>
    fn(instance as ArtifactRuntime, state),
  );
}

function postPresent(
  targetEnv: Env,
  artifactId: string,
  auth: string | null,
  body: unknown,
) {
  const headers = new Headers({ "content-type": "application/json" });
  if (auth) {
    if (auth.startsWith("oa_pat_") || auth.startsWith("Bearer ")) {
      headers.set(
        "authorization",
        auth.startsWith("Bearer ") ? auth : `Bearer ${auth}`,
      );
    } else {
      headers.set("cookie", auth);
      headers.set("x-oa-request", "1");
    }
  }
  return fetchAndWait(
    app,
    new Request(`http://app.localhost${R.presentation(artifactId)}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
    targetEnv,
  );
}

async function openEvents(
  targetEnv: Env,
  artifactId: string,
  user: U | null,
  extraHeaders: Record<string, string> = {},
): Promise<Sock> {
  const headers: Record<string, string> = {
    upgrade: "websocket",
    origin: appOrigin(targetEnv),
    ...(user ? { cookie: user.cookie } : { "cf-connecting-ip": nextIp() }),
    ...extraHeaders,
  };
  const res = await fetchAndWait(
    app,
    new Request(`http://app.localhost${R.events(artifactId)}`, { headers }),
    targetEnv,
  );
  expect(res.status).toBe(101);
  if (!res.webSocket) throw new Error("expected webSocket");
  return wrap(res.webSocket);
}

async function openDataSubscribe(
  targetEnv: Env,
  artifactId: string,
  user: U,
  collection = "items",
): Promise<WebSocket> {
  const res = await fetchAndWait(
    app,
    new Request(
      `http://app.localhost${R.dataSubscribe(artifactId, collection)}`,
      {
        headers: {
          upgrade: "websocket",
          origin: appOrigin(targetEnv),
          cookie: user.cookie,
        },
      },
    ),
    targetEnv,
  );
  expect(res.status).toBe(101);
  if (!res.webSocket) throw new Error("expected webSocket");
  res.webSocket.accept();
  return res.webSocket;
}

describe("Live Presentation room & API (#5256 Slice 1)", () => {
  const tag = newId()
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase()
    .slice(0, 8);

  let owner: U;
  let editor: U;
  let viewer: U;
  let stranger: U;
  let guest: U;
  let ownerReadOnlyPat: string;

  async function mkUser(
    prefix: string,
    role: Member["role"],
    displayName?: string,
  ): Promise<U> {
    const email = `${prefix}-${tag}@x.com`;
    const l = await login(email, role);
    if (displayName !== undefined) {
      await env.DB.prepare("update users set display_name = ? where id = ?")
        .bind(displayName, l.userId)
        .run();
    }
    const member = await getUser(env, l.userId);
    if (!member) throw new Error("missing user");
    return { ...l, member, email };
  }

  async function publishDeck(
    visibility: "private" | "team" | "public" = "private",
    capabilities: { db?: boolean } = {},
  ): Promise<string> {
    const created = await publish(
      FLAG_ON_ENV,
      owner.member,
      {
        title: `Live Deck ${tag}`,
        format: "slides",
        entry: "deck.html",
        visibility,
        ...(capabilities.db ? { capabilities: { db: true } } : {}),
        files: {
          "deck.html": BASE_DECK_HTML,
          [SLIDES_MANIFEST_PATH]: JSON.stringify(BASE_MANIFEST),
        },
        presenterNotes: {
          intro: SECRET_NOTE,
        },
      } as never,
      null,
      undefined,
      "create",
    );
    return created.id;
  }

  async function publishHtml(): Promise<string> {
    const created = await publish(
      FLAG_ON_ENV,
      owner.member,
      {
        title: `Not Slides ${tag}`,
        format: "html",
        content: "<p>hello</p>",
        visibility: "private",
      } as never,
      null,
      undefined,
      "create",
    );
    return created.id;
  }

  beforeAll(async () => {
    owner = await mkUser("lp-owner", "owner", "Alice Presenter");
    editor = await mkUser("lp-editor", "member", "Bob Remote");
    viewer = await mkUser("lp-viewer", "member", "Carol Viewer");
    stranger = await mkUser("lp-stranger", "member", "Dan Stranger");
    guest = await mkUser("lp-guest", "guest", "Eve Guest");
    const pat = await createPat(FLAG_ON_ENV, owner.userId, "lp-ro", "read");
    ownerReadOnlyPat = pat.token;
  });

  it("enforces can.edit authz, rejects non-slides and invalid payloads, and never leaks presenterNotes", async () => {
    const id = await publishDeck("private");
    const htmlId = await publishHtml();

    await putShare(FLAG_ON_ENV, owner.member, id, {
      email: editor.email,
      role: "editor",
    });
    await putShare(FLAG_ON_ENV, owner.member, id, {
      email: viewer.email,
      role: "viewer",
    });
    await putShare(FLAG_ON_ENV, owner.member, id, {
      email: guest.email,
      role: "viewer",
    });

    expect(
      (await postPresent(FLAG_ON_ENV, id, null, { action: "start" })).status,
    ).toBe(401);
    expect(
      (await postPresent(FLAG_ON_ENV, id, stranger.cookie, { action: "start" }))
        .status,
    ).toBe(404);
    expect(
      (await postPresent(FLAG_ON_ENV, id, viewer.cookie, { action: "start" }))
        .status,
    ).toBe(403);
    const guestRes = await postPresent(FLAG_ON_ENV, id, guest.cookie, {
      action: "start",
    });
    expect([403, 404]).toContain(guestRes.status);
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, ownerReadOnlyPat, {
          action: "start",
        })
      ).status,
    ).toBe(403);

    const nonSlidesRes = await postPresent(FLAG_ON_ENV, htmlId, owner.cookie, {
      action: "start",
    });
    expect(nonSlidesRes.status).toBe(400);
    expect(
      (await nonSlidesRes.json()) as { error: { code: string } },
    ).toMatchObject({ error: { code: "unsupported_format" } });

    expect(
      (
        await postPresent(FLAG_ON_ENV, id, owner.cookie, {
          action: "sync",
          sessionId: "missing",
          expectedVersion: 1,
          index: 0,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, owner.cookie, {
          action: "heartbeat",
          sessionId: "missing",
          expectedVersion: 1,
        })
      ).status,
    ).toBe(409);

    const emptyEnd = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "end",
    });
    expect(emptyEnd.status).toBe(200);
    expect(LivePresentationResponseSchema.parse(await emptyEnd.json())).toEqual(
      { presentation: null },
    );

    for (const bad of [
      { action: "start", index: 0, presenterNotes: { intro: "leak" } },
      { action: "start", index: -1 },
      { action: "start", index: 250 },
      { action: "start", index: 0, step: -1 },
      { action: "start", index: 0, blank: "yes" },
      { action: "sync", index: 0 }, // missing sessionId & expectedVersion
      { action: "heartbeat" }, // missing sessionId & expectedVersion
      { action: "bogus" },
    ]) {
      expect(
        (await postPresent(FLAG_ON_ENV, id, owner.cookie, bad)).status,
      ).toBe(400);
    }

    const startRes = await postPresent(HOSTED_FLAG_ON_ENV, id, owner.cookie, {
      action: "start",
      index: 0,
      step: 1,
      blank: false,
    });
    expect(startRes.status).toBe(200);
    const startText = await startRes.text();
    expect(startText).not.toContain(SECRET_NOTE);
    expect(startText).not.toContain("presenterNotes");
    const started = LivePresentationResponseSchema.parse(
      JSON.parse(startText),
    ).presentation;
    expect(started).toMatchObject({
      active: true,
      presenterUserId: owner.userId,
      presenterName: "Alice Presenter",
      version: 1,
      index: 0,
      step: 1,
      blank: false,
      viewerCount: 0,
    });
    if (!started) throw new Error("expected started presentation");

    // Stale/unauthorized editor sync before handoff -> 409
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, editor.cookie, {
          action: "sync",
          sessionId: started.sessionId,
          expectedVersion: started.version,
          index: 1,
        })
      ).status,
    ).toBe(409);

    // Explicit start/takeover by editor succeeds and bumps version
    const takeoverRes = await postPresent(FLAG_ON_ENV, id, editor.cookie, {
      action: "start",
      index: 1,
      step: 0,
      blank: true,
    });
    expect(takeoverRes.status).toBe(200);
    const takenOver = LivePresentationResponseSchema.parse(
      await takeoverRes.json(),
    ).presentation;
    expect(takenOver).toMatchObject({
      active: true,
      sessionId: started.sessionId,
      presenterUserId: editor.userId,
      presenterName: "Bob Remote",
      version: 2,
      index: 1,
      step: 0,
      blank: true,
    });
  });

  it("projects presenterUserId only to named viewers, aligns viewerCount to admitted sockets, and coalesces burst updates", async () => {
    const id = await publishDeck("public", { db: true });

    const t0 = Date.now() + 60_000;
    await inDo(doStub(FLAG_ON_ENV, id), async (instance) => {
      instance.now = () => t0;
    });

    // Embed socket MUST be excluded from live presentation frames and viewerCount.
    const embedSock = await openEvents(FLAG_ON_ENV, id, null, {
      "x-oa-embed": "1",
    });
    expect((await embedSock.next()).type).toBe("hello");

    const signedInSock = await openEvents(FLAG_ON_ENV, id, viewer);
    expect((await signedInSock.next()).type).toBe("hello");

    const anonSock = await openEvents(FLAG_ON_ENV, id, null);
    expect((await anonSock.next()).type).toBe("hello");

    // Non-/events socket (data-subscribe) must NOT be counted in viewerCount.
    const dataSock = await openDataSubscribe(FLAG_ON_ENV, id, viewer);

    const startRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "start",
      index: 0,
      step: 0,
      blank: false,
    });
    const started = LivePresentationResponseSchema.parse(
      await startRes.json(),
    ).presentation;
    if (!started) throw new Error("expected started");
    expect(started.viewerCount).toBe(2);

    // Named viewer receives presenterUserId; anonymous viewer does NOT.
    const f1 = await signedInSock.next();
    const a1 = await anonSock.next();
    expect(f1).toEqual({ type: "live_presentation", presentation: started });
    expect(a1.type).toBe("live_presentation");
    if (a1.type === "live_presentation") {
      expect(a1.presentation.presenterUserId).toBeUndefined();
      expect(a1.presentation.presenterName).toBe("Alice Presenter");
      expect(a1.presentation.viewerCount).toBe(2);
    }
    expect(JSON.stringify(f1)).not.toContain(SECRET_NOTE);
    expect(JSON.stringify(a1)).not.toContain(owner.userId);

    // Sync update
    const syncRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "sync",
      sessionId: started.sessionId,
      expectedVersion: started.version,
      index: 1,
      step: 3,
      blank: true,
    });
    const synced = LivePresentationResponseSchema.parse(
      await syncRes.json(),
    ).presentation;
    if (!synced) throw new Error("expected synced");
    expect(await signedInSock.next()).toEqual({
      type: "live_presentation",
      presentation: synced,
    });
    const a2 = await anonSock.next();
    expect(a2).toEqual({
      type: "live_presentation",
      presentation: {
        active: true,
        sessionId: synced.sessionId,
        presenterName: synced.presenterName,
        version: synced.version,
        index: synced.index,
        step: synced.step,
        blank: synced.blank,
        startedAt: synced.startedAt,
        updatedAt: synced.updatedAt,
        viewerCount: 2,
      },
    });

    // Late joiner inside the 1s coalesce window gets its snapshot immediately,
    // while existing viewers receive the coalesced count when the alarm flushes.
    await inDo(doStub(FLAG_ON_ENV, id), async (instance) => {
      instance.now = () => t0 + 100;
    });
    const lateSock = await openEvents(FLAG_ON_ENV, id, null);
    expect((await lateSock.next()).type).toBe("hello");
    const lateSnap = await lateSock.next();
    expect(lateSnap).toEqual({
      type: "live_presentation",
      presentation: {
        active: true,
        sessionId: synced.sessionId,
        presenterName: synced.presenterName,
        version: synced.version,
        index: synced.index,
        step: synced.step,
        blank: synced.blank,
        startedAt: synced.startedAt,
        updatedAt: synced.updatedAt,
        viewerCount: 3,
      },
    });
    // Still coalesced (not yet pushed to existing viewers inside 1s window)
    expect(
      signedInSock.frames.filter(
        (f) =>
          f.type === "live_presentation" && f.presentation.viewerCount === 3,
      ),
    ).toHaveLength(0);

    // Advance past coalesce window and fire alarm -> single flushed update
    // (only to sockets whose per-socket lpVc is stale; lateSock already got 3).
    await inDo(doStub(FLAG_ON_ENV, id), async (instance) => {
      instance.now = () => t0 + LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS;
      await instance.alarm();
    });
    expect(await signedInSock.next()).toEqual({
      type: "live_presentation",
      presentation: { ...synced, viewerCount: 3 },
    });
    expect(await anonSock.next()).toMatchObject({
      type: "live_presentation",
      presentation: { viewerCount: 3 },
    });
    expect(
      lateSock.frames.filter((f) => f.type === "live_presentation"),
    ).toHaveLength(1);

    // Access revocation closes revoked viewer socket; advance past coalesce window -> viewerCount 2.
    await inDo(doStub(FLAG_ON_ENV, id), async (instance) => {
      instance.now = () => t0 + 2 * LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS;
    });
    const closed = await runtimeStub(FLAG_ON_ENV, id).closeActor(
      `u:${viewer.userId}`,
      "share revoked",
    );
    expect(closed).toBeGreaterThanOrEqual(1);
    expect((await signedInSock.next()).type).toBe("gone");
    expect(await signedInSock.closed).toBe(EVENTS_GONE_CLOSE);
    expect(await anonSock.next()).toMatchObject({
      type: "live_presentation",
      presentation: { viewerCount: 2 },
    });
    expect(await lateSock.next()).toMatchObject({
      type: "live_presentation",
      presentation: { viewerCount: 2 },
    });

    // Embed socket never received any live_presentation frame at all.
    expect(
      embedSock.frames.filter((f) => f.type === "live_presentation"),
    ).toEqual([]);

    // End broadcasts inactive frame (Bob took over? No, Alice owns it; anonymous omits presenterUserId).
    const endRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "end",
      sessionId: started.sessionId,
    });
    const ended = LivePresentationResponseSchema.parse(
      await endRes.json(),
    ).presentation;
    expect(ended).toMatchObject({
      active: false,
      sessionId: started.sessionId,
      version: 3,
      blank: false,
      viewerCount: 2,
    });
    const anonEnd = await anonSock.next();
    expect(anonEnd.type).toBe("live_presentation");
    if (anonEnd.type === "live_presentation") {
      expect(anonEnd.presentation.active).toBe(false);
      expect(anonEnd.presentation.presenterUserId).toBeUndefined();
    }

    embedSock.ws.close(1000);
    anonSock.ws.close(1000);
    lateSock.ws.close(1000);
    dataSock.close(1000);
  });

  it("prevents stale sync/heartbeat/end from reclaiming presenter control or refreshing replacement sessions (409)", async () => {
    const id = await publishDeck("team");
    await putShare(FLAG_ON_ENV, owner.member, id, {
      email: editor.email,
      role: "editor",
    });

    const t0 = Date.now() + 60_000;
    const stub = doStub(FLAG_ON_ENV, id);
    await inDo(stub, async (instance) => {
      instance.now = () => t0;
    });

    const audience = await openEvents(FLAG_ON_ENV, id, viewer);
    expect((await audience.next()).type).toBe("hello");

    const startRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "start",
      index: 0,
      step: 0,
      blank: false,
    });
    const s1 = LivePresentationResponseSchema.parse(
      await startRes.json(),
    ).presentation;
    if (!s1) throw new Error("expected s1");
    expect(await audience.next()).toEqual({
      type: "live_presentation",
      presentation: s1,
    });

    // Simulate DO hibernation: drop cached in-memory room instance.
    await runInDurableObject(stub, async (instance) => {
      (
        instance as unknown as { livePresentationRoomState: unknown }
      ).livePresentationRoomState = null;
    });

    // Hand off presenter control to Bob (version bumps to 2).
    const handoffRes = await postPresent(FLAG_ON_ENV, id, editor.cookie, {
      action: "start",
      index: 1,
      step: 1,
      blank: false,
    });
    const s1Bob = LivePresentationResponseSchema.parse(
      await handoffRes.json(),
    ).presentation;
    if (!s1Bob) throw new Error("expected s1Bob");
    expect(s1Bob).toMatchObject({
      sessionId: s1.sessionId,
      startedAt: s1.startedAt,
      presenterUserId: editor.userId,
      version: 2,
    });
    expect(await audience.next()).toEqual({
      type: "live_presentation",
      presentation: s1Bob,
    });

    // Alice's stale sync / heartbeat using old version MUST be rejected with 409.
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, owner.cookie, {
          action: "sync",
          sessionId: s1.sessionId,
          expectedVersion: s1.version,
          index: 0,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, owner.cookie, {
          action: "heartbeat",
          sessionId: s1.sessionId,
          expectedVersion: s1.version,
        })
      ).status,
    ).toBe(409);

    // Alice cannot even send sync/heartbeat with version 2 because Bob owns it.
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, owner.cookie, {
          action: "sync",
          sessionId: s1Bob.sessionId,
          expectedVersion: s1Bob.version,
          index: 0,
        })
      ).status,
    ).toBe(409);

    // Alice's stale end MUST return 409 (neither sessionId-only nor omitting sessionId nor old version kills Bob's session).
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, owner.cookie, {
          action: "end",
          sessionId: s1.sessionId,
        })
      ).status,
    ).toBe(409);
    expect(
      (await postPresent(FLAG_ON_ENV, id, owner.cookie, { action: "end" }))
        .status,
    ).toBe(409);
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, owner.cookie, {
          action: "end",
          sessionId: s1.sessionId,
          expectedVersion: s1.version,
        })
      ).status,
    ).toBe(409);

    // Advance past idle expiry -> Bob starts a brand-new replacement session (s2).
    await inDo(stub, async (instance) => {
      instance.now = () => t0 + LIVE_PRESENTATION_IDLE_MS + 10_000;
    });
    const s2Res = await postPresent(FLAG_ON_ENV, id, editor.cookie, {
      action: "start",
      index: 0,
      step: 0,
      blank: false,
    });
    const s2 = LivePresentationResponseSchema.parse(
      await s2Res.json(),
    ).presentation;
    if (!s2) throw new Error("expected s2");
    expect(s2.sessionId).not.toBe(s1.sessionId);

    // Stale heartbeat / sync / end (even force: true) referencing s1 MUST fail with 409 and leave s2 untouched.
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, editor.cookie, {
          action: "heartbeat",
          sessionId: s1.sessionId,
          expectedVersion: s1Bob.version,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, editor.cookie, {
          action: "end",
          sessionId: s1.sessionId,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, editor.cookie, {
          action: "end",
          sessionId: s1.sessionId,
          force: true,
        })
      ).status,
    ).toBe(409);

    const stillS2 = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.kv.get<{ sessionId: string }>(LIVE_PRESENT_STATE_KEY),
    );
    expect(stillS2?.sessionId).toBe(s2.sessionId);

    // Explicit force: true with matching sessionId lets an authorized editor end cleanly.
    const forceEnd = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "end",
      sessionId: s2.sessionId,
      force: true,
    });
    expect(forceEnd.status).toBe(200);
    expect(
      LivePresentationResponseSchema.parse(await forceEnd.json()).presentation
        ?.active,
    ).toBe(false);

    audience.ws.close(1000);
  });

  it("re-arms expiry when a viewer connects to an active session whose earlier alarm was dropped", async () => {
    const id = await publishDeck("team");
    const t0 = Date.now() + 60_000;
    const stub = doStub(FLAG_ON_ENV, id);
    await inDo(stub, async (instance) => {
      instance.now = () => t0;
    });

    const startRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "start",
      index: 0,
    });
    expect(startRes.status).toBe(200);

    await inDo(stub, async (instance, state) => {
      state.storage.sql.exec("delete from index_job");
      await state.storage.deleteAlarm();
      instance.now = () => t0 + 60_000;
    });
    const reconnected = await openEvents(FLAG_ON_ENV, id, stranger);
    expect((await reconnected.next()).type).toBe("hello");
    expect((await reconnected.next()).type).toBe("live_presentation");
    const rearmed = await inDo(stub, async (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(rearmed).not.toBeNull();
    expect(rearmed).toBeLessThanOrEqual(t0 + LIVE_PRESENTATION_IDLE_MS);

    reconnected.ws.close(1000);
  });

  it("ignores unadmitted sockets during async revocation checks (no broadcast, not counted)", async () => {
    const id = await publishDeck("public");

    const stub = doStub(FLAG_ON_ENV, id);
    const startRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "start",
      index: 0,
    });
    const started = LivePresentationResponseSchema.parse(
      await startRes.json(),
    ).presentation;
    expect(started?.viewerCount).toBe(0);

    // Directly check LivePresentationRoom with a socket that has the tag
    // but has NOT completed admission (no `meta.lp = true`).
    await inDo(stub, async (instance, state) => {
      const pair = new WebSocketPair();
      state.acceptWebSocket(pair[1], ["~ev", "~ev:u", "~ev:named", "~ev:lp"]);
      pair[1].serializeAttachment({ t: instance.now(), named: true });
      const received: string[] = [];
      pair[0].accept();
      pair[0].addEventListener("message", (e) => received.push(String(e.data)));

      const res = await instance.livePresentationAction(
        {
          action: "sync",
          sessionId: started?.sessionId ?? "",
          expectedVersion: started?.version ?? 1,
          index: 1,
          step: 0,
          blank: false,
        },
        { userId: owner.userId, name: "Alice Presenter" },
      );
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.presentation?.viewerCount).toBe(0);
      expect(received).toEqual([]);
      pair[0].close(1000);
    });
  });

  it("preserves live presentation alarm in syncWords() with 0 sockets and filters Infinity in importMigrationSnapshot()", async () => {
    const id = await publishDeck("team");

    const t0 = Date.now() + 60_000;
    const stub = doStub(FLAG_ON_ENV, id);
    await inDo(stub, async (instance, state) => {
      // Clear any publish-enqueued index job so the only pending alarm is live presentation.
      state.storage.sql.exec("delete from index_job");
      await state.storage.deleteAlarm();
      instance.now = () => t0;
      const start = await instance.livePresentationAction(
        { action: "start", index: 0, step: 0, blank: false },
        { userId: owner.userId, name: "Alice Presenter" },
      );
      expect(start.ok).toBe(true);
      const before = await state.storage.getAlarm();
      expect(before).toBe(t0 + LIVE_PRESENTATION_IDLE_MS);
      expect(state.getWebSockets().length).toBe(0);

      // syncWords() with 0 connected sockets MUST keep the expiry alarm.
      await (
        instance as unknown as {
          syncWords: (limit: number) => Promise<void>;
        }
      ).syncWords(1);
      expect(await state.storage.getAlarm()).toBe(
        t0 + LIVE_PRESENTATION_IDLE_MS,
      );
    });

    // Empty snapshot import must NOT pass Infinity to setAlarm.
    const freshId = await publishDeck("private");
    const freshStub = doStub(FLAG_ON_ENV, freshId);
    await inDo(freshStub, async (instance, state) => {
      state.storage.sql.exec("delete from index_job");
      const snap = await instance.exportMigrationSnapshot();
      await state.storage.deleteAlarm();
      await instance.importMigrationSnapshot(snap);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("lazily expires stale sessions on connect without sending stale frame to joiner and never leaks emails", async () => {
    const noName = await mkUser("lp-noname", "member");
    await env.DB.prepare("update users set display_name = null where id = ?")
      .bind(noName.userId)
      .run();
    const id = await publishDeck("team");
    await putShare(FLAG_ON_ENV, owner.member, id, {
      email: noName.email,
      role: "editor",
    });

    const t0 = Date.now() + 60_000;
    const stub = doStub(FLAG_ON_ENV, id);
    await inDo(stub, async (instance) => {
      instance.now = () => t0;
    });

    const startRes = await postPresent(FLAG_ON_ENV, id, noName.cookie, {
      action: "start",
      index: 0,
    });
    expect(startRes.status).toBe(200);
    const body = LivePresentationResponseSchema.parse(await startRes.json());
    expect(body.presentation?.presenterName).toBe("Presenter");
    expect(body.presentation?.presenterName).not.toContain("@");

    await inDo(stub, async (instance) => {
      instance.now = () => t0 + LIVE_PRESENTATION_IDLE_MS + 1;
    });
    const lateSock = await openEvents(FLAG_ON_ENV, id, viewer);
    expect((await lateSock.next()).type).toBe("hello");

    const cleared = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.kv.get(LIVE_PRESENT_STATE_KEY),
    );
    expect(cleared).toBeUndefined();
    expect(
      lateSock.frames.filter((f) => f.type === "live_presentation"),
    ).toEqual([]);

    lateSock.ws.close(1000);
  });

  it("flushes coalesced viewerCount when A sees 1, B sees 2, then A leaves inside coalesce window", async () => {
    const id = await publishDeck("public");
    const stub = doStub(FLAG_ON_ENV, id);
    const t0 = Date.now() + 60_000;
    await inDo(stub, async (instance) => {
      instance.now = () => t0;
    });

    await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "start",
      index: 0,
    });

    // A joins at t0 and sees 1.
    const sockA = await openEvents(FLAG_ON_ENV, id, viewer);
    expect((await sockA.next()).type).toBe("hello");
    expect(await sockA.next()).toMatchObject({
      type: "live_presentation",
      presentation: { viewerCount: 1 },
    });

    // B joins at t0 + 100ms and sees 2.
    await inDo(stub, async (instance) => {
      instance.now = () => t0 + 100;
    });
    const sockB = await openEvents(FLAG_ON_ENV, id, stranger);
    expect((await sockB.next()).type).toBe("hello");
    expect(await sockB.next()).toMatchObject({
      type: "live_presentation",
      presentation: { viewerCount: 2 },
    });

    // A leaves at t0 + 200ms (count returns to 1 inside coalescing window).
    await inDo(stub, async (instance) => {
      instance.now = () => t0 + 200;
    });
    await runtimeStub(FLAG_ON_ENV, id).closeActor(`u:${viewer.userId}`, "left");
    expect((await sockA.next()).type).toBe("gone");

    // When coalescing window flushes, B MUST receive viewerCount: 1 (not stuck at 2).
    await inDo(stub, async (instance) => {
      instance.now = () => t0 + LIVE_PRESENT_VIEWER_COUNT_COALESCE_MS;
      await instance.alarm();
    });
    expect(await sockB.next()).toMatchObject({
      type: "live_presentation",
      presentation: { viewerCount: 1 },
    });

    sockB.ws.close(1000);
  });

  it("extends expiry via valid heartbeat without broadcasting and auto-expires after 5 idle minutes", async () => {
    const id = await publishDeck("team");
    const stub = doStub(FLAG_ON_ENV, id);
    const t0 = Date.now() + 60_000;
    await inDo(stub, async (instance) => {
      instance.now = () => t0;
      instance.indexer = async () => {};
    });

    const audience = await openEvents(FLAG_ON_ENV, id, viewer);
    expect((await audience.next()).type).toBe("hello");

    const startRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "start",
      index: 0,
      step: 0,
      blank: false,
    });
    expect(startRes.status).toBe(200);
    const started = LivePresentationResponseSchema.parse(
      await startRes.json(),
    ).presentation;
    if (!started) throw new Error("expected started");
    expect(await audience.next()).toEqual({
      type: "live_presentation",
      presentation: started,
    });

    // Heartbeat at +2 min refreshes updatedAt without broadcasting or bumping version.
    const tHeartbeat = t0 + 2 * 60 * 1000;
    await inDo(stub, async (instance) => {
      instance.now = () => tHeartbeat;
    });
    const hbRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "heartbeat",
      sessionId: started.sessionId,
      expectedVersion: started.version,
    });
    expect(hbRes.status).toBe(200);
    const hb = LivePresentationResponseSchema.parse(
      await hbRes.json(),
    ).presentation;
    expect(hb?.version).toBe(1);
    expect(hb?.updatedAt).toBe(tHeartbeat);

    // Unrelated earlier alarm must NOT expire the active session and keeps expiry armed.
    const earlierAlarm = tHeartbeat + 10_000;
    const expiresAt = tHeartbeat + LIVE_PRESENTATION_IDLE_MS;
    await inDo(stub, async (instance, state) => {
      await instance.scheduleIndex(id, 1);
      instance.now = () => earlierAlarm;
      await instance.alarm();
      expect(state.storage.kv.get(LIVE_PRESENT_STATE_KEY)).toBeDefined();
      const nextAlarm = await state.storage.getAlarm();
      expect(nextAlarm).not.toBeNull();
      expect(nextAlarm).toBeLessThanOrEqual(expiresAt);

      // Advance to exact expiry and run the alarm.
      instance.now = () => expiresAt;
      await instance.alarm();
      expect(state.storage.kv.get(LIVE_PRESENT_STATE_KEY)).toBeUndefined();
    });

    // Audience received the ended broadcast on auto-expiry (and NOT from heartbeat).
    expect(await audience.next()).toMatchObject({
      type: "live_presentation",
      presentation: {
        active: false,
        sessionId: started.sessionId,
        version: 2,
        blank: false,
      },
    });

    // Subsequent sync fails with 409 because the session expired.
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, owner.cookie, {
          action: "sync",
          sessionId: started.sessionId,
          expectedVersion: started.version,
          index: 1,
        })
      ).status,
    ).toBe(409);

    audience.ws.close(1000);
  });

  it("skips snapshot if socket is detached during onConnect armAt", async () => {
    const id = await publishDeck("public");
    const stub = doStub(FLAG_ON_ENV, id);
    const t0 = Date.now() + 60_000;
    await inDo(stub, async (instance) => {
      instance.now = () => t0;
    });

    const startRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "start",
      index: 0,
    });
    expect(startRes.status).toBe(200);

    await inDo(stub, async (instance, state) => {
      state.storage.sql.exec("delete from index_job");
      await state.storage.deleteAlarm();
      const pair = new WebSocketPair();
      state.acceptWebSocket(pair[1], ["~ev", "~ev:u", "~ev:named", "~ev:lp"]);
      pair[1].serializeAttachment({ t: t0, named: true });
      const received: string[] = [];
      pair[0].accept();
      pair[0].addEventListener("message", (e) => received.push(String(e.data)));

      const origSetAlarm = state.storage.setAlarm.bind(state.storage);
      let detached = false;
      state.storage.setAlarm = async (at: number | Date) => {
        if (!detached) {
          detached = true;
          const meta = pair[1].deserializeAttachment() as Record<
            string,
            unknown
          >;
          const { lp: _lp, ...rest } = meta;
          pair[1].serializeAttachment(rest);
        }
        return origSetAlarm(at);
      };

      const lpRoom = (
        instance as unknown as {
          livePresent: () => { onConnect: (ws: WebSocket) => Promise<void> };
        }
      ).livePresent();
      await lpRoom.onConnect(pair[1]);
      state.storage.setAlarm = origSetAlarm;
      expect(detached).toBe(true);
      expect(received).toEqual([]);
      pair[0].close(1000);
    });
  });

  it("reads heartbeat viewerCount after armAt so disconnects during armAt are excluded", async () => {
    const id = await publishDeck("public");
    const stub = doStub(FLAG_ON_ENV, id);
    const t0 = Date.now() + 60_000;
    await inDo(stub, async (instance) => {
      instance.now = () => t0;
    });

    const startRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "start",
      index: 0,
    });
    const started = LivePresentationResponseSchema.parse(
      await startRes.json(),
    ).presentation;
    if (!started) throw new Error("expected started");

    const vSock = await openEvents(FLAG_ON_ENV, id, viewer);
    expect((await vSock.next()).type).toBe("hello");
    expect((await vSock.next()).type).toBe("live_presentation");

    await inDo(stub, async (instance, state) => {
      state.storage.sql.exec("delete from index_job");
      await state.storage.deleteAlarm();
      const origSetAlarm = state.storage.setAlarm.bind(state.storage);
      let detached = false;
      state.storage.setAlarm = async (at: number | Date) => {
        if (!detached) {
          detached = true;
          for (const ws of state.getWebSockets("~ev:lp")) {
            const meta = ws.deserializeAttachment() as Record<string, unknown>;
            const { lp: _lp, ...rest } = meta;
            ws.serializeAttachment(rest);
          }
        }
        return origSetAlarm(at);
      };

      const res = await instance.livePresentationAction(
        {
          action: "heartbeat",
          sessionId: started.sessionId,
          expectedVersion: started.version,
        },
        { userId: owner.userId, name: "Alice Presenter" },
      );
      state.storage.setAlarm = origSetAlarm;
      expect(detached).toBe(true);
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.presentation?.viewerCount).toBe(0);
    });

    vSock.ws.close(1000);
  });

  it("refreshes expired viewer_presence cache on non-agent Slides /events without blocking live presentation frames", async () => {
    const id = await publishDeck("team");
    const sdkKey = `qf_sk_slides_fresh_${newId()}`;
    const quonfigEnv: Env = {
      ...(FLAG_ON_ENV as object),
      QUONFIG_SDK_KEY: sdkKey,
      QUONFIG_ENV: "production",
    } as Env;

    const snap = (viewerPresence: boolean): FlagSnapshot => ({
      configs: [
        {
          key: VIEWER_PRESENCE_FLAG,
          type: "feature_flag",
          valueType: "bool",
          default: {
            rules: [
              {
                criteria: [],
                value: { type: "bool", value: viewerPresence },
              },
            ],
          },
        },
      ],
    });

    let nowMs = Date.now();
    let viewerPresenceOn = true;
    let quonfigFetches = 0;
    const origFetch = globalThis.fetch;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (
        url.startsWith("https://primary.quonfig.com/") ||
        url.startsWith("https://secondary.quonfig.com/")
      ) {
        quonfigFetches++;
        return Promise.resolve(
          new Response(JSON.stringify(snap(viewerPresenceOn)), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return origFetch(input, init);
    });
    resetFlagsMemoryCache();

    let firstSock: Sock | undefined;
    let freshSock: Sock | undefined;
    try {
      // Seed Quonfig cache with artifacts.viewer_presence = true on a non-agent Slides /events socket.
      firstSock = await openEvents(quonfigEnv, id, viewer);
      const firstHello = await firstSock.next();
      expect(firstHello.type).toBe("hello");
      if (firstHello.type === "hello") {
        expect(firstHello.you).toBeTruthy();
      }
      expect(quonfigFetches).toBe(1);
      firstSock.ws.close(1000);
      await runtimeStub(quonfigEnv, id).closeActor(
        `u:${viewer.userId}`,
        "done",
      );

      // Advance past the 30s Quonfig TTL and flip artifacts.viewer_presence OFF upstream.
      nowMs += 31_000;
      viewerPresenceOn = false;

      const startRes = await postPresent(quonfigEnv, id, owner.cookie, {
        action: "start",
        index: 1,
        step: 0,
        blank: false,
      });
      expect(startRes.status).toBe(200);

      // Opening a non-agent Slides /events socket MUST refresh (allowStale: false) and refuse
      // stale viewer-presence roster admission, while still delivering live_presentation frames.
      freshSock = await openEvents(quonfigEnv, id, stranger);
      const freshHello = await freshSock.next();
      expect(freshHello.type).toBe("hello");
      if (freshHello.type === "hello") {
        expect(freshHello.you).toBeUndefined();
      }
      expect(quonfigFetches).toBe(2);

      const lpFrame = await freshSock.next();
      expect(lpFrame).toMatchObject({
        type: "live_presentation",
        presentation: {
          active: true,
          index: 1,
          viewerCount: 1,
        },
      });
      expect(
        freshSock.frames.filter((f) => f.type === "presence"),
      ).toHaveLength(0);

      const vpSocketCount = await inDo(
        doStub(quonfigEnv, id),
        async (_instance, state) => state.getWebSockets(VIEWER_TAG).length,
      );
      expect(vpSocketCount).toBe(0);
    } finally {
      firstSock?.ws.close(1000);
      freshSock?.ws.close(1000);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      resetFlagsMemoryCache();
    }
  });
});
