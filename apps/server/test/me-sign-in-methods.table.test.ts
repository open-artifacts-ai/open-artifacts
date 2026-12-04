// #3087 slice 7: one table for every way in. Each row sets up an install, a
// person's links and how they signed in, then checks the one function both
// GET and DELETE use (signInMethodsFor) and the removal's outcome. The
// removal is checked to change nothing when refused (link, epoch, audit).
import { env } from "cloudflare:workers";
import { newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { authConfig } from "../src/auth/config.js";
import {
  type SessionProvider,
  sessionCookieName,
  signSession,
} from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import {
  ACCESS_EVIDENCE_MS,
  type MethodsSession,
  removeSignInMethod,
  signInMethodsFor,
} from "../src/services/identity.js";
import { getUserWithEpoch } from "../src/services/users.js";
import { TEST_BROKER_KEY } from "./auth-helpers.js";
import { api, login } from "./helpers.js";

const E = env as unknown as Env;
const app = createApp();
const DAY = 86_400_000;

const google = { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "csec" };
const mail = {
  EMAIL: { send: async () => {} } as unknown as Env["EMAIL"],
  EMAIL_FROM: "noreply@acme.test",
};
/** Hosted Google goes through the login broker. */
const broker = {
  AUTH_BROKER_URL: "https://auth.h.test",
  INSTALL_ID: "install-1",
  BROKER_SIGNING_KEY: TEST_BROKER_KEY,
};
const turnstile = { TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET: "secret" };
const ENVS = {
  /** Google only, no codes. */
  G: { AUTH_PROVIDERS: "google", AUTH_DOMAINS: "acme.test", ...google },
  /** Google and email codes, self-hosted. */
  GC: {
    AUTH_PROVIDERS: "google,email",
    AUTH_DOMAINS: "acme.test",
    ...google,
    ...mail,
  },
  /** Hosted, codes configured but no Turnstile: the code request refuses. */
  GCH: {
    AUTH_PROVIDERS: "google,email",
    AUTH_DOMAINS: "acme.test",
    HOSTED: "1",
    ...google,
    ...broker,
    ...mail,
  },
  /** Hosted with Turnstile: codes can be sent. */
  GCHT: {
    AUTH_PROVIDERS: "google,email",
    AUTH_DOMAINS: "acme.test",
    HOSTED: "1",
    ...google,
    ...broker,
    ...mail,
    ...turnstile,
  },
  /** Google and Cloudflare Access. */
  GA: { AUTH_PROVIDERS: "google,access", AUTH_DOMAINS: "acme.test", ...google },
  /** Access only (no Google). */
  A: { AUTH_PROVIDERS: "access", AUTH_DOMAINS: "acme.test" },
} satisfies Record<string, Partial<Env>>;

type Row = {
  name: string;
  env: keyof typeof ENVS;
  links: ("google" | "google-bound" | "github" | "access")[];
  /** auth.provider-generation.github: "" off, a value on, absent never on. */
  github?: string;
  session: SessionProvider;
  /** An auth.signin audit row with provider access, this many days ago. */
  accessSignInDaysAgo?: number;
  passkey?: boolean;
  usable: string[];
  remove: "google" | "github" | "access";
  outcome: "removed" | "last_method" | "directory_managed";
};

const ROWS: Row[] = [
  {
    name: "Google only, codes off",
    env: "G",
    links: ["google"],
    session: "google",
    usable: ["google"],
    remove: "google",
    outcome: "last_method",
  },
  {
    name: "Google with self-hosted codes",
    env: "GC",
    links: ["google"],
    session: "google",
    usable: ["email", "google"],
    remove: "google",
    outcome: "removed",
  },
  {
    name: "hosted codes without Turnstile are no fallback",
    env: "GCH",
    links: ["google"],
    session: "google",
    usable: ["google"],
    remove: "google",
    outcome: "last_method",
  },
  {
    name: "hosted codes with Turnstile",
    env: "GCHT",
    links: ["google"],
    session: "google",
    usable: ["email", "google"],
    remove: "google",
    outcome: "removed",
  },
  {
    name: "a switched-off GitHub link is no fallback",
    env: "G",
    links: ["google", "github"],
    github: "",
    session: "google",
    usable: ["google"],
    remove: "google",
    outcome: "last_method",
  },
  {
    name: "a never-enabled GitHub link is no fallback",
    env: "G",
    links: ["google", "github"],
    session: "google",
    usable: ["google"],
    remove: "google",
    outcome: "last_method",
  },
  {
    name: "an enabled GitHub link without an entry point is no fallback",
    env: "G",
    links: ["google", "github"],
    github: "gen-1",
    session: "google",
    usable: ["google"],
    remove: "google",
    outcome: "last_method",
  },
  {
    name: "removing GitHub keeps Google",
    env: "G",
    links: ["google", "github"],
    github: "",
    session: "google",
    usable: ["google"],
    remove: "github",
    outcome: "removed",
  },
  {
    name: "a Google link on an install without Google is no fallback",
    env: "A",
    links: ["google", "github"],
    github: "gen-1",
    session: "google",
    usable: [],
    remove: "github",
    outcome: "last_method",
  },
  {
    name: "signed in with Access now, no Access row (reviewer's case)",
    env: "GA",
    links: ["google"],
    session: "access",
    usable: ["access", "google"],
    remove: "google",
    outcome: "removed",
  },
  {
    name: "Access offered but never used by this person",
    env: "GA",
    links: ["google"],
    session: "google",
    usable: ["google"],
    remove: "google",
    outcome: "last_method",
  },
  {
    name: "an Access sign-in 3 days ago",
    env: "GA",
    links: ["google"],
    session: "google",
    accessSignInDaysAgo: 3,
    usable: ["access", "google"],
    remove: "google",
    outcome: "removed",
  },
  {
    name: "an Access sign-in 31 days ago is too old",
    env: "GA",
    links: ["google"],
    session: "google",
    accessSignInDaysAgo: 31,
    usable: ["google"],
    remove: "google",
    outcome: "last_method",
  },
  {
    name: "an Access link row with Access offered",
    env: "GA",
    links: ["google", "access"],
    session: "google",
    usable: ["access", "google"],
    remove: "google",
    outcome: "removed",
  },
  {
    name: "an Access link row with Access not offered",
    env: "G",
    links: ["google", "access"],
    session: "google",
    usable: ["google"],
    remove: "google",
    outcome: "last_method",
  },
  {
    name: "a passkey is not a way in",
    env: "G",
    links: ["google"],
    session: "google",
    passkey: true,
    usable: ["google"],
    remove: "google",
    outcome: "last_method",
  },
  {
    name: "a directory-managed Google link stays",
    env: "GC",
    links: ["google-bound"],
    session: "google",
    usable: ["email", "google"],
    remove: "google",
    outcome: "directory_managed",
  },
];

const GEN_KEY = "auth.provider-generation.github";

async function setup(row: Row, i: number) {
  const tag = `${i}-${newId().slice(0, 6).toLowerCase()}`;
  const u = await login(`t${tag}@acme.test`, "member");
  for (const l of row.links)
    await E.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at, directory_bound) values (?, ?, ?, ?, ?, ?)",
    )
      .bind(
        l === "google-bound" ? "google" : l,
        `sub-${l}-${tag}`,
        l === "google-bound" ? "acme.test" : "",
        u.userId,
        1_700_000_000_000 + i,
        l === "google-bound" ? 1 : 0,
      )
      .run();
  await E.DB.prepare("delete from settings where key = ?").bind(GEN_KEY).run();
  if (row.github !== undefined)
    await E.DB.prepare("insert into settings (key, value) values (?, ?)")
      .bind(GEN_KEY, row.github)
      .run();
  if (row.accessSignInDaysAgo !== undefined)
    await E.DB.prepare(
      `insert into audit_events (id, at, actor_kind, actor_id, action, target_type, target_id, detail)
       values (?, ?, 'user', ?, 'auth.signin', 'user', ?, '{"provider":"access"}')`,
    )
      .bind(
        newId(),
        Date.now() - row.accessSignInDaysAgo * DAY,
        u.userId,
        u.userId,
      )
      .run();
  if (row.passkey)
    await E.DB.prepare(
      "insert into passkeys (id, user_id, credential_id, public_key, alg, label, created_at) values (?, ?, ?, 'pk', -7, 'key', ?)",
    )
      .bind(newId(), u.userId, `cred-${tag}`, Date.now())
      .run();
  const en: Env = { ...E, ...ENVS[row.env] };
  const got = await getUserWithEpoch(en, u.userId);
  if (!got) throw new Error("no user");
  const session: MethodsSession = {
    method: row.session,
    epoch: got.sessionEpoch,
    generation: null,
  };
  return { en, cfg: authConfig(en), user: got.user, session, userId: u.userId };
}

