import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type CapReason, type Member, newId } from "@oa/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { withCap } from "../src/auth/authz.js";
import { authConfig } from "../src/auth/config.js";
import { createPat } from "../src/auth/pat.js";
import { setProviderEnabled } from "../src/auth/provider-sessions.js";
import type { VerifiedIdentity } from "../src/auth/providers/types.js";
import type { Env } from "../src/env.js";
import { oauthApi } from "../src/mcp/oauth-api.js";
import type { UserPresence } from "../src/runtime/presence.js";
import { admit, codeEligibility } from "../src/services/identity.js";
import { identityLinkStmts } from "../src/services/users.js";
import {
  direct,
  completeIdentityResetFixture as resetIdentity,
  seedShare,
  seedUser,
  trial,
  uniq,
} from "./auth-helpers.js";

// P2 Task 5: admission, linking and code eligibility.
const one = async <T>(sql: string, ...b: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...b)
    .first<T>()) as T;
const count = async (sql: string, ...b: unknown[]) =>
  (await one<{ n: number }>(`select count(*) n from ${sql}`, ...b)).n;
const subjectOf = async (userId: string) =>
  (
    await one<{ s: string } | null>(
      "select subject s from identities where user_id = ? and provider = 'google'",
      userId,
    )
  )?.s ?? null;
const rowOf = (id: string) =>
  one<{ email: string; role: string; e: number }>(
    "select email, role, session_epoch e from users where id = ?",
    id,
  );
const g = (o: Partial<VerifiedIdentity> = {}): VerifiedIdentity => ({
  provider: "google",
  emailVerified: true,
  subject: `sub-${crypto.randomUUID()}`,
  email: uniq("bob"),
  name: "Bob",
  tenant: "a.com",
  ...o,
});
const cfg = (over: Partial<Env> = {}) => authConfig(direct(over));
// Actors carry their cap (null = uncapped), as getUser sets it.
const actor = (role: Member["role"], cap: CapReason | null = null) =>
  withCap({ id: `actor-${role}`, role } as Member, cap);
const admin = actor("admin");
const ownerActor = actor("owner");

