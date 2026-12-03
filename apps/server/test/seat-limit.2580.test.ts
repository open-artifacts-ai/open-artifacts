// #2580: the domain join's seat limit. A new member by the join is refused
// once the members billed reach the limit; invites, guests and existing rows
// never are; the owners get one email a day at most; the owner sets the limit
// (audited), and an install with none gets members + 10 the first time.
import { env } from "cloudflare:workers";
import {
  AUTH,
  CodeVerifyFailureDetailsSchema,
  LoginSettingsSchema,
  R,
  SEAT_LIMIT_HEADROOM,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { authConfig } from "../src/auth/config.js";
import { memberCount } from "../src/billing/seats.js";
import type { Env } from "../src/env.js";
import { userActor } from "../src/services/audit.js";
import { admit } from "../src/services/identity.js";
import {
  readSeatLimit,
  SEAT_LIMIT_KEY,
  SEAT_LIMIT_MAILED_KEY,
  seatLimitRefused,
  setSeatLimit,
} from "../src/services/seat-limit.js";
import { direct, mailer, seedUser, trial, uniq } from "./auth-helpers.js";
import { fetchAndWait, login } from "./helpers.js";

const app = createApp();

const google = (email: string) => ({
  provider: "google" as const,
  subject: `sub-${crypto.randomUUID()}`,
  email,
  name: "Maya Chen",
  tenant: "a.com",
  hd: "a.com",
});

const clear = () =>
  env.DB.prepare("delete from settings where key in (?1, ?2)")
    .bind(SEAT_LIMIT_KEY, SEAT_LIMIT_MAILED_KEY)
    .run();

let ownerId = "";
beforeEach(async () => {
  await clear();
  if (!ownerId) ownerId = (await login(uniq("own", "x.com"), "owner")).userId;
});

/** Sets the limit to the members now plus `room` (0: full). */
const limitAt = async (room: number) => {
  const n = (await memberCount(env)) + room;
  await setSeatLimit(direct(), n, userActor(ownerId));
  return n;
};

const ownerEmail = async () =>
  (
    await env.DB.prepare("select email from users where id = ?")
      .bind(ownerId)
      .first<{ email: string }>()
  )?.email ?? "";

describe("Google: a new member by the domain join", () => {
  it("is admitted under the limit", async () => {
    await limitAt(1);
    const e = direct();
    expect(await admit(e, authConfig(e), google(uniq("maya")))).toMatchObject({
      ok: true,
      user: { role: "member" },
    });
  });

  it("at the limit: refused, not added, and the owners told once a day", async () => {
    const limit = await limitAt(0);
    const m = mailer();
    const e = { ...direct(), ...m.env } as Env;
    const maya = uniq("maya");
    const before = await memberCount(env);
    expect(await admit(e, authConfig(e), google(maya))).toEqual({
      ok: false,
      reason: "seat_limit",
    });
    expect(
      await env.DB.prepare("select 1 from users where email = ?")
        .bind(maya)
        .first(),
    ).toBeNull();
    expect(await memberCount(env)).toBe(before);
    const to = await ownerEmail();
    const mails = m.sent.filter((x) => x.to === to);
    expect(mails).toHaveLength(1);
    expect(mails[0]?.subject).toMatch(
      /^Someone couldn't join .+: seat limit reached$/,
    );
    expect(mails[0]?.text).toContain(
      `${maya} tried to join through your email domain, but`,
    );
    expect(mails[0]?.text).toContain(
      `is at its limit of ${limit} members. Invite them, or raise the limit in Settings, Login.`,
    );
    expect(mails[0]?.text).not.toContain("—");
    // A second refusal the same day sends nothing more.
    expect(await admit(e, authConfig(e), google(uniq("leo")))).toMatchObject({
      reason: "seat_limit",
    });
    expect(m.sent.filter((x) => x.to === to)).toHaveLength(1);
  });

  it("never blocks an invited member, and a member who already has a row signs in again", async () => {
    await limitAt(0);
    const e = direct();
    const invited = uniq("inv");
    await seedUser(invited, "member");
    const id = google(invited);
    expect(await admit(e, authConfig(e), id)).toMatchObject({
      ok: true,
      user: { role: "member" },
    });
    expect(await admit(e, authConfig(e), id)).toMatchObject({
      ok: true,
    });
  });
});

describe("email code: a new member by the domain join", () => {
  // Trials ask for Turnstile; this one passes.
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        success: true,
        hostname: "app.localhost",
        action: "code_request",
      }),
    );
  });
  afterEach(() => vi.restoreAllMocks());
  let n = 0;
  const post = async (e: Env, path: string, body: unknown, cookie?: string) => {
    const ip = `198.51.100.${90 + (n++ % 100)}`;
    return fetchAndWait(
      app,
      new Request(`http://app.localhost${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-oa-request": "1",
          "sec-fetch-site": "same-origin",
          "cf-connecting-ip": ip,
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }),
      e,
    );
  };
  const pendingOf = (r: Response) =>
    r.headers
      .getSetCookie()
      .find((c) => c.startsWith("oa_code="))
      ?.split(";")[0];

  it("at the limit: the verified code is refused with seat_limit and no row is made", async () => {
    await limitAt(0);
    const m = mailer();
    const e = {
      ...trial(),
      ...m.env,
    } as Env;
    const maya = uniq("codejoin");
    const req = await post(e, AUTH.codeRequest, {
      email: maya,
      next: "/",
      turnstileToken: "ok",
    });
    expect(req.status).toBe(202);
    const v = await post(
      e,
      AUTH.codeVerify,
      { code: m.codeFor(maya) },
      pendingOf(req),
    );
    expect(v.status).toBe(401);
    const body = (await v.json()) as { error: { details: unknown } };
    expect(CodeVerifyFailureDetailsSchema.parse(body.error.details)).toEqual({
      reason: "seat_limit",
    });
    expect(
      await env.DB.prepare("select 1 from users where email = ?")
        .bind(maya)
        .first(),
    ).toBeNull();
  });

  it("under the limit: the code signs them in as a member", async () => {
    await limitAt(1);
    const m = mailer();
    const e = {
      ...trial(),
      ...m.env,
    } as Env;
    const maya = uniq("codeok");
    const req = await post(e, AUTH.codeRequest, {
      email: maya,
      next: "/",
      turnstileToken: "ok",
    });
    const v = await post(
      e,
      AUTH.codeVerify,
      { code: m.codeFor(maya) },
      pendingOf(req),
    );
    expect(v.status).toBe(200);
  });
});

describe("the limit itself", () => {
  it("an install with none gets members + 10 the first time the join is used, and keeps it", async () => {
    expect(await readSeatLimit(env)).toBeNull();
    const n = await memberCount(env);
    const e = direct();
    expect(await admit(e, authConfig(e), google(uniq("first")))).toMatchObject({
      ok: true,
    });
    expect(await readSeatLimit(env)).toBe(n + SEAT_LIMIT_HEADROOM);
    await admit(e, authConfig(e), google(uniq("second")));
    expect(await readSeatLimit(env)).toBe(n + SEAT_LIMIT_HEADROOM);
  });

  it("the owners' email day is claimed once, so two refusals at once send one", async () => {
    const m = mailer();
    const e = { ...direct(), ...m.env } as Env;
    const now = Date.UTC(2026, 11, 3, 12);
    await Promise.all([
      seatLimitRefused(e, uniq("p1"), 5, now),
      seatLimitRefused(e, uniq("p2"), 5, now),
    ]);
    const to = await ownerEmail();
    expect(m.sent.filter((x) => x.to === to)).toHaveLength(1);
    // The next UTC day may tell them again.
    await seatLimitRefused(e, uniq("p3"), 5, now + 86_400_000);
    expect(m.sent.filter((x) => x.to === to)).toHaveLength(2);
  });

  const put = (cookie: string, body: unknown) =>
    fetchAndWait(
      app,
      new Request(`http://app.localhost${R.loginSeatLimit}`, {
        method: "PUT",
        headers: {
          cookie,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      direct(),
    );

  it("PUT seat-limit: the owner sets it, audited; GET shows it with the member count", async () => {
    const own = await login(uniq("own2", "x.com"), "owner");
    const r = await put(own.cookie, { seatLimit: 15 });
    expect(r.status).toBe(200);
    const s = LoginSettingsSchema.parse(await r.json());
    expect(s.seatLimit).toBe(15);
    expect(s.members).toBe(await memberCount(env));
    const row = await env.DB.prepare(
      "select actor_id a, detail d from audit_events where action = 'settings.change' order by at desc limit 1",
    ).first<{ a: string; d: string }>();
    expect(row?.a).toBe(own.userId);
    expect(JSON.parse(row?.d ?? "{}")).toEqual({
      changes: { seatLimit: { from: null, to: 15 } },
    });
  });

  it("PUT seat-limit: an admin or member gets 404; a bad number is 400", async () => {
    const admin = await login(uniq("adm", "x.com"), "admin");
    expect((await put(admin.cookie, { seatLimit: 15 })).status).toBe(404);
    const member = await login(uniq("mem", "x.com"), "member");
    expect((await put(member.cookie, { seatLimit: 15 })).status).toBe(404);
    const own = await login(uniq("own3", "x.com"), "owner");
    for (const seatLimit of [0, -1, 1.5, 100_001, "15"])
      expect((await put(own.cookie, { seatLimit })).status).toBe(400);
    expect(await readSeatLimit(env)).toBeNull();
  });
});