const state = async (userId: string) => ({
  links: (
    await E.DB.prepare(
      "select provider from identities where user_id = ? order by provider",
    )
      .bind(userId)
      .all<{ provider: string }>()
  ).results.map((r) => r.provider),
  epoch: (
    await E.DB.prepare("select session_epoch e from users where id = ?")
      .bind(userId)
      .first<{ e: number }>()
  )?.e,
  removals: (
    await E.DB.prepare(
      "select count(*) n from audit_events where actor_id = ? and action = 'auth.method_removed'",
    )
      .bind(userId)
      .first<{ n: number }>()
  )?.n,
});

describe("every way in, one function (#3087 slice 7)", () => {
  ROWS.forEach((row, i) => {
    it(row.name, async () => {
      const s = await setup(row, i);
      try {
        const methods = await signInMethodsFor(s.en, s.cfg, s.user, s.session);
        expect(
          methods
            .filter((m) => m.usable)
            .map((m) => m.provider)
            .sort(),
        ).toEqual(row.usable);
        const before = await state(s.userId);
        const out = await removeSignInMethod(
          s.en,
          s.cfg,
          s.user,
          s.session,
          row.remove,
        ).then(
          () => "removed",
          (e: { details?: { reason?: string } }) =>
            e.details?.reason ?? String(e),
        );
        expect(out).toBe(row.outcome);
        const after = await state(s.userId);
        if (row.outcome === "removed") {
          expect(after.links).not.toContain(row.remove);
          expect(after.epoch).toBe((before.epoch ?? 0) + 1);
          expect(after.removals).toBe(1);
        } else expect(after).toEqual(before);
      } finally {
        await E.DB.prepare("delete from settings where key = ?")
          .bind(GEN_KEY)
          .run();
      }
    });
  });
});

