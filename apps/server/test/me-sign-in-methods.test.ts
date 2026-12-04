// #3087 slice 7: Me › Sign-in methods (GET R.meSignInMethods, DELETE R.meSignInMethod).
import { env } from "cloudflare:workers";
import type { Member } from "@oa/shared";
import {
  newId,
  R,
  SignInMethodRemovedSchema,
  SignInMethodsSchema,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import {
  type SessionProvider,
  sessionCookieName,
  signSession,
} from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import { directoryAllowsLinkedSignIn } from "../src/services/directory.js";
import { api, login } from "./helpers.js";

const app = createApp();
const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

const googleEmailEnv = (): Env => ({
  ...E,
  AUTH_PROVIDERS: "google,email",
  AUTH_DOMAINS: "acme.test",
  GOOGLE_CLIENT_ID: "cid",
  GOOGLE_CLIENT_SECRET: "csec",
  EMAIL: { send: async () => {} } as unknown as Env["EMAIL"],
  EMAIL_FROM: "noreply@acme.test",
});

const trialEmailEnv = (): Env => ({
  ...E,
  AUTH_PROVIDERS: "email",
  AUTH_DOMAINS: "acme.test",
  EMAIL_CODE_DOMAIN: "on",
  TURNSTILE_SITE_KEY: "site",
  TURNSTILE_SECRET: "secret",
  EMAIL: { send: async () => {} } as unknown as Env["EMAIL"],
  EMAIL_FROM: "noreply@acme.test",
});

const googleOnlyEnv = (): Env => ({
  ...E,
  AUTH_PROVIDERS: "google",
  AUTH_DOMAINS: "acme.test",
  GOOGLE_CLIENT_ID: "cid",
  GOOGLE_CLIENT_SECRET: "csec",
});

async function cookieFor(
  userId: string,
  provider: SessionProvider,
  extra?: { tenant?: string; invitedMember?: boolean; stale?: boolean },
): Promise<string> {
  const row = await E.DB.prepare(
    "select session_epoch e from users where id = ?",
  )
    .bind(userId)
    .first<{ e: number }>();
  const token = await signSession(E, userId, Date.now(), {
    provider,
    epoch: row?.e ?? 0,
    ...(extra?.tenant ? { tenant: extra.tenant } : {}),
    ...(extra?.invitedMember ? { invitedMember: true } : {}),
    // A fresh forced sign-in (#1372): removal requires one (#3774).
    ...(extra?.stale ? {} : { authAt: Date.now() }),
  });
  return `${sessionCookieName(E)}=${token}`;
}

async function linkIdentity(
  userId: string,
  provider: string,
  subject: string,
  createdAt = 1_700_000_000_000,
): Promise<void> {
  await E.DB.prepare(
    "insert into identities (provider, subject, tenant, user_id, created_at) values (?, ?, '', ?, ?)",
  )
    .bind(provider, subject, userId, createdAt)
    .run();
}

async function epochOf(userId: string): Promise<number> {
  const row = await E.DB.prepare(
    "select session_epoch e from users where id = ?",
  )
    .bind(userId)
    .first<{ e: number }>();
  return row?.e ?? -1;
}

describe("GET /api/v1/me/sign-in-methods", () => {
  it("lists a Google-linked member's identity with linkedAt and current=true", async () => {
    const u = await login(`g-${tag}@acme.test`, "member");
    const ts = 1_710_000_000_000;
    await linkIdentity(u.userId, "google", `sub-g-${tag}`, ts);
    const cookie = await cookieFor(u.userId, "google", { tenant: "acme.test" });

    const r = await api(app, R.meSignInMethods, cookie, {}, googleEmailEnv());
    expect(r.status).toBe(200);
    const body = SignInMethodsSchema.parse(await r.json());
    expect(body).toEqual({
      methods: [
        {
          provider: "google",
          linkedAt: new Date(ts).toISOString(),
          current: true,
          usable: true,
          removable: true,
        },
        // #3215: every active row may sign in by email code on this install.
        {
          provider: "email",
          linkedAt: null,
          current: false,
          usable: true,
          removable: false,
        },
      ],
    });
  });

  it("includes email only when email codes are offered and the user is eligible", async () => {
    // 1. Unlinked guest outside domains with email codes on -> email listed, current=true on code session.
    const g = await login(`guest-${tag}@outside.test`, "guest");
    const gCodeCookie = await cookieFor(g.userId, "code");
    const r1 = await api(
      app,
      R.meSignInMethods,
      gCodeCookie,
      {},
      googleEmailEnv(),
    );
    expect(r1.status).toBe(200);
    expect(SignInMethodsSchema.parse(await r1.json())).toEqual({
      methods: [
        {
          provider: "email",
          linkedAt: null,
          current: true,
          usable: true,
          removable: false,
        },
      ],
    });

    // 2. Same guest when email codes are NOT offered -> email omitted.
    const gAccessCookie = await cookieFor(g.userId, "access");
    const r2 = await api(
      app,
      R.meSignInMethods,
      gAccessCookie,
      {},
      googleOnlyEnv(),
    );
    expect(r2.status).toBe(200);
    expect(SignInMethodsSchema.parse(await r2.json())).toEqual({
      methods: [],
    });

    // 3. Trial domain member (EMAIL_CODE_DOMAIN=on, no Google) -> email listed.
    const m = await login(`trial-${tag}@acme.test`, "member");
    const mCodeCookie = await cookieFor(m.userId, "code", {
      tenant: "acme.test",
    });
    const r3 = await api(
      app,
      R.meSignInMethods,
      mCodeCookie,
      {},
      trialEmailEnv(),
    );
    expect(r3.status).toBe(200);
    expect(SignInMethodsSchema.parse(await r3.json())).toEqual({
      methods: [
        {
          provider: "email",
          linkedAt: null,
          current: true,
          usable: true,
          removable: false,
        },
      ],
    });

    // 4. Domain member on a Google+email install: since #3215 every active
    // row may sign in by code, so email is listed (not current on Access).
    const mAccessCookie = await cookieFor(m.userId, "access");
    const r4 = await api(
      app,
      R.meSignInMethods,
      mAccessCookie,
      {},
      googleEmailEnv(),
    );
    expect(r4.status).toBe(200);
    expect(SignInMethodsSchema.parse(await r4.json())).toEqual({
      methods: [
        {
          provider: "email",
          linkedAt: null,
          current: false,
          usable: true,
          removable: false,
        },
      ],
    });
  });

  it("allows PAT reads with current=false and rejects unauthenticated with 401", async () => {
    const u = await login(`pat-${tag}@acme.test`, "member");
    const ts = 1_710_000_000_000;
    await linkIdentity(u.userId, "google", `sub-pat-${tag}`, ts);
    const pat = (await createPat(E, u.userId, "methods-read")).token;

    const rPat = await api(app, R.meSignInMethods, pat, {}, googleEmailEnv());
    expect(rPat.status).toBe(200);
    expect(SignInMethodsSchema.parse(await rPat.json())).toEqual({
      methods: [
        {
          provider: "google",
          linkedAt: new Date(ts).toISOString(),
          current: false,
          usable: true,
          removable: true,
        },
        {
          provider: "email",
          linkedAt: null,
          current: false,
          usable: true,
          removable: false,
        },
      ],
    });

    const rAnon = await api(app, R.meSignInMethods, null, {}, googleEmailEnv());
    expect(rAnon.status).toBe(401);
  });
});

describe("DELETE /api/v1/me/sign-in-methods/:provider", () => {
  it("deletes a second method, bumps session_epoch, audits without subject, and signs out", async () => {
    const u = await login(`two-${tag}@acme.test`, "member");
    const secretSub = `secret-github-sub-${tag}`;
    await linkIdentity(
      u.userId,
      "google",
      `sub-two-g-${tag}`,
      1_710_000_000_000,
    );
    await linkIdentity(u.userId, "github", secretSub, 1_710_000_100_000);
    const cookie = await cookieFor(u.userId, "google", { tenant: "acme.test" });
    const epochBefore = await epochOf(u.userId);

    const r = await api(
      app,
      R.meSignInMethod("github"),
      cookie,
      { method: "DELETE" },
      googleEmailEnv(),
    );
    expect(r.status).toBe(200);
    expect(SignInMethodRemovedSchema.parse(await r.json())).toEqual({
      signedOut: true,
    });
    expect(r.headers.get("set-cookie")).toContain("Max-Age=0");

    // github row removed, google row kept.
    const rows = (
      await E.DB.prepare(
        "select provider from identities where user_id = ? order by provider",
      )
        .bind(u.userId)
        .all<{ provider: string }>()
    ).results;
    expect(rows).toEqual([{ provider: "google" }]);

    // session_epoch bumped and old cookie is now dead.
    expect(await epochOf(u.userId)).toBe(epochBefore + 1);
    const after = await api(
      app,
      R.meSignInMethods,
      cookie,
      {},
      googleEmailEnv(),
    );
    expect(after.status).toBe(401);

    // Audit row recorded with provider only, never the subject.
    const audits = (
      await E.DB.prepare(
        "select action, target_type, target_id, actor_id, detail from audit_events where actor_id = ? and action = 'auth.method_removed'",
      )
        .bind(u.userId)
        .all<{
          action: string;
          target_type: string;
          target_id: string;
          actor_id: string;
          detail: string;
        }>()
    ).results;
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "auth.method_removed",
      target_type: "user",
      target_id: u.userId,
      actor_id: u.userId,
    });
    expect(JSON.parse(audits[0]?.detail ?? "{}")).toEqual({
      provider: "github",
    });
    expect(audits[0]?.detail).not.toContain(secretSub);
  });

  it("refuses deleting the last method with 409 last_method", async () => {
    const u = await login(`last-${tag}@acme.test`, "member");
    await linkIdentity(u.userId, "google", `sub-last-${tag}`);
    const cookie = await cookieFor(u.userId, "google", { tenant: "acme.test" });
    const epochBefore = await epochOf(u.userId);

    const r = await api(
      app,
      R.meSignInMethod("google"),
      cookie,
      { method: "DELETE" },
      googleOnlyEnv(),
    );
    expect(r.status).toBe(409);
    const body = (await r.json()) as {
      error: { code: string; details?: { reason?: string } };
    };
    expect(body.error.code).toBe("conflict");
    expect(body.error.details).toEqual({ reason: "last_method" });

    // Row still exists, epoch unchanged, no audit row written.
    const row = await E.DB.prepare(
      "select provider from identities where user_id = ?",
    )
      .bind(u.userId)
      .first<{ provider: string }>();
    expect(row?.provider).toBe("google");
    expect(await epochOf(u.userId)).toBe(epochBefore);
    const auditRow = await E.DB.prepare(
      "select id from audit_events where actor_id = ? and action = 'auth.method_removed'",
    )
      .bind(u.userId)
      .first();
    expect(auditRow).toBeNull();
  });

  describe("only a link the caller can sign in with counts (#3774)", () => {
    const GEN_KEY = "auth.provider-generation.github";
    const setGithub = (value: string | null) =>
      value === null
        ? E.DB.prepare("delete from settings where key = ?").bind(GEN_KEY).run()
        : E.DB.prepare(
            "insert into settings (key, value) values (?1, ?2) on conflict(key) do update set value = excluded.value",
          )
            .bind(GEN_KEY, value)
            .run();

    /** A member with Google and GitHub links, codes off; DELETE `provider`. */
    async function removeWith(
      who: string,
      provider: "google" | "github",
      en: Env,
    ) {
      const u = await login(`${who}-${tag}@acme.test`, "member");
      await linkIdentity(u.userId, "google", `sub-${who}-g-${tag}`);
      await linkIdentity(u.userId, "github", `sub-${who}-gh-${tag}`);
      const cookie = await cookieFor(u.userId, "access");
      const before = await epochOf(u.userId);
      const r = await api(
        app,
        R.meSignInMethod(provider),
        cookie,
        { method: "DELETE" },
        en,
      );
      const links = (
        await E.DB.prepare(
          "select provider from identities where user_id = ? order by provider",
        )
          .bind(u.userId)
          .all<{ provider: string }>()
      ).results.map((x) => x.provider);
      const audits = (
        await E.DB.prepare(
          "select count(*) n from audit_events where actor_id = ? and action = 'auth.method_removed'",
        )
          .bind(u.userId)
          .first<{ n: number }>()
      )?.n;
      return {
        r,
        links,
        audits,
        epochMoved: (await epochOf(u.userId)) !== before,
      };
    }

    const refused = async (o: Awaited<ReturnType<typeof removeWith>>) => {
      expect(o.r.status).toBe(409);
      const body = (await o.r.json()) as {
        error: { code: string; details?: { reason?: string } };
      };
      expect(body.error.details).toEqual({ reason: "last_method" });
      expect(o.links).toEqual(["github", "google"]);
      expect(o.epochMoved).toBe(false);
      expect(o.audits).toBe(0);
    };

    it("a disabled GitHub link is no fallback: removing Google is refused", async () => {
      await setGithub(""); // #3774: switched off, link kept.
      try {
        await refused(await removeWith("dis", "google", googleOnlyEnv()));
      } finally {
        await setGithub(null);
      }
    });

    it("a GitHub link with no generation at all (never enabled) is no fallback", async () => {
      await setGithub(null);
      await refused(await removeWith("never", "google", googleOnlyEnv()));
    });

    it("an enabled GitHub link with no sign-in entry point yet is no fallback", async () => {
      // No GitHub start route or callback exists yet (LINK_ONLY_SIGN_IN).
      await setGithub("gen-1");
      try {
        await refused(await removeWith("en", "google", googleOnlyEnv()));
      } finally {
        await setGithub(null);
      }
    });

    it("an Access link on an install that offers Access is a fallback: removing Google succeeds", async () => {
      const u = await login(`acc-${tag}@acme.test`, "member");
      await linkIdentity(u.userId, "google", `sub-acc-g-${tag}`);
      await linkIdentity(u.userId, "access", `sub-acc-a-${tag}`);
      const cookie = await cookieFor(u.userId, "access");
      const before = await epochOf(u.userId);
      const r = await api(
        app,
        R.meSignInMethod("google"),
        cookie,
        { method: "DELETE" },
        { ...googleOnlyEnv(), AUTH_PROVIDERS: "google,access" },
      );
      expect(r.status).toBe(200);
      const left = await E.DB.prepare(
        "select provider from identities where user_id = ?",
      )
        .bind(u.userId)
        .all<{ provider: string }>();
      expect(left.results).toEqual([{ provider: "access" }]);
      expect(await epochOf(u.userId)).toBe(before + 1);
    });

  });

  describe("a directory-managed Google link (#3774)", () => {
    async function googleLink(who: string, bound: 0 | 1) {
      const u = await login(`${who}-${tag}@acme.test`, "member");
      await E.DB.prepare(
        "insert into identities (provider, subject, tenant, user_id, created_at, directory_bound) values ('google', ?, ?, ?, ?, ?)",
      )
        .bind(
          `sub-${who}-${tag}`,
          bound ? "other.test" : "",
          u.userId,
          1,
          bound,
        )
        .run();
      return u;
    }
    const removeGoogle = async (userId: string) =>
      api(
        app,
        R.meSignInMethod("google"),
        await cookieFor(userId, "access"),
        { method: "DELETE" },
        googleEmailEnv(),
      );

    it("cannot be removed by its person, and still governs linked sign-in", async () => {
      const u = await googleLink("managed", 1);
      const before = await epochOf(u.userId);
      const r = await removeGoogle(u.userId);
      expect(r.status).toBe(409);
      const body = (await r.json()) as {
        error: { code: string; message: string; details?: { reason?: string } };
      };
      expect(body.error.details).toEqual({ reason: "directory_managed" });
      expect(body.error.message).toBe(
        "Your organization manages this Google sign-in. Ask an admin to change it.",
      );
      const row = await E.DB.prepare(
        "select directory_bound as b, tenant from identities where user_id = ? and provider = 'google'",
      )
        .bind(u.userId)
        .first<{ b: number; tenant: string }>();
      expect(row).toEqual({ b: 1, tenant: "other.test" });
      expect(await epochOf(u.userId)).toBe(before);
      const audits = await E.DB.prepare(
        "select id from audit_events where actor_id = ? and action = 'auth.method_removed'",
      )
        .bind(u.userId)
        .first();
      expect(audits).toBeNull();
      // The next linked admission still reads the binding: its tenant is
      // outside AUTH_DOMAINS, so a linked method is refused.
      expect(
        await directoryAllowsLinkedSignIn(googleEmailEnv(), {
          id: u.userId,
        } as Member),
      ).toBe(false);
    });

    it("a personal (unbound) Google link can be removed", async () => {
      const u = await googleLink("personal", 0);
      const r = await removeGoogle(u.userId);
      expect(r.status).toBe(200);
      const row = await E.DB.prepare(
        "select 1 from identities where user_id = ? and provider = 'google'",
      )
        .bind(u.userId)
        .first();
      expect(row).toBeNull();
    });
  });

  it("allows a guest to remove their only linked identity when email codes remain available, and refuses when off", async () => {
    // Guest with active share (invited_at set so not an unshared share-made guest).
    const g = await login(`gdel-${tag}@outside.test`, "guest");
    await E.DB.prepare("update users set invited_at = ? where id = ?")
      .bind(Date.now(), g.userId)
      .run();
    await linkIdentity(g.userId, "google", `sub-gdel-${tag}`);
    const cookie = await cookieFor(g.userId, "google");

    // With email codes off: 409 last_method.
    const rOff = await api(
      app,
      R.meSignInMethod("google"),
      cookie,
      { method: "DELETE" },
      googleOnlyEnv(),
    );
    expect(rOff.status).toBe(409);
    expect(
      ((await rOff.json()) as { error: { details?: { reason?: string } } })
        .error.details,
    ).toEqual({ reason: "last_method" });

    // With email codes on: succeeds because email code sign-in remains available.
    const rOn = await api(
      app,
      R.meSignInMethod("google"),
      cookie,
      { method: "DELETE" },
      googleEmailEnv(),
    );
    expect(rOn.status).toBe(200);
    expect(SignInMethodRemovedSchema.parse(await rOn.json())).toEqual({
      signedOut: true,
    });
  });

  it("cannot delete another user's identity", async () => {
    const a = await login(`other-a-${tag}@acme.test`, "member");
    const b = await login(`other-b-${tag}@acme.test`, "member");
    await linkIdentity(a.userId, "google", `sub-oa-g-${tag}`);
    await linkIdentity(a.userId, "github", `sub-oa-gh-${tag}`);
    await linkIdentity(b.userId, "google", `sub-ob-g-${tag}`);
    const bCookie = await cookieFor(b.userId, "google", {
      tenant: "acme.test",
    });

    const r = await api(
      app,
      R.meSignInMethod("github"),
      bCookie,
      { method: "DELETE" },
      googleEmailEnv(),
    );
    expect(r.status).toBe(404);

    // User A's github identity is untouched.
    const aGithub = await E.DB.prepare(
      "select provider from identities where user_id = ? and provider = 'github'",
    )
      .bind(a.userId)
      .first<{ provider: string }>();
    expect(aGithub?.provider).toBe("github");
  });

  it("returns 404 for unknown provider, email, or PAT, and 401 when unauthenticated", async () => {
    const u = await login(`unk-${tag}@acme.test`, "member");
    await linkIdentity(u.userId, "google", `sub-unk-g-${tag}`);
    await linkIdentity(u.userId, "github", `sub-unk-gh-${tag}`);
    const cookie = await cookieFor(u.userId, "google", { tenant: "acme.test" });

    expect(
      (
        await api(
          app,
          "/api/v1/me/sign-in-methods/bogus",
          cookie,
          { method: "DELETE" },
          googleEmailEnv(),
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await api(
          app,
          R.meSignInMethod("email"),
          cookie,
          { method: "DELETE" },
          googleEmailEnv(),
        )
      ).status,
    ).toBe(404);

    // PAT cannot remove a sign-in method (interactive cookie session only).
    const pat = (await createPat(E, u.userId, "methods-del")).token;
    expect(
      (
        await api(
          app,
          R.meSignInMethod("github"),
          pat,
          { method: "DELETE" },
          googleEmailEnv(),
        )
      ).status,
    ).toBe(404);

    // Unauthenticated -> 401.
    expect(
      (
        await api(
          app,
          R.meSignInMethod("github"),
          null,
          { method: "DELETE" },
          googleEmailEnv(),
        )
      ).status,
    ).toBe(401);
  });
});
