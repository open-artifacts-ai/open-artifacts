import { env } from "cloudflare:workers";
import { AUTH, InviteInfoSchema } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { signInviteLink } from "../src/auth/invite-link.js";
import type { Env } from "../src/env.js";
import { inviteMember } from "../src/services/members.js";
import { getUser } from "../src/services/users.js";
import { direct, mailer, seedUser, uniq } from "./auth-helpers.js";
import { type FakeGoogle, fakeGoogle } from "./fixtures/fake-google.js";

// #5958: the named invite page and the full no-access page, behind
// `auth.v10_screens`.
const app = createApp();
const APP = "http://app.localhost";
const DAY = 86_400_000;

const on = (over: Partial<Env> = {}) =>
  direct({ FLAG_OVERRIDES: "auth.v10_screens=true", ...over });

let pending: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (p: Promise<unknown>) => void pending.push(p),
  passThroughOnException() {},
} as never;
let ip = 0;

const call = (e: Env, path: string, init: RequestInit = {}) =>
  app.fetch(new Request(`${APP}${path}`, init), e, ctx);

const requestCode = (e: Env, body: unknown) =>
  call(e, AUTH.codeRequest, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-oa-request": "1",
      "sec-fetch-site": "same-origin",
      "cf-connecting-ip": `198.51.100.${++ip}`,
    },
    body: JSON.stringify(body),
  });

const info = (e: Env, token: string) =>
  call(e, `${AUTH.inviteInfo}?t=${encodeURIComponent(token)}`);

async function invited(e: Env = on()) {
  const inviterId = await seedUser(uniq("maya"), "owner");
  await env.DB.prepare("update users set display_name = ? where id = ?")
    .bind("Maya Chen", inviterId)
    .run();
  const inviter = await getUser(e, inviterId);
  if (!inviter) throw new Error("missing seeded inviter");
  const email = uniq("dana");
  const member = await inviteMember(e, inviter as never, {
    email,
    role: "member",
  });
  const row = await env.DB.prepare(
    "select invited_at as invitedAt from users where id = ?",
  )
    .bind(member.id)
    .first<{ invitedAt: number }>();
  const invitedAt = row?.invitedAt as number;
  return {
    email,
    id: member.id,
    invitedAt,
    inviter,
    token: await signInviteLink(e, member.id, invitedAt),
  };
}

beforeEach(() => {
  pending = [];
});
afterEach(async () => {
  await Promise.allSettled(pending);
  vi.restoreAllMocks();
});

describe("flag off (default)", () => {
  it("both routes are 404, a code by invite is refused, the email link is plain", async () => {
    const mail = mailer();
    const e = direct(mail.env);
    const { email, token } = await invited(e);
    expect((await info(e, token)).status).toBe(404);
    expect((await call(e, AUTH.refused)).status).toBe(404);
    expect((await requestCode(e, { invite: token })).status).toBe(400);
    const sent = mail.sent.find((m) => m.to === email);
    expect(sent?.text).toContain("/sign-in");
    expect(sent?.text).not.toContain("invite=");
  });
});

