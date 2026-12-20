// #4453 Slice 2: Apple Push (APNs) to a member's iPhones, behind
// `mobile.apns_push`. The routes, the provider token (ES256 JWT), the sender's
// answers (410/400 prune, 403 drops the token, 429/5xx keep the row) and the
// delivery step (the same bundle, quiet hours, pause, level, mutes and lock
// screen text as Web Push). Apple is a mocked fetch; no clock is slept on.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type NotificationPrefs, newId, R } from "@oa/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import { appOrigin } from "../src/http/errors.js";
import {
  APNS_JWT_REFRESH_MS,
  apnsConfig,
  apnsJwt,
  dropApnsJwt,
  sendApns,
} from "../src/services/apns.js";
import { MAX_APNS_DEVICES } from "../src/services/apns-devices.js";
import { publish } from "../src/services/artifacts.js";
import { addThread } from "../src/services/comments.js";
import { DEFAULT_PREFS, putPrefs } from "../src/services/notification-prefs.js";
import {
  BUNDLE_MS,
  DEFAULT_MENTION_BODY,
  deliverMemberPush,
  queuePush as rawQueuePush,
  sendTestPush,
  systemPushItem,
} from "../src/services/push.js";
import { getUser } from "../src/services/users.js";
import { b64u, unb64u } from "../src/services/web-push.js";
import { api, login } from "./helpers.js";
import { pendingStreamAsk } from "./system-ask-fixture.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const T0 = Date.UTC(2026, 10, 18, 12, 0);
const BUNDLE = "ai.openartifacts.app";

