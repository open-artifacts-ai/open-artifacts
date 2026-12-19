// #5256 Slice 1: real-time Live Presentation room & API behind `slides.live_present`.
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
  SLIDES_LIVE_PRESENT_FLAG,
  SLIDES_MANIFEST_PATH,
  type SlidesManifest,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { appOrigin } from "../src/http/errors.js";
import { type ArtifactRuntime, runtimeStub } from "../src/runtime/do.js";
import { LIVE_PRESENT_STATE_KEY } from "../src/runtime/live-presentation.js";
import { publish } from "../src/services/artifacts.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { fetchAndWait, login } from "./helpers.js";

const app = createApp();

const FLAG_OFF_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  FLAG_OVERRIDES: "slides.enabled=true,slides.live_present=false",
} as Env;

const FLAG_ON_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  FLAG_OVERRIDES: `slides.enabled=true,${SLIDES_LIVE_PRESENT_FLAG}=true`,
} as Env;

const HOSTED_FLAG_ON_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  HOSTED: "1",
  FLAG_OVERRIDES: `slides.enabled=true,${SLIDES_LIVE_PRESENT_FLAG}=true`,
} as Env;

const HOSTED_FLAG_OFF_ENV: Env = {
  ...(env as object),
  ENVIRONMENT: "dev",
  HOSTED: "1",
  FLAG_OVERRIDES: `slides.enabled=true,${SLIDES_LIVE_PRESENT_FLAG}=false`,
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

  it("fails closed with 404 and zero /events frames when slides.live_present is off", async () => {
    const id = await publishDeck("public");

    const ownerRes = await postPresent(FLAG_OFF_ENV, id, owner.cookie, {
      action: "start",
      index: 0,
    });
    expect(ownerRes.status).toBe(404);

    const anonRes = await postPresent(FLAG_OFF_ENV, id, null, {
      action: "start",
      index: 0,
    });
    expect(anonRes.status).toBe(404);

    const roRes = await postPresent(FLAG_OFF_ENV, id, ownerReadOnlyPat, {
      action: "start",
      index: 0,
    });
    expect(roRes.status).toBe(404);

    const hostedOffRes = await postPresent(
      HOSTED_FLAG_OFF_ENV,
      id,
      owner.cookie,
      { action: "start", index: 0 },
    );
    expect(hostedOffRes.status).toBe(404);

    const storedOff = await runInDurableObject(
      runtimeStub(
        FLAG_OFF_ENV,
        id,
      ) as unknown as DurableObjectStub<ArtifactRuntime>,
      async (_instance, state) => state.storage.kv.get(LIVE_PRESENT_STATE_KEY),
    );
    expect(storedOff).toBeUndefined();

    // Open a flag-off /events socket, then start a session under FLAG_ON_ENV:
    // the flag-off socket MUST receive zero live_presentation frames.
    const offSock = await openEvents(FLAG_OFF_ENV, id, viewer);
    expect((await offSock.next()).type).toBe("hello");

    const startRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "start",
      index: 1,
      step: 2,
      blank: false,
    });
    expect(startRes.status).toBe(200);

    // Late joiner connecting with flag OFF must NOT receive snapshot either.
    const lateOffSock = await openEvents(FLAG_OFF_ENV, id, null);
    expect((await lateOffSock.next()).type).toBe("hello");

    expect(
      offSock.frames.filter((f) => f.type === "live_presentation"),
    ).toEqual([]);
    expect(
      lateOffSock.frames.filter((f) => f.type === "live_presentation"),
    ).toEqual([]);

    offSock.ws.close(1000);
    lateOffSock.ws.close(1000);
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

    // Anonymous -> 401
    expect(
      (await postPresent(FLAG_ON_ENV, id, null, { action: "start" })).status,
    ).toBe(401);

    // Stranger (no access) -> 404 (no oracle)
    expect(
      (await postPresent(FLAG_ON_ENV, id, stranger.cookie, { action: "start" }))
        .status,
    ).toBe(404);

    // Signed-in viewer -> 403
    expect(
      (await postPresent(FLAG_ON_ENV, id, viewer.cookie, { action: "start" }))
        .status,
    ).toBe(403);

    // Guest viewer -> rejected (403 forbidden or 404 if guest-capped floor hides route)
    const guestRes = await postPresent(FLAG_ON_ENV, id, guest.cookie, {
      action: "start",
    });
    expect([403, 404]).toContain(guestRes.status);

    // Read-only PAT -> 403 insufficient_scope
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, ownerReadOnlyPat, {
          action: "start",
        })
      ).status,
    ).toBe(403);

    // Non-Slides artifact -> 400 unsupported_format
    const nonSlidesRes = await postPresent(FLAG_ON_ENV, htmlId, owner.cookie, {
      action: "start",
    });
    expect(nonSlidesRes.status).toBe(400);
    expect(
      (await nonSlidesRes.json()) as { error: { code: string } },
    ).toMatchObject({
      error: { code: "unsupported_format" },
    });

    // sync / heartbeat before start -> 409 conflict
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, owner.cookie, {
          action: "sync",
          index: 0,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, owner.cookie, {
          action: "heartbeat",
        })
      ).status,
    ).toBe(409);

    // Idempotent end before start -> 200 { presentation: null }
    const emptyEnd = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "end",
    });
    expect(emptyEnd.status).toBe(200);
    expect(LivePresentationResponseSchema.parse(await emptyEnd.json())).toEqual(
      {
        presentation: null,
      },
    );

    // Strict validation rejects presenterNotes and out-of-bounds indices/steps
    for (const bad of [
      { action: "start", index: 0, presenterNotes: { intro: "leak" } },
      { action: "start", index: -1 },
      { action: "start", index: 250 },
      { action: "start", index: 0, step: -1 },
      { action: "start", index: 0, blank: "yes" },
      { action: "bogus" },
    ]) {
      expect(
        (await postPresent(FLAG_ON_ENV, id, owner.cookie, bad)).status,
      ).toBe(400);
    }

    // Hosted mode with flag on succeeds cleanly and never leaks speaker notes.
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
    const parsed = LivePresentationResponseSchema.parse(JSON.parse(startText));
    expect(parsed.presentation).toMatchObject({
      active: true,
      presenterUserId: owner.userId,
      presenterName: "Alice Presenter",
      version: 1,
      index: 0,
      step: 1,
      blank: false,
      viewerCount: 0,
    });

    // Editor can sync cleanly.
    const syncRes = await postPresent(FLAG_ON_ENV, id, editor.cookie, {
      action: "sync",
      index: 1,
      step: 0,
      blank: true,
    });
    expect(syncRes.status).toBe(200);
    const syncBody = LivePresentationResponseSchema.parse(await syncRes.json());
    expect(syncBody.presentation).toMatchObject({
      active: true,
      sessionId: parsed.presentation?.sessionId,
      presenterUserId: editor.userId,
      presenterName: "Bob Remote",
      version: 2,
      index: 1,
      step: 0,
      blank: true,
    });
  });

  it("broadcasts start/sync/end to signed-in and public viewers, sends snapshots to late joiners, and excludes non-/events sockets from viewerCount", async () => {
    const id = await publishDeck("public", { db: true });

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
    expect(startRes.status).toBe(200);
    const started = LivePresentationResponseSchema.parse(
      await startRes.json(),
    ).presentation;
    expect(started?.viewerCount).toBe(2);

    const f1 = await signedInSock.next();
    const a1 = await anonSock.next();
    expect(f1).toEqual({ type: "live_presentation", presentation: started });
    expect(a1).toEqual({ type: "live_presentation", presentation: started });
    expect(JSON.stringify(f1)).not.toContain(SECRET_NOTE);

    // Sync update
    const syncRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "sync",
      index: 1,
      step: 3,
      blank: true,
    });
    expect(syncRes.status).toBe(200);
    const synced = LivePresentationResponseSchema.parse(
      await syncRes.json(),
    ).presentation;
    expect(synced).toMatchObject({
      active: true,
      sessionId: started?.sessionId,
      version: 2,
      index: 1,
      step: 3,
      blank: true,
      viewerCount: 2,
    });
    expect(await signedInSock.next()).toEqual({
      type: "live_presentation",
      presentation: synced,
    });
    expect(await anonSock.next()).toEqual({
      type: "live_presentation",
      presentation: synced,
    });

    // Late joiner immediately receives current snapshot with viewerCount === 3
    const lateSock = await openEvents(FLAG_ON_ENV, id, null);
    expect((await lateSock.next()).type).toBe("hello");
    const lateSnap = await lateSock.next();
    expect(lateSnap).toEqual({
      type: "live_presentation",
      presentation: { ...synced, viewerCount: 3 },
    });
    // Existing viewers also receive the updated viewerCount
    expect(await signedInSock.next()).toEqual({
      type: "live_presentation",
      presentation: { ...synced, viewerCount: 3 },
    });
    expect(await anonSock.next()).toEqual({
      type: "live_presentation",
      presentation: { ...synced, viewerCount: 3 },
    });

    // Access revocation closes revoked viewer socket and decrements viewerCount
    const closed = await runtimeStub(FLAG_ON_ENV, id).closeActor(
      `u:${viewer.userId}`,
      "share revoked",
    );
    expect(closed).toBeGreaterThanOrEqual(1);
    expect((await signedInSock.next()).type).toBe("gone");
    expect(await signedInSock.closed).toBe(EVENTS_GONE_CLOSE);

    expect(await anonSock.next()).toEqual({
      type: "live_presentation",
      presentation: { ...synced, viewerCount: 2 },
    });
    expect(await lateSock.next()).toEqual({
      type: "live_presentation",
      presentation: { ...synced, viewerCount: 2 },
    });

    // End broadcasts inactive frame to remaining open viewers
    const endRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "end",
    });
    expect(endRes.status).toBe(200);
    const ended = LivePresentationResponseSchema.parse(
      await endRes.json(),
    ).presentation;
    expect(ended).toMatchObject({
      active: false,
      sessionId: started?.sessionId,
      version: 3,
      blank: false,
      viewerCount: 2,
    });
    expect(await anonSock.next()).toEqual({
      type: "live_presentation",
      presentation: ended,
    });
    expect(await lateSock.next()).toEqual({
      type: "live_presentation",
      presentation: ended,
    });

    // Storage is cleared after end
    const afterEnd = await runInDurableObject(
      runtimeStub(
        FLAG_ON_ENV,
        id,
      ) as unknown as DurableObjectStub<ArtifactRuntime>,
      async (_instance, state) => state.storage.kv.get(LIVE_PRESENT_STATE_KEY),
    );
    expect(afterEnd).toBeUndefined();

    anonSock.ws.close(1000);
    lateSock.ws.close(1000);
    dataSock.close(1000);
  });

  it("survives DO hibernation (in-memory state cleared) and supports presenter handoff without dropping viewers", async () => {
    const id = await publishDeck("team");
    await putShare(FLAG_ON_ENV, owner.member, id, {
      email: editor.email,
      role: "editor",
    });

    const audience = await openEvents(FLAG_ON_ENV, id, viewer);
    expect((await audience.next()).type).toBe("hello");

    const startRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "start",
      index: 1,
      step: 2,
      blank: false,
    });
    const started = LivePresentationResponseSchema.parse(
      await startRes.json(),
    ).presentation;
    expect(await audience.next()).toEqual({
      type: "live_presentation",
      presentation: started,
    });

    // Simulate DO hibernation: drop cached in-memory room instance.
    await runInDurableObject(
      runtimeStub(
        FLAG_ON_ENV,
        id,
      ) as unknown as DurableObjectStub<ArtifactRuntime>,
      async (instance) => {
        (
          instance as unknown as { livePresentationRoomState: unknown }
        ).livePresentationRoomState = null;
      },
    );

    // Late joiner after cold wake still gets the persisted snapshot.
    const lateJoiner = await openEvents(FLAG_ON_ENV, id, stranger);
    expect((await lateJoiner.next()).type).toBe("hello");
    expect(await lateJoiner.next()).toEqual({
      type: "live_presentation",
      presentation: { ...started, viewerCount: 2 },
    });
    expect(await audience.next()).toEqual({
      type: "live_presentation",
      presentation: { ...started, viewerCount: 2 },
    });

    // Presenter handoff from a second authorized device (phone remote) via `start`
    const handoffRes = await postPresent(FLAG_ON_ENV, id, editor.cookie, {
      action: "start",
      index: 1,
      step: 3,
      blank: false,
    });
    expect(handoffRes.status).toBe(200);
    const handedOff = LivePresentationResponseSchema.parse(
      await handoffRes.json(),
    ).presentation;
    expect(handedOff).toMatchObject({
      active: true,
      sessionId: started?.sessionId,
      startedAt: started?.startedAt,
      presenterUserId: editor.userId,
      presenterName: "Bob Remote",
      version: 2,
      index: 1,
      step: 3,
      blank: false,
      viewerCount: 2,
    });

    // Existing audience sockets receive handoff seamlessly without dropping.
    expect(await audience.next()).toEqual({
      type: "live_presentation",
      presentation: handedOff,
    });
    expect(await lateJoiner.next()).toEqual({
      type: "live_presentation",
      presentation: handedOff,
    });

    audience.ws.close(1000);
    lateJoiner.ws.close(1000);
  });

  it("auto-expires idle sessions after 5 minutes via alarm without clobbering earlier alarms", async () => {
    const id = await publishDeck("team");
    const audience = await openEvents(FLAG_ON_ENV, id, viewer);
    expect((await audience.next()).type).toBe("hello");

    const t0 = Date.now() + 60_000;
    const stub = runtimeStub(
      FLAG_ON_ENV,
      id,
    ) as unknown as DurableObjectStub<ArtifactRuntime>;

    await runInDurableObject(stub, async (instance) => {
      instance.now = () => t0;
      instance.indexer = async () => {};
    });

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
    expect(await audience.next()).toEqual({
      type: "live_presentation",
      presentation: started,
    });

    // Heartbeat at +2 min refreshes updatedAt without broadcasting or bumping version.
    const tHeartbeat = t0 + 2 * 60 * 1000;
    await runInDurableObject(stub, async (instance) => {
      instance.now = () => tHeartbeat;
    });
    const hbRes = await postPresent(FLAG_ON_ENV, id, owner.cookie, {
      action: "heartbeat",
    });
    expect(hbRes.status).toBe(200);
    const hb = LivePresentationResponseSchema.parse(
      await hbRes.json(),
    ).presentation;
    expect(hb?.version).toBe(1);
    expect(hb?.updatedAt).toBe(tHeartbeat);

    // Schedule an unrelated earlier index alarm at tHeartbeat + 10s.
    const earlierAlarm = tHeartbeat + 10_000;
    const expiresAt = tHeartbeat + LIVE_PRESENTATION_IDLE_MS;
    await runInDurableObject(stub, async (instance, state) => {
      await instance.scheduleIndex(id, 1);
      // Force an earlier alarm check while session is NOT expired yet.
      instance.now = () => earlierAlarm;
      await instance.alarm();
      expect(state.storage.kv.get(LIVE_PRESENT_STATE_KEY)).toBeDefined();
      const nextAlarm = await state.storage.getAlarm();
      expect(nextAlarm).not.toBeNull();
      expect(nextAlarm).toBeLessThanOrEqual(expiresAt);

      // Now advance clock to exact expiry and run the alarm.
      instance.now = () => expiresAt;
      await instance.alarm();
      expect(state.storage.kv.get(LIVE_PRESENT_STATE_KEY)).toBeUndefined();
    });

    // Audience received the ended broadcast on auto-expiry (and NOT from heartbeat).
    const endedFrame = await audience.next();
    expect(endedFrame).toMatchObject({
      type: "live_presentation",
      presentation: {
        active: false,
        sessionId: started?.sessionId,
        version: 2,
        blank: false,
      },
    });

    // Subsequent sync sees 409 because session expired and was cleared.
    expect(
      (
        await postPresent(FLAG_ON_ENV, id, owner.cookie, {
          action: "sync",
          index: 1,
        })
      ).status,
    ).toBe(409);

    audience.ws.close(1000);
  });

  it("lazily expires stale sessions on connect and never leaks user emails as presenterName", async () => {
    const noName = await mkUser("lp-noname", "member");
    // Ensure display_name is null so publicName falls back to "Presenter" (never email).
    await env.DB.prepare("update users set display_name = null where id = ?")
      .bind(noName.userId)
      .run();
    const id = await publishDeck("team");
    await putShare(FLAG_ON_ENV, owner.member, id, {
      email: noName.email,
      role: "editor",
    });

    const t0 = Date.now() + 60_000;
    const stub = runtimeStub(
      FLAG_ON_ENV,
      id,
    ) as unknown as DurableObjectStub<ArtifactRuntime>;
    await runInDurableObject(stub, async (instance) => {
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

    // Advance past 5 min WITHOUT firing alarm: lazy expiry on late joiner connect.
    await runInDurableObject(stub, async (instance) => {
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
});