describe("named invite", () => {
  it("the email links the signed invite, which names the inviter and masks the address with bullets", async () => {
    const mail = mailer();
    const e = on(mail.env);
    const { email, token } = await invited(e);
    expect(mail.sent.find((m) => m.to === email)?.text).toContain(
      `/sign-in?invite=${encodeURIComponent(token)}`,
    );
    const res = await info(e, token);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = InviteInfoSchema.parse(await res.json());
    expect(body).toMatchObject({
      status: "active",
      inviter: "Maya Chen",
      maskedEmail: "d\u2022\u2022\u2022@a.com",
      methods: ["google", "email"],
    });
    expect(JSON.stringify(body)).not.toContain(email);
  });

  it("a forged, altered, legacy or unknown token says nothing", async () => {
    const { id, invitedAt, token } = await invited();
    const forged = await signInviteLink(
      { SESSION_SECRET: "another-secret-that-is-32-chars-long!!" },
      id,
      invitedAt,
    );
    for (const t of [
      "",
      "x",
      `${id}.AAAAAAAAAAAAAAAAAAAAAA`,
      `${id}.${invitedAt}.AAAAAAAAAAAAAAAAAAAAAA`,
      forged,
      `${token}x`,
    ])
      expect((await info(on(), t)).status).toBe(404);
    expect((await requestCode(on(), { invite: forged })).status).toBe(400);
  });

  it.each([
    ["signed in", "update users set last_seen_at = 1 where id = ?"],
    ["removed", "update users set status = 'removed' where id = ?"],
    ["never invited", "update users set invited_at = null where id = ?"],
  ])("a %s row is no longer an invite", async (_, sql) => {
    const { id, token } = await invited();
    await env.DB.prepare(sql).bind(id).run();
    expect((await info(on(), token)).status).toBe(404);
    expect((await requestCode(on(), { invite: token })).status).toBe(400);
  });

  it("a lapsed invite says expired within the grace window, refuses code requests, and 404s after the grace window", async () => {
    const e = on();
    const { id } = await invited(e);
    const lapsedAt = Date.now() - 31 * DAY;
    await env.DB.prepare("update users set invited_at = ? where id = ?")
      .bind(lapsedAt, id)
      .run();
    const lapsedToken = await signInviteLink(e, id, lapsedAt);
    const res = await info(e, lapsedToken);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "expired",
      workspace: expect.any(String),
    });
    // Lapsed invite token must NOT enter the code request flow.
    expect((await requestCode(e, { invite: lapsedToken })).status).toBe(400);

    // Past the 30-day post-lapse grace window (>60 days total), expired stops disclosing workspace.
    const staleAt = Date.now() - 62 * DAY;
    await env.DB.prepare("update users set invited_at = ? where id = ?")
      .bind(staleAt, id)
      .run();
    const staleToken = await signInviteLink(e, id, staleAt);
    expect((await info(e, staleToken)).status).toBe(404);
    expect((await requestCode(e, { invite: staleToken })).status).toBe(400);
  });

  it("re-inviting supersedes the old link across lapse and activates only the new link", async () => {
    const mail = mailer();
    const e = on(mail.env);
    const { email, id, inviter } = await invited(e);
    // Simulate original link lapsing.
    const oldAt = Date.now() - 31 * DAY;
    await env.DB.prepare("update users set invited_at = ? where id = ?")
      .bind(oldAt, id)
      .run();
    const oldToken = await signInviteLink(e, id, oldAt);
    expect(await (await info(e, oldToken)).json()).toEqual({
      status: "expired",
      workspace: expect.any(String),
    });

    // Re-invite the same email.
    await inviteMember(e, inviter as never, { email, role: "member" });
    const row = await env.DB.prepare(
      "select invited_at as invitedAt from users where id = ?",
    )
      .bind(id)
      .first<{ invitedAt: number }>();
    const newAt = row?.invitedAt as number;
    expect(newAt).toBeGreaterThan(oldAt);
    const newToken = await signInviteLink(e, id, newAt);

    // Old link MUST stay dead (404 + 400 on code request) — never revived!
    expect((await info(e, oldToken)).status).toBe(404);
    expect((await requestCode(e, { invite: oldToken })).status).toBe(400);

    // New link is active and works for code requests.
    const fresh = await info(e, newToken);
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toMatchObject({
      status: "active",
      inviter: "Maya Chen",
    });
    expect((await requestCode(e, { invite: newToken })).status).toBe(202);
  });

  it("rapid retry within the mail cooldown keeps the delivered email link and original inviter intact", async () => {
    const mail = mailer();
    const e = on(mail.env);
    const { email, id, invitedAt } = await invited(e);
    expect(mail.sent).toHaveLength(1);
    const mailedToken = new URL(
      mail.sent[0]?.html.match(
        /https:\/\/[^"]+\/sign-in\?invite=[^"&]+/,
      )?.[0] ?? "",
    ).searchParams.get("invite") as string;
    expect(mailedToken).toBeTruthy();

    // A DIFFERENT admin retries during the 10-minute cooldown: no second email
    // is sent, invited_at stays put, and invited_by stays Maya Chen!
    const otherAdminId = await seedUser(uniq("alex"), "admin");
    await env.DB.prepare("update users set display_name = ? where id = ?")
      .bind("Alex Rivera", otherAdminId)
      .run();
    const otherAdmin = await getUser(e, otherAdminId);
    const retry = await inviteMember(e, otherAdmin as never, {
      email,
      role: "member",
    });
    expect(retry.emailed).toBe(false);
    expect(mail.sent).toHaveLength(1);
    const row = await env.DB.prepare(
      "select invited_at as invitedAt from users where id = ?",
    )
      .bind(id)
      .first<{ invitedAt: number }>();
    expect(row?.invitedAt).toBe(invitedAt);
    const res = await info(e, mailedToken);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: "active",
      inviter: "Maya Chen",
    });
  });

  it("overlapping re-invites at a fixed clock send exactly 1 replacement email and never move invited_at backward", async () => {
    const mail = mailer();
    const e = on(mail.env);
    const fixedNow = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    const { email, id, inviter } = await invited(e);

    // Age past cooldown (lapsed), then fire two overlapping re-invites at the exact same clock.
    const oldAt = fixedNow - 31 * DAY;
    await env.DB.prepare("update users set invited_at = ? where id = ?")
      .bind(oldAt, id)
      .run();
    const oldToken = await signInviteLink(e, id, oldAt);

    const results = await Promise.all([
      inviteMember(e, inviter as never, { email, role: "member" }),
      inviteMember(e, inviter as never, { email, role: "member" }),
    ]);

    const row = await env.DB.prepare(
      "select invited_at as invitedAt from users where id = ?",
    )
      .bind(id)
      .first<{ invitedAt: number }>();
    expect(row?.invitedAt).toBe(fixedNow);
    expect((await info(e, oldToken)).status).toBe(404);

    // Atomic cooldown gate: exactly ONE of the two concurrent callers sent an email!
    expect(results.filter((r) => r.emailed)).toHaveLength(1);
    expect(mail.sent.slice(1)).toHaveLength(1);
    const tok = new URL(
      mail.sent[1]?.html.match(
        /https:\/\/[^"]+\/sign-in\?invite=[^"&]+/,
      )?.[0] ?? "",
    ).searchParams.get("invite") as string;
    const r = await info(e, tok);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      status: "active",
      inviter: "Maya Chen",
    });

    // A delayed older clock never moves invited_at backward.
    vi.spyOn(Date, "now").mockReturnValue(fixedNow - 5_000);
    const delayed = await inviteMember(e, inviter as never, {
      email,
      role: "member",
    });
    expect(delayed.emailed).toBe(false);
    const afterDelayed = await env.DB.prepare(
      "select invited_at as invitedAt from users where id = ?",
    )
      .bind(id)
      .first<{ invitedAt: number }>();
    expect(afterDelayed?.invitedAt).toBe(fixedNow);
  });

  it("a code by invite goes to the invited address only", async () => {
    const mail = mailer();
    const e = on(mail.env);
    const { email, token } = await invited(e);
    const res = await requestCode(e, { invite: token });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      maskedEmail: "d***@a.com",
    });
    await Promise.all(pending);
    expect(mail.codeFor(email)).toMatch(/^\d{8}$/);
  });
});