// A P-256 key pair made here, per run; none is committed.
let keyPem = "";
let publicKey: CryptoKey;
beforeAll(async () => {
  const kp = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", kp.privateKey)) as ArrayBuffer,
  );
  let bin = "";
  for (const x of der) bin += String.fromCharCode(x);
  keyPem = `-----BEGIN PRIVATE KEY-----\n${btoa(bin).replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
  publicKey = kp.publicKey;
  resetFlagsMemoryCache();
});

const SECRETS = {
  get APNS_KEY_P8() {
    return keyPem;
  },
  APNS_KEY_ID: "ABC123DEFG",
  APNS_TEAM_ID: "TEAM123456",
  APNS_BUNDLE_ID: BUNDLE,
};
const E = (flags: string, withSecrets = true): Env =>
  ({
    ...(env as object),
    APP_HOST: "app.localhost",
    FEATURES: undefined,
    QUONFIG_SDK_KEY: undefined,
    QUONFIG_ENV: undefined,
    FLAG_OVERRIDES: flags,
    ...(withSecrets
      ? {
          APNS_KEY_P8: SECRETS.APNS_KEY_P8,
          APNS_KEY_ID: SECRETS.APNS_KEY_ID,
          APNS_TEAM_ID: SECRETS.APNS_TEAM_ID,
          APNS_BUNDLE_ID: SECRETS.APNS_BUNDLE_ID,
        }
      : {}),
  }) as unknown as Env;
const ON = () => E("mobile.apns_push=true");
const OFF = () => E("mobile.apns_push=false");

const hex = (n = 64) =>
  Array.from(crypto.getRandomValues(new Uint8Array(n / 2)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
const body = (over: object = {}) => ({
  deviceToken: hex(),
  environment: "production",
  bundleId: BUNDLE,
  label: "Leo's iPhone",
  ...over,
});
const mk = (p: string) => login(`${p}-${tag}@x.com`, "member");
const call = (
  who: string | null,
  path: string,
  init: { method?: string; body?: unknown } = {},
  e: Env = ON(),
) => api(app, path, who, init, e);
const register = (who: string | null, b: unknown, e: Env = ON()) =>
  call(who, R.meApnsDevices, { method: "POST", body: b }, e);
const rows = (userId: string) =>
  env.DB.prepare(
    "select id, device_token, environment, last_sent_at, last_provider_status, last_provider_reason from apns_devices where user_id = ? order by created_at, id",
  )
    .bind(userId)
    .all<{
      id: string;
      device_token: string;
      environment: string;
      last_sent_at: number | null;
      last_provider_status: number | null;
      last_provider_reason: string | null;
    }>()
    .then((r) => r.results);

// ------------------------------------------------------------ fake Apple

type ApnsBody = {
  aps: {
    alert: { title: string; body: string };
    sound: string;
    "thread-id": string;
    "mutable-content": number;
  };
  url: string;
};
type Sent = { url: string; headers: Headers; body: ApnsBody };
function fakeApple(
  answer: (
    url: string,
    n: number,
  ) => { status: number; reason?: string } = () => ({
    status: 200,
  }),
) {
  const sent: Sent[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    sent.push({
      url,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "null")) as ApnsBody,
    });
    const a = answer(url, sent.length);
    return a.status === 200
      ? new Response("", { status: 200 })
      : new Response(JSON.stringify({ reason: a.reason ?? "Error" }), {
          status: a.status,
        });
  });
  return sent;
}
afterEach(() => {
  vi.restoreAllMocks();
  dropApnsJwt();
});

// ------------------------------------------------------------- delivery

let PUB = "";
let MUTED = "";
beforeAll(async () => {
  const owner = await login(`apns-pub-${tag}@x.com`, "member");
  const m = await getUser(env as unknown as Env, owner.userId);
  const mkPublic = async (title: string) => {
    const { id } = await publish(
      env as unknown as Env,
      m as never,
      { title, format: "markdown", content: "x" } as never,
      null,
      undefined,
      "create",
    );
    await env.DB.prepare(
      "update artifacts set visibility = 'public' where id = ?",
    )
      .bind(id)
      .run();
    return id;
  };
  PUB = await mkPublic("Shared page");
  MUTED = await mkPublic("Muted page");
});
const prefs = (over: Partial<NotificationPrefs> = {}): NotificationPrefs => ({
  ...DEFAULT_PREFS,
  needsYou: { inApp: true, browser: true },
  browserAllAsks: true,
  ...over,
});
const item = (key: string, over: object = {}) => ({
  key,
  kind: "ask" as const,
  artifactId: PUB,
  threadId: "th1",
  askerName: "Scout",
  excerpt: "Ship the draft?",
  ...over,
});
async function queue(
  e: Env,
  userId: string,
  it: ReturnType<typeof item>,
  now: number,
) {
  await env.DB.prepare(
    `insert or replace into artifact_asks (artifact_id, thread_id, comment_id, addressee, open, answered, question, asker, asked_at, confirm)
     values (?, ?, ?, ?, 1, 0, ?, '{}', '2026-11-18T10:00:00Z', 0)`,
  )
    .bind(it.artifactId, it.threadId, it.key.slice(4), userId, it.excerpt)
    .run();
  await rawQueuePush(e, [userId], it, now);
}
const pending = async (userId: string) =>
  (
    await env.DB.prepare(
      "select count(*) n from push_pending where user_id = ?",
    )
      .bind(userId)
      .first<{ n: number }>()
  )?.n;
const drain = (e: Env, userId: string, now: number) =>
  deliverMemberPush(e, userId, now);

/** A member with prefs and an iPhone only (no browser subscription). */
async function phoneOnly(over: Partial<NotificationPrefs> = {}) {
  const u = await mk(`ph-${newId().slice(0, 5)}`);
  await putPrefs(ON(), u.userId, prefs(over));
  const b = body();
  const r = await register(u.cookie, b);
  expect(r.status).toBe(201);
  return { u, b, id: ((await r.json()) as { id: string }).id };
}
const toApns = (sent: Sent[]) =>
  sent.filter((s) => s.url.includes("push.apple.com"));

// ------------------------------------------------------------------ routes

describe("routes: flag, secrets and callers", () => {
  it("flag off (the compiled default): every route is 404, even with the secrets set", async () => {
    const u = await mk("off");
    expect((await call(u.cookie, R.meApnsDevices, {}, OFF())).status).toBe(404);
    expect((await register(u.cookie, body(), OFF())).status).toBe(404);
    expect(
      (await call(u.cookie, R.meApnsDevice("x"), { method: "DELETE" }, OFF()))
        .status,
    ).toBe(404);
    // Signed out too: the flag answers before auth.
    expect((await register(null, body(), OFF())).status).toBe(404);
    expect(await rows(u.userId)).toEqual([]);
  });

  it("self-hosted: a missing secret is 404 on every route, flag on", async () => {
    const { u, id } = await phoneOnly();
    const e = E("mobile.apns_push=true", false);
    expect(e.HOSTED).not.toBe("1");
    expect(apnsConfig(e)).toBeNull();
    expect((await call(u.cookie, R.meApnsDevices, {}, e)).status).toBe(404);
    expect((await register(u.cookie, body(), e)).status).toBe(404);
    for (const missing of [
      "APNS_KEY_P8",
      "APNS_KEY_ID",
      "APNS_TEAM_ID",
      "APNS_BUNDLE_ID",
    ]) {
      const partial = { ...ON(), [missing]: undefined } as Env;
      expect(apnsConfig(partial)).toBeNull();
      expect((await call(u.cookie, R.meApnsDevices, {}, partial)).status).toBe(
        404,
      );
      expect((await register(u.cookie, body(), partial)).status).toBe(404);
      const unregister = await call(
        u.cookie,
        R.meApnsDevice(id),
        { method: "DELETE" },
        partial,
      );
      expect(unregister.status).toBe(404);
    }
    expect((await rows(u.userId)).map((row) => row.id)).toEqual([id]);
  });

  it("flag on: register 201, list own (never the token), delete 204", async () => {
    const u = await mk("crud");
    const b = body({ environment: "sandbox" });
    const r = await register(u.cookie, b);
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as { id: string };
    const list = await call(u.cookie, R.meApnsDevices);
    expect(list.status).toBe(200);
    const text = await list.text();
    expect(text).not.toContain(b.deviceToken);
    const j = JSON.parse(text) as { items: Record<string, unknown>[] };
    expect(j.items).toEqual([
      expect.objectContaining({
        id,
        label: "Leo's iPhone",
        environment: "sandbox",
        lastSentAt: null,
      }),
    ]);
    expect(
      (await call(u.cookie, R.meApnsDevice(id), { method: "DELETE" })).status,
    ).toBe(204);
    expect(await rows(u.userId)).toEqual([]);
    expect(
      (await call(u.cookie, R.meApnsDevice(id), { method: "DELETE" })).status,
    ).toBe(404);
  });

  it("validation: bad token, environment, bundle, extra keys; a bundle that is not ours is 400", async () => {
    const u = await mk("val");
    for (const bad of [
      body({ deviceToken: "abc" }),
      body({ deviceToken: "zz".repeat(32) }),
      body({ deviceToken: hex(202) }),
      body({ environment: "staging" }),
      body({ bundleId: "notreversedns" }),
      body({ bundleId: "a b.c" }),
      { ...body(), extra: 1 },
      { ...body(), deviceToken: undefined },
    ]) {
      expect((await register(u.cookie, bad)).status).toBe(400);
    }
    const other = await register(
      u.cookie,
      body({ bundleId: "com.example.other" }),
    );
    expect(other.status).toBe(400);
    expect(await rows(u.userId)).toEqual([]);
    // Controls are stripped from the label; the token is stored lower case.
    const t = hex().toUpperCase();
    expect(
      (await register(u.cookie, body({ deviceToken: t, label: "A\u0000B\n" })))
        .status,
    ).toBe(201);
    const [row] = await rows(u.userId);
    expect(row?.device_token).toBe(t.toLowerCase());
    const l = (await (await call(u.cookie, R.meApnsDevices)).json()) as {
      items: { label: string }[];
    };
    expect(l.items[0]?.label).toBe("AB");
  });

  it("the same token again is one row; another member's registration moves it", async () => {
    const a = await mk("a");
    const b = await mk("b");
    const tok = body();
    const first = (await (await register(a.cookie, tok)).json()) as {
      id: string;
    };
    const again = (await (await register(a.cookie, tok)).json()) as {
      id: string;
    };
    expect(again.id).toBe(first.id);
    expect(await rows(a.userId)).toHaveLength(1);
    expect((await register(b.cookie, tok)).status).toBe(201);
    expect(await rows(a.userId)).toEqual([]);
    expect(await rows(b.userId)).toHaveLength(1);
    // a cannot delete or see b's.
    const mine = (await rows(b.userId))[0];
    expect(
      (
        await call(a.cookie, R.meApnsDevice(mine?.id ?? ""), {
          method: "DELETE",
        })
      ).status,
    ).toBe(404);
    expect(
      ((await (await call(a.cookie, R.meApnsDevices)).json()) as { items: [] })
        .items,
    ).toEqual([]);
  });

  it("registering again clears an old refusal from the row", async () => {
    const u = await mk("refused");
    const b = body();
    await register(u.cookie, b);
    await env.DB.prepare(
      "update apns_devices set last_provider_status = 429, last_provider_reason = 'TooManyRequests' where user_id = ?",
    )
      .bind(u.userId)
      .run();
    expect((await register(u.cookie, b)).status).toBe(201);
    const [row] = await rows(u.userId);
    expect(row).toMatchObject({
      last_provider_status: null,
      last_provider_reason: null,
    });
  });

  it("a reinstall (same installationId, new token) replaces the old row", async () => {
    const u = await mk("reinstall");
    const installationId = crypto.randomUUID();
    await register(u.cookie, body({ installationId }));
    await register(u.cookie, body({ installationId }));
    expect(await rows(u.userId)).toHaveLength(1);
    await register(u.cookie, body());
    expect(await rows(u.userId)).toHaveLength(2);
  });

  it("10 per member: the oldest is dropped", async () => {
    const u = await mk("cap");
    const toks: string[] = [];
    for (let i = 0; i < MAX_APNS_DEVICES + 2; i++) {
      const b = body();
      toks.push(b.deviceToken);
      expect((await register(u.cookie, b)).status).toBe(201);
      // Distinct created_at without waiting: the rows are ordered by id as the tiebreak.
      await env.DB.prepare(
        "update apns_devices set created_at = ? where device_token = ?",
      )
        .bind(T0 + i, b.deviceToken)
        .run();
    }
    const left = (await rows(u.userId)).map((r) => r.device_token);
    expect(left).toHaveLength(MAX_APNS_DEVICES);
    expect(left).not.toContain(toks[0]);
  });

  it("callers: a full-access token works; a read-only token, a signed-out caller are refused", async () => {
    const u = await mk("tok");
    const full = (
      await createPat(env as unknown as Env, u.userId, "ios", "full")
    ).token;
    const ro = (await createPat(env as unknown as Env, u.userId, "ro", "read"))
      .token;
    const viaFull = await register(full, body());
    expect(viaFull.status).toBe(201);
    expect((await call(full, R.meApnsDevices)).status).toBe(200);
    for (const attempt of [
      () => register(ro, body()),
      () => call(ro, R.meApnsDevices),
      () => register(null, body()),
    ]) {
      const r = await attempt();
      expect([401, 403, 404]).toContain(r.status);
    }
    expect((await register(ro, body())).status).not.toBe(201);
    expect(await rows(u.userId)).toHaveLength(1);
    const [row] = await rows(u.userId);
    expect(
      (await call(ro, R.meApnsDevice(row?.id ?? ""), { method: "DELETE" }))
        .status,
    ).not.toBe(204);
    expect(await rows(u.userId)).toHaveLength(1);
    expect(
      (await call(full, R.meApnsDevice(row?.id ?? ""), { method: "DELETE" }))
        .status,
    ).toBe(204);
  });
});

// --------------------------------------------------------------------- JWT

describe("the provider token", () => {
  it("is ES256 with kid, iss and iat, and verifies with the public key", async () => {
    const cfg = apnsConfig(ON());
    if (!cfg) throw new Error("no config");
    const jwt = await apnsJwt(cfg, T0);
    const [h, c, s] = jwt.split(".") as [string, string, string];
    const td = new TextDecoder();
    expect(JSON.parse(td.decode(unb64u(h)))).toEqual({
      alg: "ES256",
      kid: "ABC123DEFG",
    });
    expect(JSON.parse(td.decode(unb64u(c)))).toEqual({
      iss: "TEAM123456",
      iat: Math.floor(T0 / 1000),
    });
    const sig = unb64u(s);
    expect(sig.length).toBe(64); // raw r||s, no DER
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        publicKey,
        sig,
        new TextEncoder().encode(`${h}.${c}`),
      ),
    ).toBe(true);
    expect(b64u(new Uint8Array(sig))).toBe(s);
  });

  it("signs with a one-line secret whose newlines are written as backslash-n", async () => {
    const cfg = apnsConfig(ON());
    if (!cfg) throw new Error("no config");
    const oneLine = { ...cfg, keyP8: cfg.keyP8.trim().replace(/\n/g, "\\n") };
    expect(oneLine.keyP8).not.toContain("\n");
    expect(oneLine.keyP8).toContain("\\n");
    const jwt = await apnsJwt(oneLine, T0);
    const [h, c, s] = jwt.split(".") as [string, string, string];
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        publicKey,
        unb64u(s),
        new TextEncoder().encode(`${h}.${c}`),
      ),
    ).toBe(true);
  });

  it("is cached for 50 minutes and rebuilt after", async () => {
    const cfg = apnsConfig(ON());
    if (!cfg) throw new Error("no config");
    const a = await apnsJwt(cfg, T0);
    expect(await apnsJwt(cfg, T0 + APNS_JWT_REFRESH_MS - 1)).toBe(a);
    const b = await apnsJwt(cfg, T0 + APNS_JWT_REFRESH_MS);
    expect(b).not.toBe(a);
    expect(JSON.parse(atob(b.split(".")[1] as string))).toEqual({
      iss: "TEAM123456",
      iat: Math.floor((T0 + APNS_JWT_REFRESH_MS) / 1000),
    });
  });
});

// ------------------------------------------------------------------ sender

describe("the sender", () => {
  const payload = {
    v: 1 as const,
    title: "Open Artifacts",
    body: "hi",
    href: "/a/x",
    tag: "needs-you",
  };
  const dev = (environment = "production") => ({
    id: "d1",
    device_token: hex(),
    environment,
  });

  it("posts to the right host with Apple's headers and the same text", async () => {
    const sent = fakeApple();
    const d = dev();
    expect(await sendApns(ON(), d, payload, T0)).toEqual({
      status: 200,
      reason: null,
    });
    const s = sent[0] as Sent;
    expect(s.url).toBe(`https://api.push.apple.com/3/device/${d.device_token}`);
    expect(s.headers.get("apns-topic")).toBe(BUNDLE);
    expect(s.headers.get("apns-push-type")).toBe("alert");
    expect(s.headers.get("apns-priority")).toBe("10");
    expect(s.headers.get("apns-collapse-id")).toBe("d1:needs-you");
    expect(Number(s.headers.get("apns-expiration"))).toBeGreaterThan(T0 / 1000);
    expect(s.headers.get("authorization")).toMatch(
      /^bearer [\w-]+\.[\w-]+\.[\w-]+$/,
    );
    expect(s.body).toEqual({
      aps: {
        alert: { title: "Open Artifacts", body: "hi" },
        sound: "default",
        "thread-id": "d1:needs-you",
        "mutable-content": 0,
      },
      url: "/a/x",
      workspace: appOrigin(ON()),
      deviceId: "d1",
    });
    await sendApns(ON(), dev("sandbox"), payload, T0);
    expect((sent[1] as Sent).url).toMatch(
      /^https:\/\/api\.sandbox\.push\.apple\.com\/3\/device\//,
    );
  });

  it("missing secrets: a no-op that sends nothing", async () => {
    const sent = fakeApple();
    expect(
      await sendApns(E("mobile.apns_push=true", false), dev(), payload, T0),
    ).toBe("off");
    expect(sent).toHaveLength(0);
  });

  it("a network error is 'failed', never a throw", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
    expect(await sendApns(ON(), dev(), payload, T0)).toBe("failed");
  });

  it("403 ExpiredProviderToken drops the cached token: the next send signs a new one", async () => {
    let n = 0;
    const sent = fakeApple(() =>
      ++n === 1
        ? { status: 403, reason: "ExpiredProviderToken" }
        : { status: 200 },
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await sendApns(ON(), dev(), payload, T0)).toEqual({
      status: 403,
      reason: "ExpiredProviderToken",
    });
    expect(warn).toHaveBeenCalled();
    await sendApns(ON(), dev(), payload, T0);
    const [a, b] = sent.map((s) => s.headers.get("authorization"));
    expect(a).not.toBe(b);
    // A healthy token is reused.
    await sendApns(ON(), dev(), payload, T0);
    expect(sent[2]?.headers.get("authorization")).toBe(b);
  });
});