describe("admit (Google)", () => {
  it("an admin demotion racing the login sticks (role promoted in SQL)", async () => {
    const id = g();
    const userId = await seedUser(id.email, "admin", { googleSub: id.subject });
    // The demotion lands between admit's read and touch's write: the first
    // batch through this DB runs it first.
    let raced = false;
    const DB = new Proxy(env.DB, {
      get(t, k) {
        if (k === "batch")
          return async (s: D1PreparedStatement[]) => {
            if (!raced) {
              raced = true;
              await t
                .prepare("update users set role = 'member' where id = ?")
                .bind(userId)
                .run();
            }
            return t.batch(s);
          };
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const e = { ...env, DB } as Env;
    const r = await admit(e, cfg(), id);
    expect(raced).toBe(true);
    expect(r).toMatchObject({ ok: true, user: { role: "member" } });
    expect((await rowOf(userId)).role).toBe("member");
  });

  it("a user suspended mid-login is refused, with no auth.signin row", async () => {
    const id = g();
    const userId = await seedUser(id.email, "member", {
      googleSub: id.subject,
    });
    let raced = false;
    const DB = new Proxy(env.DB, {
      get(t, k) {
        if (k === "batch")
          return async (s: D1PreparedStatement[]) => {
            if (!raced) {
              raced = true;
              await t
                .prepare("update users set status = 'suspended' where id = ?")
                .bind(userId)
                .run();
            }
            return t.batch(s);
          };
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const r = await admit({ ...env, DB } as Env, cfg(), id);
    expect(raced).toBe(true);
    expect(r).toEqual({ ok: false, reason: "removed" });
    expect(
      await count(
        "audit_events where target_id = ? and action = 'auth.signin'",
        userId,
      ),
    ).toBe(0);
  });

  it("a guest logging in with a verified Google identity stays a guest (#2590)", async () => {
    const id = g();
    const userId = await seedUser(id.email, "guest", { googleSub: id.subject });
    await seedShare(id.email);
    expect(await admit(env, cfg(), id)).toMatchObject({
      ok: true,
      user: { role: "guest" },
    });
    expect((await rowOf(userId)).role).toBe("guest");
  });

  it("no user, join member: creates a member and links (google, sub)", async () => {
    const id = g();
    const r = await admit(env, cfg(), id);
    expect(r).toMatchObject({
      ok: true,
      user: { email: id.email, role: "member" },
    });
    if (!r.ok) throw new Error();
    expect(await subjectOf(r.user.id)).toBe(id.subject);
  });

  it("no user, join invite: no_access, nothing written", async () => {
    const id = g();
    expect(await admit(env, cfg({ AUTH_DOMAIN_JOIN: "invite" }), id)).toEqual({
      ok: false,
      reason: "no_access",
    });
    expect(await count("users where email = ?", id.email)).toBe(0);
  });

  it("OWNER_EMAIL is created as owner even with join invite", async () => {
    const email = uniq("boss");
    const e = direct({ AUTH_DOMAIN_JOIN: "invite", OWNER_EMAIL: email });
    const r = await admit(e, authConfig(e), g({ email }));
    expect(r).toMatchObject({ ok: true, user: { role: "owner" } });
  });

  it("an existing (Access or invited) user keeps their id and gets linked", async () => {
    const email = uniq("old");
    const uid = await seedUser(email, "admin");
    const id = g({ email });
    const r = await admit(env, cfg(), id);
    expect(r).toMatchObject({ ok: true, user: { id: uid, role: "admin" } });
    expect(await subjectOf(uid)).toBe(id.subject);
  });

  it("the same sub logs in again as the same user", async () => {
    const id = g();
    const a = await admit(env, cfg(), id);
    const b = await admit(env, cfg(), id);
    expect(a.ok && b.ok && a.user.id === b.user.id).toBe(true);
  });

  it("a different sub with the same email: identity_conflict", async () => {
    const email = uniq("recycled");
    await seedUser(email, "member", { googleSub: `S1-${email}` });
    expect(
      await admit(env, cfg(), g({ email, subject: `S2-${email}` })),
    ).toEqual({
      ok: false,
      reason: "identity_conflict",
    });
  });

  it("a P3-synced identity (subject = Directory user id) logs in as that row", async () => {
    const email = uniq("synced");
    const dir = `1122334455${Math.floor(Math.random() * 1e6)}`;
    const uid = await seedUser(email, "member", { googleSub: dir });
    const r = await admit(env, cfg(), g({ email, subject: dir }));
    expect(r.ok && r.user.id).toBe(uid);
  });

  it("email drift updates users.email when the new address is free", async () => {
    const email = uniq("bob");
    const sub = `drift-${email}`;
    const uid = await seedUser(email, "member", { googleSub: sub });
    const moved = uniq("robert");
    await admit(env, cfg(), g({ subject: sub, email: moved }));
    expect((await rowOf(uid)).email).toBe(moved);
  });

  it("email drift keeps the old email when the new one is taken", async () => {
    const email = uniq("bob");
    const sub = `drift2-${email}`;
    const uid = await seedUser(email, "member", { googleSub: sub });
    const taken = uniq("taken");
    await seedUser(taken, "member");
    const r = await admit(env, cfg(), g({ subject: sub, email: taken }));
    expect(r.ok).toBe(true);
    expect((await rowOf(uid)).email).toBe(email);
  });

  it("email drift never moves a user onto OWNER_EMAIL", async () => {
    const email = uniq("bob");
    const sub = `drift3-${email}`;
    const uid = await seedUser(email, "member", { googleSub: sub });
    const boss = uniq("boss");
    const e = direct({ OWNER_EMAIL: boss });
    const r = await admit(e, authConfig(e), g({ subject: sub, email: boss }));
    expect(r).toMatchObject({ ok: true, user: { role: "member" } });
    expect(await rowOf(uid)).toMatchObject({ email, role: "member" });
  });

  it("OWNER_EMAIL is not promoted to owner while an owner row exists", async () => {
    await seedUser(uniq("owner"), "owner");
    const boss = uniq("boss");
    const uid = await seedUser(boss, "member", { googleSub: `B-${boss}` });
    const e = direct({ OWNER_EMAIL: boss });
    const r = await admit(
      e,
      authConfig(e),
      g({ subject: `B-${boss}`, email: boss }),
    );
    expect(r).toMatchObject({ ok: true, user: { role: "member" } });
    expect((await rowOf(uid)).role).toBe("member");
  });

  it("an OWNER_EMAIL first login is a member while an owner row exists", async () => {
    await seedUser(uniq("owner"), "owner");
    const boss = uniq("boss");
    const e = direct({ OWNER_EMAIL: boss });
    const r = await admit(e, authConfig(e), g({ email: boss }));
    expect(r).toMatchObject({ ok: true, user: { role: "member" } });
    if (!r.ok) throw new Error();
    expect((await rowOf(r.user.id)).role).toBe("member");
  });

  it("OWNER_EMAIL has no special path once an owner exists: join invite → no_access", async () => {
    await seedUser(uniq("owner"), "owner");
    const boss = uniq("boss");
    const e = direct({ AUTH_DOMAIN_JOIN: "invite", OWNER_EMAIL: boss });
    expect(await admit(e, authConfig(e), g({ email: boss }))).toEqual({
      ok: false,
      reason: "no_access",
    });
    expect(await count("users where email = ?", boss)).toBe(0);
  });

  it("a guest row on an alias email domain is not linked by hd alone (needs_code, #2520 M1)", async () => {
    const email = uniq("g", "alias.com");
    const uid = await seedUser(email, "guest");
    await seedShare(email);
    const r = await admit(env, cfg(), g({ email }));
    expect(r).toEqual({ ok: false, reason: "needs_code" });
    expect((await rowOf(uid)).role).toBe("guest");
    expect(await subjectOf(uid)).toBeNull();
  });

  it("tenant outside the domains: tenant", async () => {
    expect(await admit(env, cfg(), g({ tenant: "b.com" }))).toEqual({
      ok: false,
      reason: "tenant",
    });
    expect(await admit(env, cfg(), g({ tenant: null }))).toEqual({
      ok: false,
      reason: "tenant",
    });
  });

  it("a linked user who is suspended or removed: removed", async () => {
    for (const status of ["suspended", "removed"]) {
      const email = uniq(status);
      const sub = `st-${email}`;
      await seedUser(email, "member", { googleSub: sub, status });
      expect(await admit(env, cfg(), g({ email, subject: sub }))).toEqual({
        ok: false,
        reason: "removed",
      });
    }
  });

  it("recycled email: a removed row is never linked by email or re-created", async () => {
    const email = uniq("gone");
    await seedUser(email, "member", { status: "removed" });
    expect(await admit(env, cfg(), g({ email }))).toEqual({
      ok: false,
      reason: "removed",
    });
    expect(await count("users where email = ?", email)).toBe(1);
    expect(
      await count(
        "identities i join users u on u.id = i.user_id where u.email = ?",
        email,
      ),
    ).toBe(0);
  });

  it("concurrent first logins create one user and one identity", async () => {
    const id = g();
    const rs = await Promise.all([
      admit(env, cfg(), id),
      admit(env, cfg(), id),
    ]);
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(await count("users where email = ?", id.email)).toBe(1);
    expect(await count("identities where subject = ?", id.subject)).toBe(1);
  });

  it("a non-ASCII email is no_access", async () => {
    expect(await admit(env, cfg(), g({ email: "bøb@a.com" }))).toEqual({
      ok: false,
      reason: "no_access",
    });
  });
});

// #3087 slice 1: a provider other than Google or Access is link-only. "github"
// stands in for any of them.
describe("admit (link-only provider)", () => {
  beforeEach(() =>
    setProviderEnabled(env, "github", true, { kind: "system", id: null }),
  );
  const gh = (o: Partial<VerifiedIdentity> = {}): VerifiedIdentity => ({
    provider: "github",
    emailVerified: true,
    subject: `gh-${crypto.randomUUID()}`,
    email: uniq("gh"),
    name: "Gee",
    tenant: null,
    ...o,
  });
  const linkTo = (userId: string, provider: string, subject: string) =>
    env.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at) values (?, ?, '', ?, ?)",
    )
      .bind(provider, subject, userId, Date.now())
      .run();
  const linksOf = (userId: string) =>
    count("identities where user_id = ?", userId);

  it("an unverified first attempt has the same result before and after an invite", async () => {
    const id = gh({ emailVerified: false });
    const first = await admit(env, cfg(), id);
    const uid = await seedUser(id.email, "member");
    expect(await admit(env, cfg(), id)).toEqual(first);
    expect(first).toEqual({ ok: false, reason: "needs_code" });
    expect(await linksOf(uid)).toBe(0);
    expect(
      await count("users where id=? and last_seen_at is not null", uid),
    ).toBe(0);
  });

  it("a linked subject signs in as that user, keeping its role", async () => {
    const id = gh();
    const uid = await seedUser(id.email, "admin");
    await linkTo(uid, "github", id.subject);
    expect(await admit(env, cfg(), id)).toMatchObject({
      ok: true,
      user: { id: uid, role: "admin" },
    });
  });

  it("a linked subject never follows email drift", async () => {
    const id = gh();
    const uid = await seedUser(id.email, "member");
    await linkTo(uid, "github", id.subject);
    const moved = uniq("ghmoved");
    expect(await admit(env, cfg(), { ...id, email: moved })).toMatchObject({
      ok: true,
      user: { id: uid },
    });
    expect((await rowOf(uid)).email).toBe(id.email);
  });

  it("a linked subject signs in with no email this time (stable id alone)", async () => {
    const id = gh();
    const uid = await seedUser(id.email, "member");
    await linkTo(uid, "github", id.subject);
    expect(await admit(env, cfg(), { ...id, email: "" })).toMatchObject({
      ok: true,
      user: { id: uid, email: id.email },
    });
  });

  it("an unlinked identity with no email: needs_code", async () => {
    const id = gh();
    await seedUser(id.email, "member");
    expect(await admit(env, cfg(), { ...id, email: "" })).toEqual({
      ok: false,
      reason: "needs_code",
    });
  });

  it("a linked user who is suspended: removed", async () => {
    const id = gh();
    const uid = await seedUser(id.email, "member", { status: "suspended" });
    await linkTo(uid, "github", id.subject);
    expect(await admit(env, cfg(), id)).toEqual({
      ok: false,
      reason: "removed",
    });
  });

  it("unlinked, no row: needs_code, even where Google would join a member", async () => {
    const id = gh({ tenant: "a.com" });
    expect(await admit(env, cfg(), id)).toEqual({
      ok: false,
      reason: "needs_code",
    });
    expect(await count("users where email = ?", id.email)).toBe(0);
  });

  it("unlinked, an active row: needs_code, verified email; nothing linked", async () => {
    const id = gh();
    const uid = await seedUser(id.email, "member");
    expect(await admit(env, cfg(), id)).toEqual({
      ok: false,
      reason: "needs_code",
    });
    expect(await linksOf(uid)).toBe(0);
  });

  it("no tenant rule: a tenant outside the domains is not refused as tenant", async () => {
    const id = gh({ tenant: "other.com" });
    await seedUser(id.email, "member");
    expect(await admit(env, cfg(), id)).toEqual({
      ok: false,
      reason: "needs_code",
    });
  });

  it("unlinked, a suspended or removed row: needs_code", async () => {
    for (const status of ["suspended", "removed"]) {
      const id = gh();
      await seedUser(id.email, "member", { status });
      expect(await admit(env, cfg(), id)).toEqual({
        ok: false,
        reason: "needs_code",
      });
    }
  });

  it("unlinked, a lapsed invite: needs_code", async () => {
    const id = gh({ tenant: "a.com" });
    const uid = await seedUser(id.email, "member");
    await env.DB.prepare(
      "update users set invited_at = ?, last_seen_at = null where id = ?",
    )
      .bind(Date.now() - 40 * 86_400_000, uid)
      .run();
    expect(await admit(env, cfg(), id)).toEqual({
      ok: false,
      reason: "needs_code",
    });
  });

  it("the row has another subject for this provider: needs_code", async () => {
    const id = gh();
    const uid = await seedUser(id.email, "member");
    await linkTo(uid, "github", `other-${id.subject}`);
    expect(await admit(env, cfg(), id)).toEqual({
      ok: false,
      reason: "needs_code",
    });
  });

  it("another provider's link is no conflict, either way", async () => {
    const id = gh();
    const uid = await seedUser(id.email, "member", {
      googleSub: `g-${id.subject}`,
    });
    expect(await admit(env, cfg(), id)).toEqual({
      ok: false,
      reason: "needs_code",
    });
    const email = uniq("both");
    const u2 = await seedUser(email, "member");
    await linkTo(u2, "github", `gh2-${email}`);
    const google = g({ email });
    expect(await admit(env, cfg(), google)).toMatchObject({
      ok: true,
      user: { id: u2 },
    });
    expect(await subjectOf(u2)).toBe(google.subject);
    expect(await linksOf(uid)).toBe(1);
  });

  it("a guest with a share stays a guest; one with no share left is refused", async () => {
    const id = gh();
    const uid = await seedUser(id.email, "guest");
    await linkTo(uid, "github", id.subject);
    expect(await admit(env, cfg(), id)).toEqual({
      ok: false,
      reason: "no_access",
    });
    await seedShare(id.email);
    expect(await admit(env, cfg(), id)).toMatchObject({
      ok: true,
      user: { id: uid, role: "guest" },
    });
  });
});

describe("identityLinkStmts", () => {
  const run = (provider: "google" | "github", email: string, subject: string) =>
    env.DB.batch<{ id: string; status: string; subject: string | null }>(
      identityLinkStmts(env, {
        provider,
        email,
        name: null,
        role: "member",
        subject,
        tenant: "",
        now: Date.now(),
      }),
    );

  it("four statements for any provider, the read-back at [2]", () => {
    for (const provider of ["google", "github"] as const)
      expect(
        identityLinkStmts(env, {
          provider,
          email: "x@a.com",
          name: null,
          role: "member",
          subject: "s",
          tenant: "",
          now: 0,
        }),
      ).toHaveLength(4);
  });

  it("a non-Google provider never creates a row", async () => {
    const email = uniq("nocreate");
    const out = await run("github", email, `s-${email}`);
    expect(out[2]?.results).toEqual([]);
    expect(await count("users where email = ?", email)).toBe(0);
    expect(await count("identities where subject = ?", `s-${email}`)).toBe(0);
  });

  it("links an existing active row under its provider and leaves google_relink alone", async () => {
    const email = uniq("ghlink");
    const uid = await seedUser(email, "member");
    await env.DB.prepare("update users set google_relink = 1 where id = ?")
      .bind(uid)
      .run();
    const out = await run("github", email, `s-${email}`);
    expect(out[2]?.results[0]).toMatchObject({
      id: uid,
      subject: `s-${email}`,
    });
    expect(
      await one<{ p: string }>(
        "select provider p from identities where user_id = ?",
        uid,
      ),
    ).toEqual({ p: "github" });
    expect(
      await one<{ r: number }>(
        "select google_relink r from users where id = ?",
        uid,
      ),
    ).toEqual({ r: 1 });
  });
});

describe("codeEligibility", () => {
  const kind = async (e: Env, email: string) =>
    (await codeEligibility(env, authConfig(e), email)).kind;

  // #3184: every active row at its exact address, its own role, Google on
  // or off, linked or not, in the domains or out.
  it("a Google-linked member keeps their role (trial and Google install)", async () => {
    const email = uniq("linked");
    const uid = await seedUser(email, "member", { googleSub: `L-${email}` });
    const want = { kind: "member", userId: uid, role: "member" };
    expect(await codeEligibility(env, authConfig(trial()), email)).toEqual(
      want,
    );
    expect(await codeEligibility(env, authConfig(direct()), email)).toEqual(
      want,
    );
  });
  it("a domain member row is eligible while Google is on", async () => {
    const email = uniq("dom");
    const uid = await seedUser(email, "member");
    expect(await codeEligibility(env, authConfig(direct()), email)).toEqual({
      kind: "member",
      userId: uid,
      role: "member",
    });
  });
  it("outside-domain owner and admin rows keep their role", async () => {
    for (const role of ["owner", "admin"] as const) {
      const email = uniq(role, "x.com");
      const uid = await seedUser(email, role, { googleSub: `L-${email}` });
      for (const e of [direct(), trial()])
        expect(await codeEligibility(env, authConfig(e), email)).toEqual({
          kind: "member",
          userId: uid,
          role,
        });
    }
  });
  it("an invited member outside the domains: a member, Google on or off", async () => {
    const email = uniq("member", "x.com");
    const uid = await seedUser(email, "member");
    const want = { kind: "member", userId: uid, role: "member" };
    expect(await codeEligibility(env, authConfig(direct()), email)).toEqual(
      want,
    );
    expect(await codeEligibility(env, authConfig(trial()), email)).toEqual(
      want,
    );
  });
  it("a new login-domain address is still ineligible while Google is on", async () => {
    expect(await kind(direct(), uniq("newdom"))).toBe("none");
  });
  it("only the exact invited address: another address at that domain is not the member", async () => {
    const email = uniq("exact", "x.com");
    await seedUser(email, "member");
    expect(await kind(direct(), `other.${email}`)).toBe("none");
  });
  it("an invited guest is a guest", async () => {
    const email = uniq("guest", "x.com");
    const uid = await seedUser(email, "guest");
    expect(await codeEligibility(env, authConfig(direct()), email)).toEqual({
      kind: "guest",
      userId: uid,
    });
  });
  it("a shared address with no row is a guest", async () => {
    const email = uniq("shared", "x.com");
    await seedShare(email);
    expect(await codeEligibility(env, authConfig(direct()), email)).toEqual({
      kind: "guest",
      userId: null,
    });
  });
  it("an uninvited address is ineligible", async () => {
    expect(await kind(direct(), uniq("nobody", "x.com"))).toBe("none");
  });
  it("trial: a domain owner keeps their role", async () => {
    const email = uniq("own");
    const uid = await seedUser(email, "owner");
    expect(await codeEligibility(env, authConfig(trial()), email)).toEqual({
      kind: "member",
      userId: uid,
      role: "owner",
    });
  });
  it("trial: a new domain address joins as member only with join member", async () => {
    const email = uniq("newbie");
    expect(await codeEligibility(env, authConfig(trial()), email)).toEqual({
      kind: "member",
      userId: null,
      role: "member",
    });
    expect(await kind(trial({ AUTH_DOMAIN_JOIN: "invite" }), email)).toBe(
      "none",
    );
  });
  it("a removed or suspended row's address is ineligible", async () => {
    for (const status of ["removed", "suspended"])
      for (const role of ["guest", "member", "admin", "owner"] as const) {
        const email = uniq(`${status}-${role}`, "x.com");
        await seedUser(email, role, { status });
        expect(await kind(direct(), email)).toBe("none");
      }
  });
  it("garbage is ineligible", async () => {
    expect(await kind(direct(), "not-an-email")).toBe("none");
  });
});

describe("resetIdentity", () => {
  // Reset rechecks the actual current administrator, not an invented Member id.
  beforeEach(async () => {
    for (const role of ["owner", "admin"] as const)
      await env.DB.prepare(
        "insert or ignore into users(id,email,name,role,created_at) values(?,?,?,?,?)",
      )
        .bind(
          `actor-${role}`,
          `reset-actor-${role}@example.test`,
          role,
          role,
          Date.now(),
        )
        .run();
  });
  const pats = (uid: string) =>
    count("tokens where user_id = ? and revoked_at is null", uid);
  const grants = async (uid: string) =>
    (await oauthApi(env).listUserGrants(uid)).items.length;
  const grant = async (userId: string) => {
    const o = oauthApi(env);
    const c = await o.createClient({
      redirectUris: ["https://agent.example/cb"],
      tokenEndpointAuthMethod: "none",
    });
    await o.completeAuthorization({
      request: {
        responseType: "code",
        clientId: c.clientId,
        redirectUri: "https://agent.example/cb",
        scope: [],
        state: "s",
        codeChallenge: "c".repeat(43),
        codeChallengeMethod: "S256",
      },
      userId,
      metadata: {},
      scope: [],
      props: { userId },
    });
  };

  it("removes the Google link, bumps the epoch, revokes PATs and grants", async () => {
    const email = uniq("reset");
    const uid = await seedUser(email, "member", { googleSub: `R-${email}` });
    await createPat(env, uid, "t");
    await grant(uid);
    expect(await pats(uid)).toBe(1);
    expect(await grants(uid)).toBe(1);
    await resetIdentity(env, admin, uid);
    expect(await subjectOf(uid)).toBeNull();
    expect((await rowOf(uid)).e).toBe(1);
    expect(await pats(uid)).toBe(0);
    expect(await grants(uid)).toBe(0);
  });

  it("marks the row google_relink; the user's own Google login that links next clears it", async () => {
    const email = uniq("relink");
    const uid = await seedUser(email, "member", { googleSub: `RL-${email}` });
    const flag = async () =>
      (
        await one<{ f: number }>(
          "select google_relink f from users where id = ?",
          uid,
        )
      ).f;
    expect(await flag()).toBe(0);
    await resetIdentity(env, admin, uid);
    expect(await flag()).toBe(1);
    const sub = `RL2-${email}`;
    const r = await admit(env, cfg(), g({ email, subject: sub }));
    expect(r).toMatchObject({ ok: true, user: { id: uid } });
    expect(await subjectOf(uid)).toBe(sub);
    expect(await flag()).toBe(0);
  });

  it("resets only the named provider's link; Google's link and google_relink stay (#3087)", async () => {
    const email = uniq("rgh");
    const uid = await seedUser(email, "member", { googleSub: `RG-${email}` });
    await env.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at) values ('github', ?, '', ?, ?)",
    )
      .bind(`gh-${email}`, uid, Date.now())
      .run();
    await createPat(env, uid, "t");
    await env.DB.prepare(
      "insert into bus_machines (id, user_id, label, token_hash, created_at, last_used_at) values (?, ?, 'm', ?, ?, ?)",
    )
      .bind(`bm-${email}`, uid, `h-${email}`, Date.now(), Date.now())
      .run();
    const links = async (provider: string) =>
      count("identities where user_id = ? and provider = ?", uid, provider);
    const gatewayGrant = newId();
    await env.DB.prepare(
      "insert into gateway_grants(grant_id,user_id,first_seen_at,last_seen_at) values (?,?,1,1)",
    )
      .bind(gatewayGrant, uid)
      .run();
    await resetIdentity(env, admin, uid, undefined, "github");
    expect(
      (
        await env.DB.prepare(
          "select revoked_at from gateway_grants where grant_id=?",
        )
          .bind(gatewayGrant)
          .first<{ revoked_at: number | null }>()
      )?.revoked_at,
    ).toEqual(expect.any(Number));
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind("gateway_revoked:" + uid)
        .first<string>("value"),
    ).not.toBeNull();
    expect(await links("github")).toBe(0);
    expect(await links("google")).toBe(1);
    expect(await subjectOf(uid)).toBe(`RG-${email}`);
    expect(
      (
        await one<{ f: number }>(
          "select google_relink f from users where id = ?",
          uid,
        )
      ).f,
    ).toBe(0);
    expect((await rowOf(uid)).e).toBe(1);
    expect(await pats(uid)).toBe(0);
    expect(
      await count("bus_machines where user_id = ? and revoked_at is null", uid),
    ).toBe(0);
  });

  it("a provider with no link on the row: not found, nothing changes (#3087)", async () => {
    const email = uniq("rnone");
    const uid = await seedUser(email, "member", { googleSub: `RN-${email}` });
    await expect(
      resetIdentity(env, admin, uid, undefined, "microsoft"),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await subjectOf(uid)).toBe(`RN-${email}`);
    expect((await rowOf(uid)).e).toBe(0);
  });

  it("revokes the user's live sockets (UserPresence revokedAt set, P3 T7)", async () => {
    const email = uniq("live");
    const uid = await seedUser(email, "member", { googleSub: `L-${email}` });
    await resetIdentity(env, admin, uid);
    const ns = env.USER_PRESENCE;
    if (!ns) throw new Error("USER_PRESENCE unbound");
    const at = await runInDurableObject(
      ns.get(ns.idFromName(uid)) as unknown as DurableObjectStub<UserPresence>,
      (p) => p.revokedAt(),
    );
    expect(at).toEqual(expect.any(Number));
  });

  it("a grant (KV) failure fails the reset before D1 changes; a retry completes it", async () => {
    const email = uniq("kv");
    const uid = await seedUser(email, "member", { googleSub: `K-${email}` });
    await createPat(env, uid, "t");
    const boom = () => {
      throw new Error("kv down");
    };
    const kv = { get: boom, list: boom, put: boom, delete: boom };
    await expect(
      resetIdentity({ ...env, OAUTH_KV: kv } as unknown as Env, admin, uid),
    ).rejects.toThrow("kv down");
    expect(await subjectOf(uid)).toBe(`K-${email}`);
    expect((await rowOf(uid)).e).toBe(0);
    expect(await pats(uid)).toBe(1);
    await resetIdentity(env, admin, uid);
    expect(await subjectOf(uid)).toBeNull();
    expect(await pats(uid)).toBe(0);
  });

  it("an owner may reset; a member or guest may not (404, nothing changed)", async () => {
    const email = uniq("victim");
    const uid = await seedUser(email, "member", { googleSub: `V-${email}` });
    await createPat(env, uid, "t");
    for (const role of ["member", "guest"] as const)
      await expect(resetIdentity(env, actor(role), uid)).rejects.toMatchObject({
        code: "not_found",
      });
    expect(await subjectOf(uid)).toBe(`V-${email}`);
    expect((await rowOf(uid)).e).toBe(0);
    expect(await pats(uid)).toBe(1);
    await resetIdentity(env, ownerActor, uid);
    expect(await subjectOf(uid)).toBeNull();
  });

  it("admin → admin: 403 owner_only, nothing changed", async () => {
    const email = uniq("peer");
    const uid = await seedUser(email, "admin", { googleSub: `P-${email}` });
    await createPat(env, uid, "t");
    await grant(uid);
    await expect(resetIdentity(env, admin, uid)).rejects.toMatchObject({
      code: "owner_only",
    });
    expect(await subjectOf(uid)).toBe(`P-${email}`);
    expect((await rowOf(uid)).e).toBe(0);
    expect(await pats(uid)).toBe(1);
    expect(await grants(uid)).toBe(1);
  });

  it("owner → admin: resets", async () => {
    const email = uniq("adm");
    const uid = await seedUser(email, "admin", { googleSub: `A-${email}` });
    await createPat(env, uid, "t");
    await resetIdentity(env, ownerActor, uid);
    expect(await subjectOf(uid)).toBeNull();
    expect((await rowOf(uid)).e).toBe(1);
    expect(await pats(uid)).toBe(0);
  });

  it("admin → member: resets", async () => {
    const email = uniq("mem");
    const uid = await seedUser(email, "member", { googleSub: `M-${email}` });
    await resetIdentity(env, admin, uid);
    expect(await subjectOf(uid)).toBeNull();
  });

  it("admin → admin or owner without a link: 403 owner_only too (no link oracle); owner → unlinked admin: 404", async () => {
    for (const role of ["admin", "owner"] as const) {
      const uid = await seedUser(uniq(`bare${role}`), role);
      await expect(resetIdentity(env, admin, uid)).rejects.toMatchObject({
        code: "owner_only",
      });
    }
    const uid = await seedUser(uniq("bareadm2"), "admin");
    await expect(resetIdentity(env, ownerActor, uid)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("a capped admin can't reset at all (404, members.manage under the cap)", async () => {
    const email = uniq("capmem");
    const uid = await seedUser(email, "member", { googleSub: `CM-${email}` });
    await expect(
      resetIdentity(env, actor("admin", "restricted"), uid),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await subjectOf(uid)).toBe(`CM-${email}`);
  });

  it("target promoted to admin between the precheck and the batch: 403 owner_only, D1 unchanged", async () => {
    const email = uniq("race");
    const uid = await seedUser(email, "member", { googleSub: `Q-${email}` });
    await createPat(env, uid, "t");
    // revokeAllGrants (KV) runs between the precheck and the D1 batch.
    const promote = () =>
      env.DB.prepare("update users set role = 'admin' where id = ?")
        .bind(uid)
        .run();
    const kv = new Proxy(env.OAUTH_KV, {
      get(t, k) {
        const v = Reflect.get(t, k);
        if (k !== "list" || typeof v !== "function") return v;
        return async (...a: unknown[]) => {
          await promote();
          return v.apply(t, a);
        };
      },
    });
    await expect(
      resetIdentity({ ...env, OAUTH_KV: kv } as Env, admin, uid),
    ).rejects.toMatchObject({ code: "owner_only" });
    expect((await rowOf(uid)).role).toBe("admin");
    expect(await subjectOf(uid)).toBe(`Q-${email}`);
    expect((await rowOf(uid)).e).toBe(0);
    expect(await pats(uid)).toBe(1);
    expect(await count("audit_events where target_id = ?", uid)).toBe(0);
  });

  it("admin → owner: 403 owner_only; owner → self: 404 (never the owner's link)", async () => {
    const email = uniq("own2");
    const uid = await seedUser(email, "owner", { googleSub: `O2-${email}` });
    await expect(resetIdentity(env, admin, uid)).rejects.toMatchObject({
      code: "owner_only",
    });
    await expect(
      resetIdentity(
        env,
        withCap({ id: uid, role: "owner" } as Member, null),
        uid,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await subjectOf(uid)).toBe(`O2-${email}`);
  });

  // members.manage is checked under the cap first (#553), so a capped owner
  // is refused before manageAdmins: 404, as on every members route.
  it("a capped owner can't reset an admin (manageAdmins needs uncapped): refused, 404", async () => {
    const email = uniq("capadm");
    const uid = await seedUser(email, "admin", { googleSub: `C-${email}` });
    await expect(
      resetIdentity(env, actor("owner", "restricted"), uid),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await subjectOf(uid)).toBe(`C-${email}`);
    expect((await rowOf(uid)).e).toBe(0);
  });

  it("revokes the member's PATs", async () => {
    const email = uniq("resetpat");
    const uid = await seedUser(email, "member", { googleSub: `RP-${email}` });
    await createPat(env, uid, "t");
    await resetIdentity(env, admin, uid);
    expect(
      await count("tokens where user_id = ? and revoked_at is null", uid),
    ).toBe(0);
  });
  it("never the owner's link; 404 when there is no link; no epoch bump or PAT revoke then", async () => {
    const email = uniq("owner");
    const uid = await seedUser(email, "owner", { googleSub: `O-${email}` });
    await createPat(env, uid, "t");
    await grant(uid);
    // An admin acting on the owner: 403 owner_only (#475).
    await expect(resetIdentity(env, admin, uid)).rejects.toMatchObject({
      code: "owner_only",
    });
    expect(await subjectOf(uid)).toBe(`O-${email}`);
    expect((await rowOf(uid)).e).toBe(0);
    expect(await pats(uid)).toBe(1);
    expect(await grants(uid)).toBe(1);
    const bare = await seedUser(uniq("bare"), "member");
    await createPat(env, bare, "t");
    await expect(resetIdentity(env, admin, bare)).rejects.toMatchObject({
      code: "not_found",
    });
    expect((await rowOf(bare)).e).toBe(0);
    expect(await pats(bare)).toBe(1);
  });
});

describe("user inserts", () => {
  it("every user insert in src goes through services/users.ts", () => {
    const src = (
      import.meta as unknown as {
        glob: (p: string, o: object) => Record<string, string>;
      }
    ).glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true });
    const offenders = Object.entries(src)
      .filter(([f]) => !f.endsWith("/services/users.ts"))
      .filter(([, text]) =>
        /\.insert\(users\)|insert\s+into\s+users\b/i.test(text),
      )
      .map(([f]) => f);
    expect(Object.keys(src).length).toBeGreaterThan(20);
    expect(offenders).toEqual([]);
  });
});

// Google with no AUTH_DOMAINS (self-serve Gmail): admission is by OWNER_EMAIL
// and invites only. An empty list must never mean "any Google account".
describe("admit (Google, no domains)", () => {
  const e = (over: Partial<Env> = {}) =>
    direct({ AUTH_DOMAINS: "", AUTH_DOMAIN_JOIN: "invite", ...over });
  const gm = (o: Partial<VerifiedIdentity> = {}) =>
    g({ tenant: null, email: uniq("p", "gmail.com"), ...o });

  it("a random Gmail account that is not invited is refused", async () => {
    const id = gm();
    expect(await admit(env, authConfig(e()), id)).toEqual({
      ok: false,
      reason: "no_access",
    });
    expect(await count("users where email = ?", id.email)).toBe(0);
  });

  it("AUTH_DOMAIN_JOIN=member with no domains still refuses (no domain join)", async () => {
    const id = gm();
    const c = authConfig(e({ AUTH_DOMAIN_JOIN: "member" }));
    expect(await admit(env, c, id)).toEqual({
      ok: false,
      reason: "no_access",
    });
  });

  it("a hd claim does not admit when there are no domains", async () => {
    const id = gm({ tenant: "evil.com" });
    expect(await admit(env, authConfig(e()), id)).toEqual({
      ok: false,
      reason: "no_access",
    });
  });

  it("the owner email is admitted as owner", async () => {
    const owner = uniq("me", "gmail.com");
    const x = e({ OWNER_EMAIL: owner });
    // Other tests in this file seed owners into the shared D1.
    await env.DB.exec("update users set role = 'admin' where role = 'owner'");
    const r = await admit(x, authConfig(x), gm({ email: owner }));
    expect(r).toMatchObject({ ok: true, user: { role: "owner" } });
  });

  it("an invited member is admitted and linked", async () => {
    const id = gm();
    await seedUser(id.email, "member");
    const r = await admit(env, authConfig(e()), id);
    expect(r).toMatchObject({ ok: true, user: { email: id.email } });
  });

  it("an invited guest stays a guest (not promoted without a tenant)", async () => {
    const id = gm();
    const uid = await seedUser(id.email, "guest");
    await env.DB.prepare("update users set invited_at = ? where id = ?")
      .bind(Date.now(), uid)
      .run();
    const r = await admit(env, authConfig(e()), id);
    expect(r).toMatchObject({ ok: true, user: { role: "guest" } });
  });

  it("an invited Workspace address (hd = its domain) is admitted; tenant stays null", async () => {
    const id = gm({ email: uniq("w", "acme.com"), hd: "acme.com" });
    await seedUser(id.email, "member");
    expect(await admit(env, authConfig(e()), id)).toMatchObject({
      ok: true,
      user: { email: id.email },
    });
  });

  it("an uninvited Gmail account is refused", async () => {
    expect(await admit(env, authConfig(e()), gm())).toEqual({
      ok: false,
      reason: "no_access",
    });
  });
});