describe("refused account", () => {
  let g: FakeGoogle;
  beforeEach(async () => {
    g = await fakeGoogle();
  });

  async function refusedRoundTrip(e: Env, email: string) {
    const start = await call(e, `${AUTH.loginGoogle}?next=%2F`);
    const u = new URL(start.headers.get("location") as string);
    const state = start.headers.getSetCookie().find((c) => /oa_oidc_/.test(c));
    const code = g.issueCode(
      { nonce: u.searchParams.get("nonce"), email, hd: undefined },
      u.searchParams.get("code_challenge") as string,
    );
    return call(
      e,
      `${AUTH.callbackGoogle}?state=${u.searchParams.get("state")}&code=${code}`,
      { headers: { cookie: state?.split(";")[0] ?? "" } },
    );
  }

  it("the refusal keeps the address in this browser only, never in the URL", async () => {
    const email = uniq("stranger", "gmail.com");
    const e = on({ AUTH_DOMAINS: "" });
    const res = await refusedRoundTrip(e, email);
    expect(res.headers.get("location")).toContain("error=no_access");
    expect(res.headers.get("location")).not.toContain("stranger");
    const set = res.headers
      .getSetCookie()
      .find((c) => c.startsWith("oa_refused="));
    expect(set).toMatch(/HttpOnly/);
    expect(set).not.toContain("stranger");
    const read = await call(e, AUTH.refused, {
      headers: { cookie: set?.split(";")[0] ?? "" },
    });
    expect(await read.json()).toEqual({ email });
    expect(await (await call(e, AUTH.refused)).json()).toEqual({});
    const bad = await call(e, AUTH.refused, {
      headers: { cookie: "oa_refused=AAAAAAAAAAAAAAAAAAAAAAAA" },
    });
    expect(await bad.json()).toEqual({});
  });
});