// ---------------------------------------------------------------- delivery

describe("delivery to an iPhone", () => {
  it("an agent mentioning its owner reaches their iPhone without a browser subscription (#3717)", async () => {
    const { u, b } = await phoneOnly();
    const e = ON();
    // The delivery object has its own bindings. Use the same test key and flag as the caller.
    await runInDurableObject(
      e.ARTIFACT_RUNTIME.getByName(`push:${u.userId}`),
      (instance) => {
        (instance as unknown as { env: Env }).env = e;
      },
    );
    const sent = fakeApple();
    const thread = await addThread(
      e,
      { id: PUB, format: "markdown", currentVersion: 1 },
      { kind: "user", id: u.userId, agent: { name: "Scout", version: null } },
      { userId: u.userId, short: null },
      { anchor: { kind: "note" }, body: "Please look", people: [u.userId] },
      { after: { version: 1 } },
    );
    expect(toApns(sent)).toMatchObject([
      {
        url: `https://api.push.apple.com/3/device/${b.deviceToken}`,
        body: {
          aps: { alert: { body: DEFAULT_MENTION_BODY } },
          url: `/a/${PUB}?thread=${thread.id}`,
        },
      },
    ]);
    expect(await pending(u.userId)).toBe(0);
  });

  it("a member with only an iPhone is queued and sent the same text; the row records it", async () => {
    const { u, b } = await phoneOnly();
    const sent = fakeApple();
    await queue(ON(), u.userId, item("ask:p1"), T0);
    expect(await pending(u.userId)).toBe(1);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect((await drain(ON(), u.userId, T0)).sent).toBe(1);
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { evt: "push_sent", userId: u.userId, ok: 1, removed: 0 },
    ]);
    const apns = toApns(sent);
    expect(apns).toHaveLength(1);
    expect(apns[0]?.url).toContain(b.deviceToken);
    expect(apns[0]?.body).not.toHaveProperty("approval");
    expect(apns[0]?.body.aps).not.toHaveProperty("category");
    // Default lock screen: asker only, no question.
    expect(apns[0]?.body.aps.alert).toEqual({
      title: expect.any(String),
      body: "Scout is waiting for your answer",
    });
    expect(apns[0]?.body.url).toBe(`/a/${PUB}?thread=th1`);
    const [row] = await rows(u.userId);
    expect(row).toMatchObject({
      last_sent_at: T0,
      last_provider_status: 200,
      last_provider_reason: null,
    });
  });

  it("binds a single actionable Ask to its workspace, phone and explicit Approve choice", async () => {
    const { u, id, b } = await phoneOnly({ lockScreenDetail: true });
    const page = await publish(
      ON(),
      (await getUser(ON(), u.userId)) as never,
      { title: "Plan", format: "markdown", content: "x" } as never,
      null,
      undefined,
      "create",
    );
    const thread = await addThread(
      ON(),
      { id: page.id, format: "markdown", currentVersion: 1 } as never,
      { kind: "user", id: u.userId, typed: true },
      { userId: u.userId, short: null, moderator: true },
      {
        anchor: { kind: "note" },
        body: "Ship the draft?",
        ask: {
          question: "Ship the draft?",
          options: [
            { id: "hold", label: "Hold" },
            { id: "ship", label: "Approve" },
          ],
          to: [{ key: u.userId }],
        },
      },
      { moderator: true },
    );
    const cid = thread.comments[0]?.id;
    if (!cid) throw new Error("Missing ask");
    const sent = fakeApple();
    await queue(
      ON(),
      u.userId,
      item(`ask:${cid}`, { artifactId: page.id, threadId: thread.id }),
      T0,
    );
    await drain(ON(), u.userId, T0);
    const msg = toApns(sent)[0]?.body;
    expect(msg).toMatchObject({
      workspace: appOrigin(ON()),
      deviceId: id,
      url: `/a/${page.id}?thread=${thread.id}`,
      aps: { category: "OA_ASK_APPROVAL" },
      approval: {
        question: "Ship the draft?",
        commentId: cid,
        optionId: "ship",
      },
    });
    expect(JSON.stringify(msg)).not.toContain(b.deviceToken);
    const live = await call(u.cookie, R.comments(page.id));
    expect(await live.json()).toMatchObject({
      threads: [
        {
          id: thread.id,
          status: "open",
          comments: [
            {
              id: cid,
              ask: {
                closed: false,
                role: "decide",
                question: "Ship the draft?",
                options: [
                  { id: "hold", label: "Hold" },
                  { id: "ship", label: "Approve" },
                ],
              },
            },
          ],
        },
      ],
    });
    const answer = (optionId: string, e = ON()) =>
      api(
        app,
        R.commentAnswer(page.id, thread.id, cid),
        u.cookie,
        {
          method: "POST",
          headers: { "X-OA-Push-Action": "approve" },
          body: { optionId },
        },
        e,
      );
    expect((await answer("ship", OFF())).status).toBe(404);
    expect((await answer("hold")).status).toBe(409);
    expect((await answer("ship")).status).toBe(200);
    expect((await answer("ship")).status).toBe(409);
  });

  it("lockScreenDetail shows the asker and the question, as Web Push does", async () => {
    const { u } = await phoneOnly({ lockScreenDetail: true });
    const sent = fakeApple();
    await queue(ON(), u.userId, item("ask:p2"), T0);
    await drain(ON(), u.userId, T0);
    expect(toApns(sent)[0]?.body.aps).not.toHaveProperty("category");
    expect(toApns(sent)[0]?.body.aps.alert.body).toBe(
      "Scout asks: Ship the draft?",
    );
  });

  it("flag off: nothing is queued for an iPhone-only member and nothing goes to Apple", async () => {
    const { u } = await phoneOnly();
    const sent = fakeApple();
    await queue(OFF(), u.userId, item("ask:off1"), T0);
    expect(await pending(u.userId)).toBe(0);
    await drain(OFF(), u.userId, T0);
    expect(sent).toHaveLength(0);
    // A queued row with the flag turned off after: dropped as no device, still nothing sent.
    await queue(ON(), u.userId, item("ask:off2"), T0);
    expect(await pending(u.userId)).toBe(1);
    await drain(OFF(), u.userId, T0);
    expect(toApns(sent)).toHaveLength(0);
    expect(await pending(u.userId)).toBe(0);
  });

  it("secrets missing: queued nothing, sent nothing, no error", async () => {
    const { u } = await phoneOnly();
    const sent = fakeApple();
    const e = E("mobile.apns_push=true", false);
    await queue(e, u.userId, item("ask:ns1"), T0);
    expect(await pending(u.userId)).toBe(0);
    await drain(e, u.userId, T0);
    expect(sent).toHaveLength(0);
  });

  it("quiet hours and a pause hold it until they end", async () => {
    const quiet = await phoneOnly({
      quietHours: { start: "11:00", end: "13:00" },
    });
    const paused = await phoneOnly({
      pausedUntil: new Date(T0 + 3_600_000).toISOString(),
    });
    const sent = fakeApple();
    await queue(ON(), quiet.u.userId, item("ask:q1"), T0);
    await queue(ON(), paused.u.userId, item("ask:q2"), T0);
    await drain(ON(), quiet.u.userId, T0);
    await drain(ON(), paused.u.userId, T0);
    expect(toApns(sent)).toHaveLength(0);
    expect(await pending(quiet.u.userId)).toBe(1);
    expect(await pending(paused.u.userId)).toBe(1);
    await drain(ON(), quiet.u.userId, T0 + 2 * 3_600_000);
    await drain(ON(), paused.u.userId, T0 + 3_600_001);
    expect(toApns(sent)).toHaveLength(2);
  });

  it("the account level: Nothing drops it; Mentions does not send a reply", async () => {
    const none = await phoneOnly({ interrupt: "none" });
    const sent = fakeApple();
    await queue(ON(), none.u.userId, item("ask:n1"), T0);
    expect(await pending(none.u.userId)).toBe(0);
    // Level lowered after queueing: dropped at send time.
    const lowered = await phoneOnly();
    await queue(ON(), lowered.u.userId, item("ask:n2"), T0);
    await putPrefs(ON(), lowered.u.userId, prefs({ interrupt: "none" }));
    await drain(ON(), lowered.u.userId, T0);
    expect(toApns(sent)).toHaveLength(0);
    expect(await pending(lowered.u.userId)).toBe(0);
    const mentions = await phoneOnly({ interrupt: "mentions" });
    await rawQueuePush(ON(), [mentions.u.userId], { ...item("reply:r1") }, T0);
    expect(await pending(mentions.u.userId)).toBe(0);
  });

  it("a muted page is not sent", async () => {
    const { u } = await phoneOnly();
    const sent = fakeApple();
    await env.DB.prepare(
      "insert into inbox_mutes (user_id, kind, target_id, name, created_at) values (?, 'page', ?, null, ?)",
    )
      .bind(u.userId, MUTED, T0)
      .run();
    await queue(ON(), u.userId, item("ask:m1", { artifactId: MUTED }), T0);
    await drain(ON(), u.userId, T0);
    expect(toApns(sent)).toHaveLength(0);
  });

  it("the 10-minute bundle: a send holds the next item until the window passes", async () => {
    const { u } = await phoneOnly();
    const sent = fakeApple();
    await queue(ON(), u.userId, item("ask:b1"), T0);
    await drain(ON(), u.userId, T0);
    expect(toApns(sent)).toHaveLength(1);
    await queue(ON(), u.userId, item("ask:b2"), T0 + 60_000);
    const [held] = (
      await env.DB.prepare(
        "select send_after s from push_pending where user_id = ?",
      )
        .bind(u.userId)
        .all<{ s: number }>()
    ).results;
    expect(held?.s).toBe(T0 + BUNDLE_MS);
    await drain(ON(), u.userId, T0 + 60_000);
    expect(toApns(sent)).toHaveLength(1);
    await drain(ON(), u.userId, T0 + BUNDLE_MS);
    expect(toApns(sent)).toHaveLength(2);
  });

  it("410 Unregistered and 400 BadDeviceToken delete the row; 429 and 503 keep it with the status", async () => {
    const cases: [number, string, boolean][] = [
      [410, "Unregistered", true],
      [400, "BadDeviceToken", true],
      [400, "DeviceTokenNotForTopic", true],
      [400, "PayloadEmpty", false],
      [429, "TooManyRequests", false],
      [503, "ServiceUnavailable", false],
    ];
    for (const [status, reason, gone] of cases) {
      const { u } = await phoneOnly();
      fakeApple(() => ({ status, reason }));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await queue(ON(), u.userId, item(`ask:${status}${reason}`), T0);
      expect((await drain(ON(), u.userId, T0)).sent).toBe(0);
      const left = await rows(u.userId);
      if (gone) expect(left).toEqual([]);
      else
        expect(left[0]).toMatchObject({
          last_sent_at: null,
          last_provider_status: status,
          last_provider_reason: reason,
        });
      vi.restoreAllMocks();
    }
  });

  it("a member with a browser and an iPhone sends to both; Apple failing does not stop Web Push", async () => {
    const { u } = await phoneOnly();
    const endpoint = "https://fcm.googleapis.com/fcm/send/abc";
    const kp = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const raw = new Uint8Array(
      (await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer,
    );
    await env.DB.prepare(
      "insert into push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) values (?, ?, ?, ?, ?, ?)",
    )
      .bind(
        newId(),
        u.userId,
        endpoint,
        b64u(raw),
        b64u(crypto.getRandomValues(new Uint8Array(16))),
        T0,
      )
      .run();
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      if (url.includes("push.apple.com")) throw new Error("h2 unavailable");
      return new Response(null, { status: 201 });
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await queue(ON(), u.userId, item("ask:both"), T0);
    expect((await drain(ON(), u.userId, T0)).sent).toBe(1);
    expect(urls.some((x) => x === endpoint)).toBe(true);
    expect(urls.some((x) => x.includes("api.push.apple.com"))).toBe(true);
    expect(await rows(u.userId)).toHaveLength(1);
  });

  it("Send a test reaches the iPhones too", async () => {
    const { u, id } = await phoneOnly();
    const sent = fakeApple();
    const r = await call(u.cookie, R.mePushTest, { method: "POST" });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ sent: 1, devices: 1 });
    expect(toApns(sent)[0]?.body.aps["thread-id"]).toBe(`${id}:push-test`);
    // Flag off: the iPhone is not counted and not sent to.
    const sent2 = fakeApple();
    const off = await call(u.cookie, R.mePushTest, { method: "POST" }, OFF());
    expect(await off.json()).toEqual({ sent: 0, devices: 0 });
    expect(toApns(sent2)).toHaveLength(0);
  });

  it("APNs tests record success without starting or extending the account bundle (#4941)", async () => {
    const { u } = await phoneOnly();
    const e = ON();
    const sent = fakeApple();
    await sendTestPush(e, u.userId, T0);
    expect((await rows(u.userId))[0]).toMatchObject({
      last_sent_at: null,
      last_provider_status: 200,
      last_provider_reason: null,
    });
    const first = T0 + 1;
    await queue(e, u.userId, item("ask:first"), first);
    expect(await drain(e, u.userId, first)).toEqual({ sent: 1, next: null });
    await sendTestPush(e, u.userId, first + 1000);
    expect((await rows(u.userId))[0]?.last_sent_at).toBe(first);
    await queue(e, u.userId, item("ask:second"), first + 2000);
    expect(await drain(e, u.userId, first + BUNDLE_MS - 1)).toEqual({
      sent: 0,
      next: first + BUNDLE_MS,
    });
    expect(await drain(e, u.userId, first + BUNDLE_MS)).toEqual({
      sent: 1,
      next: null,
    });
    expect(toApns(sent)).toHaveLength(4);
  });
});