describe("the removal's own session checks", () => {
  const twoLinks = async (who: string) => {
    const u = await login(
      `${who}-${newId().slice(0, 6).toLowerCase()}@acme.test`,
      "member",
    );
    for (const p of ["google", "access"])
      await E.DB.prepare(
        "insert into identities (provider, subject, tenant, user_id, created_at) values (?, ?, '', ?, 1)",
      )
        .bind(p, `sub-${p}-${u.userId}`, u.userId)
        .run();
    return u;
  };
  const cookie = async (
    userId: string,
    provider: SessionProvider,
    fresh: boolean,
  ) => {
    const row = await E.DB.prepare(
      "select session_epoch e from users where id = ?",
    )
      .bind(userId)
      .first<{ e: number }>();
    const t = await signSession(E, userId, Date.now(), {
      provider,
      epoch: row?.e ?? 0,
      ...(fresh ? { authAt: Date.now() } : {}),
    });
    return `${sessionCookieName(E)}=${t}`;
  };
  const GA: Env = { ...E, ...ENVS.GA };

  it("a session that is not a fresh sign-in is asked to sign in again, and nothing changes", async () => {
    const u = await twoLinks("stale-auth");
    const before = await state(u.userId);
    const r = await api(
      app,
      R.meSignInMethod("google"),
      await cookie(u.userId, "access", false),
      { method: "DELETE" },
      GA,
    );
    expect(r.status).toBe(401);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe(
      "reauth_required",
    );
    expect(await state(u.userId)).toEqual(before);
  });

  it("a session ended between authentication and commit removes nothing more", async () => {
    const u = await twoLinks("ended");
    const s0 = await getUserWithEpoch(GA, u.userId);
    if (!s0) throw new Error("no user");
    // Authenticated at epoch e; then an admin reset or another removal ends it.
    await E.DB.prepare(
      "update users set session_epoch = session_epoch + 1 where id = ?",
    )
      .bind(u.userId)
      .run();
    const before = await state(u.userId);
    const err = await removeSignInMethod(
      GA,
      authConfig(GA),
      s0.user,
      {
        method: "access",
        epoch: s0.sessionEpoch,
      },
      "google",
    ).catch((e: { code?: string }) => e);
    expect((err as { code?: string }).code).toBe("unauthorized");
    expect(await state(u.userId)).toEqual(before);
  });

  it("a link-only session whose provider generation changed removes nothing", async () => {
    const u = await twoLinks("gen");
    await E.DB.prepare(
      "insert into settings (key, value) values (?, 'gen-new') on conflict(key) do update set value = excluded.value",
    )
      .bind(GEN_KEY)
      .run();
    try {
      const s0 = await getUserWithEpoch(GA, u.userId);
      if (!s0) throw new Error("no user");
      const before = await state(u.userId);
      const err = await removeSignInMethod(
        GA,
        authConfig(GA),
        s0.user,
        {
          method: "github",
          epoch: s0.sessionEpoch,
          generation: "gen-old",
        },
        "google",
      ).catch((e: { code?: string }) => e);
      expect((err as { code?: string }).code).toBe("unauthorized");
      expect(await state(u.userId)).toEqual(before);
    } finally {
      await E.DB.prepare("delete from settings where key = ?")
        .bind(GEN_KEY)
        .run();
    }
  });

  it("a fresh Access session, production-shaped (no Access row), removes Google through the route", async () => {
    const u = await login(
      `acc-route-${newId().slice(0, 6).toLowerCase()}@acme.test`,
      "member",
    );
    await E.DB.prepare(
      "insert into identities (provider, subject, tenant, user_id, created_at) values ('google', ?, '', ?, 1)",
    )
      .bind(`sub-g-${u.userId}`, u.userId)
      .run();
    const c = await cookie(u.userId, "access", true);
    const list = await api(app, R.meSignInMethods, c, {}, GA);
    expect(
      (
        (await list.json()) as {
          methods: { provider: string; current: boolean }[];
        }
      ).methods,
    ).toContainEqual(
      expect.objectContaining({ provider: "access", current: true }),
    );
    const r = await api(
      app,
      R.meSignInMethod("google"),
      c,
      { method: "DELETE" },
      GA,
    );
    expect(r.status).toBe(200);
    expect((await state(u.userId)).links).toEqual([]);
  });
});
