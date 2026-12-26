import { env } from "cloudflare:workers";
import { AUTH, InviteInfoSchema } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { signInviteLink } from "../src/auth/invite-link.js";
import type { Env } from "../src/env.js";
import { inviteMember } from "../src/services/members.js";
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
  const inviter = await env.DB.prepare(
    "select id, email, name, role from users where id = ?",
  )
    .bind(inviterId)
    .first();
  const email = uniq("dana");
  const member = await inviteMember(e, inviter as never, {
    email,
    role: "member",
  });
  return { email, id: member.id, token: await signInviteLink(e, member.id) };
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
  it("the email links the signed invite, which names the inviter and masks the address", async () => {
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
      maskedEmail: `d***@a.com`,
      methods: ["google", "email"],
    });
    expect(JSON.stringify(body)).not.toContain(email);
  });

  it("a forged, altered or unknown token says nothing", async () => {
    const { id, token } = await invited();
    const forged = await signInviteLink(
      { SESSION_SECRET: "another-secret-that-is-32-chars-long!!" },
      id,
    );
    for (const t of [
      "",
      "x",
      `${id}.AAAAAAAAAAAAAAAAAAAAAA`,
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

  it("a lapsed invite says expired and nothing about the person", async () => {
    const { id, token } = await invited();
    await env.DB.prepare("update users set invited_at = ? where id = ?")
      .bind(Date.now() - 31 * DAY, id)
      .run();
    const body = await (await info(on(), token)).json();
    expect(body).toEqual({ status: "expired", workspace: expect.any(String) });
  });

  it("a code by invite goes to the invited address only", async () => {
    const mail = mailer();
    const e = on(mail.env);
    const { email, token } = await invited(e);
    const res = await requestCode(e, { invite: token });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ maskedEmail: `d***@a.com` });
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