// ------------------------------------------- #4579 token lifecycle

describe("a device follows the token it registered with (#4579)", () => {
  const tokenIdOf = (deviceToken: string) =>
    env.DB.prepare("select token_id from apns_devices where device_token = ?")
      .bind(deviceToken)
      .first<{ token_id: string | null }>()
      .then((r) => r?.token_id);
  const listIds = async (cookie: string | null) =>
    (
      (await (await call(cookie, R.meApnsDevices)).json()) as {
        items: { id: string }[];
      }
    ).items.map((i) => i.id);

  async function withToken() {
    const u = await phoneOnlyBase();
    const pat = await createPat(env as unknown as Env, u.u.userId, "ios");
    const b = body();
    const r = await register(pat.token, b);
    expect(r.status).toBe(201);
    return { ...u, pat, b, id: ((await r.json()) as { id: string }).id };
  }
  async function phoneOnlyBase() {
    const u = await mk(`lc-${newId().slice(0, 5)}`);
    await putPrefs(ON(), u.userId, prefs());
    return { u };
  }

  it("a PAT registration stores the token id; a browser stores null", async () => {
    const { u, pat, b } = await withToken();
    expect(await tokenIdOf(b.deviceToken)).toBe(pat.id);
    const bb = body();
    expect((await register(u.cookie, bb)).status).toBe(201);
    expect(await tokenIdOf(bb.deviceToken)).toBeNull();
  });

  it("revoked through /api/v1/tokens/:id: no push, gone from the list, row removed", async () => {
    const { u, pat, id } = await withToken();
    const sent = fakeApple();
    await queue(ON(), u.userId, item("ask:lc1"), T0);
    expect((await drain(ON(), u.userId, T0)).sent).toBe(1);
    expect(await listIds(u.cookie)).toEqual([id]);
    const del = await call(u.cookie, `/api/v1/tokens/${pat.id}`, {
      method: "DELETE",
    });
    expect(del.status).toBe(204);
    expect(await listIds(u.cookie)).toEqual([]);
    sent.length = 0;
    await queue(ON(), u.userId, item("ask:lc2"), T0 + BUNDLE_MS * 2);
    await drain(ON(), u.userId, T0 + BUNDLE_MS * 2);
    expect(toApns(sent)).toHaveLength(0);
    expect(await rows(u.userId)).toEqual([]);
  });

  it("the token row deleted outright: same", async () => {
    const { u, pat } = await withToken();
    const sent = fakeApple();
    await env.DB.prepare("delete from tokens where id = ?").bind(pat.id).run();
    expect(await listIds(u.cookie)).toEqual([]);
    await queue(ON(), u.userId, item("ask:lc3"), T0);
    await drain(ON(), u.userId, T0);
    expect(toApns(sent)).toHaveLength(0);
    expect(await rows(u.userId)).toEqual([]);
  });

  it("re-registering with a new token sets the new token id and sends again", async () => {
    const { u, pat, b } = await withToken();
    await env.DB.prepare("update tokens set revoked_at = ? where id = ?")
      .bind(T0, pat.id)
      .run();
    expect(await listIds(u.cookie)).toEqual([]);
    const pat2 = await createPat(env as unknown as Env, u.userId, "ios2");
    expect((await register(pat2.token, b)).status).toBe(201);
    expect(await tokenIdOf(b.deviceToken)).toBe(pat2.id);
    expect(await listIds(u.cookie)).toHaveLength(1);
    const sent = fakeApple();
    await queue(ON(), u.userId, item("ask:lc4"), T0);
    expect((await drain(ON(), u.userId, T0)).sent).toBe(1);
    expect(toApns(sent)).toHaveLength(1);
  });

  it("null token id rows (a browser, or before the migration) are untouched", async () => {
    const { u, b } = await phoneOnly();
    await env.DB.prepare(
      "update apns_devices set token_id = null where device_token = ?",
    )
      .bind(b.deviceToken)
      .run();
    const sent = fakeApple();
    expect(await listIds(u.cookie)).toHaveLength(1);
    await queue(ON(), u.userId, item("ask:lc5"), T0);
    expect((await drain(ON(), u.userId, T0)).sent).toBe(1);
    expect(toApns(sent)).toHaveLength(1);
  });

  it("a late DELETE from the old token can't remove the newer enrollment (#4604)", async () => {
    const { u, pat, b, id } = await withToken();
    const patB = await createPat(env as unknown as Env, u.userId, "ios-b");
    expect((await register(patB.token, b)).status).toBe(201);
    expect(await tokenIdOf(b.deviceToken)).toBe(patB.id);
    const late = await call(pat.token, `${R.meApnsDevices}/${id}`, {
      method: "DELETE",
    });
    expect(late.status).toBe(404);
    expect(await listIds(u.cookie)).toEqual([id]);
    expect(await tokenIdOf(b.deviceToken)).toBe(patB.id);
    const own = await call(patB.token, `${R.meApnsDevices}/${id}`, {
      method: "DELETE",
    });
    expect(own.status).toBe(204);
    expect(await listIds(u.cookie)).toEqual([]);
  });

  it("a browser DELETE removes the row whatever its token_id (#4604)", async () => {
    const { u, id } = await withToken();
    const del = await call(u.cookie, `${R.meApnsDevices}/${id}`, {
      method: "DELETE",
    });
    expect(del.status).toBe(204);
    expect(await listIds(u.cookie)).toEqual([]);
  });
});

it("opens a system Ask for review on iPhone without a one-tap approval or machine details (#4730)", async () => {
  const on = E("mobile.apns_push=true,asks.system=true,artifacts.streams=true");
  const { u } = await phoneOnly({ lockScreenDetail: true });
  const { row, href } = await pendingStreamAsk(on, u.userId, T0);
  const sent = fakeApple();
  await rawQueuePush(on, [u.userId], systemPushItem(row), T0);
  expect((await drain(on, u.userId, T0)).sent).toBe(1);
  const deliveries = toApns(sent);
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]?.body).toMatchObject({ url: href });
  expect(deliveries[0]?.body).not.toHaveProperty("approval");
  expect(deliveries[0]?.body.aps).not.toHaveProperty("category");
  expect(JSON.stringify(deliveries[0]?.body)).not.toMatch(
    /Private|private-stream/i,
  );
});
