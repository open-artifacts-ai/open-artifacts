// #4838: /api/v1/directory/connect and directory connect capability reporting
// across hosted (HOSTED=1) and self-hosted modes.
import { env } from "cloudflare:workers";
import { type Me, R, type SyncStatus } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPat } from "../src/auth/pat.js";
import { HOSTED_BROKER_UNAVAILABLE } from "../src/directory/connect.js";
import { HOSTED_NEEDS_BROKER } from "../src/directory/transport.js";
import type { Env } from "../src/env.js";
import { uniq } from "./auth-helpers.js";
import {
  type BillingRow,
  cachePlan,
  clearBilling,
  DAY,
  fakeBilling,
} from "./billing-helpers.js";
import {
  APP,
  app,
  BROKER,
  brokerGate,
  connect,
  directEnv,
  hostedEnv,
  hostedProps,
  loc,
  post,
  registerInstall,
  resetDirectory,
} from "./directory-helpers.js";
import {
  type FakeDirectory,
  fakeDirectory,
} from "./fixtures/fake-directory.js";
import { errOf, fetchAndWait, login } from "./helpers.js";

let g: FakeDirectory;
let owner: { cookie: string; userId: string };
let admin: { cookie: string; userId: string };
let member: { cookie: string; userId: string };
let guest: { cookie: string; userId: string };
let googleAdminSub: string;

const req = (
  e: Env,
  path: string,
  o: {
    cookie?: string;
    token?: string;
    navigate?: boolean;
    props?: Record<string, unknown>;
  } = {},
) => {
  const headers: Record<string, string> = {};
  if (o.cookie) headers.cookie = o.cookie;
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.navigate) headers["sec-fetch-mode"] = "navigate";
  return fetchAndWait(
    app,
    new Request(`${APP}${path}`, { headers }),
    e,
    o.props,
  );
};

const connectAudits = async () =>
  (
    await env.DB.prepare(
      "select actor_id, detail from audit_events where action = 'directory.connect' order by at",
    ).all<{ actor_id: string; detail: string }>()
  ).results.map((r) => ({
    actor: r.actor_id,
    detail: JSON.parse(r.detail) as Record<string, unknown>,
  }));

beforeEach(async () => {
  await resetDirectory();
  await clearBilling();
  await registerInstall();
  g = fakeDirectory();
  owner = await login(uniq("h4838-owner"), "owner");
  admin = await login(uniq("h4838-admin"), "admin");
  member = await login(uniq("h4838-member"), "member");
  guest = await login(uniq("h4838-guest"), "guest");
  googleAdminSub = `g-admin-${crypto.randomUUID()}`;
  g.addUser({
    id: googleAdminSub,
    primaryEmail: uniq("super"),
    isAdmin: true,
  });
});

afterEach(async () => {
  await clearBilling();
  await env.DB.prepare(
    "delete from settings where key = 'billing.contact_id'",
  ).run();
  vi.restoreAllMocks();
});

describe("hosted (HOSTED=1) directory connect (#4838)", () => {
  it("configured hosted install with ctx.props DIRECTORY_BROKER: owner redirects 302 and connects end-to-end; non-owners refused", async () => {
    const e = hostedEnv();
    const props = hostedProps();

    // Owner sees connectAvailable: true and status mode: "google".
    const meOwner = (await (
      await req(e, R.me, { cookie: owner.cookie, props })
    ).json()) as Me;
    expect(meOwner.instance.directory?.mode).toBe("google");
    expect(meOwner.instance.directory?.connectAvailable).toBe(true);

    // Admin sees connectAvailable: true on /me, but is refused 404 on /connect.
    const meAdmin = (await (
      await req(e, R.me, { cookie: admin.cookie, props })
    ).json()) as Me;
    expect(meAdmin.instance.directory?.connectAvailable).toBe(true);
    expect(
      (await req(e, R.directoryConnect, { cookie: admin.cookie, props }))
        .status,
    ).toBe(404);
    expect(
      (
        await req(e, R.directoryConnect, {
          cookie: admin.cookie,
          navigate: true,
          props,
        })
      ).status,
    ).toBe(404);

    // Member and guest never see connectAvailable and are refused 404 on /connect.
    for (const caller of [member, guest]) {
      const me = (await (
        await req(e, R.me, { cookie: caller.cookie, props })
      ).json()) as Me;
      expect(me.instance.directory?.connectAvailable).toBeUndefined();
      expect(
        (await req(e, R.directoryConnect, { cookie: caller.cookie, props }))
          .status,
      ).toBe(404);
      expect(
        (
          await req(e, R.directoryConnect, {
            cookie: caller.cookie,
            navigate: true,
            props,
          })
        ).status,
      ).toBe(404);
    }

    // Anonymous gets 401.
    expect((await req(e, R.directoryConnect, { props })).status).toBe(401);

    // Owner reaches /connect -> 302 to hosted directory broker.
    const res = await req(e, R.directoryConnect, {
      cookie: owner.cookie,
      props,
    });
    expect(res.status).toBe(302);
    const to = new URL(loc(res));
    expect(to.origin).toBe(BROKER);
    expect(to.pathname).toBe("/google/directory/start");

    // End-to-end connect -> callback -> confirm -> disconnect works on hosted.
    const done = await connect(e, owner.cookie, g, { sub: googleAdminSub });
    expect(done.ok).toBe(true);
    const disc = await post(e, R.directoryDisconnect, owner.cookie);
    expect(disc.status).toBe(200);
  });

  it("hosted install with DIRECTORY_BROKER service binding (no ctx.props): owner connects 302", async () => {
    const e = hostedEnv({
      DIRECTORY_BROKER: brokerGate() as unknown as Fetcher,
    });
    const me = (await (
      await req(e, R.me, { cookie: owner.cookie })
    ).json()) as Me;
    expect(me.instance.directory?.connectAvailable).toBe(true);

    const status = (await (
      await req(e, R.directory, { cookie: owner.cookie })
    ).json()) as SyncStatus;
    expect(status.mode).toBe("google");
    expect(status.lastError).toBeNull();

    const res = await req(e, R.directoryConnect, { cookie: owner.cookie });
    expect(res.status).toBe(302);
    expect(new URL(loc(res)).origin).toBe(BROKER);
  });

  it("hosted install without DIRECTORY_BROKER binding or ctx.props fails closed cleanly", async () => {
    const e = hostedEnv();
    const beforeAudits = (await connectAudits()).length;

    // /me reports connectAvailable: false to owners/admins (never to members).
    const meOwner = (await (
      await req(e, R.me, { cookie: owner.cookie })
    ).json()) as Me;
    expect(meOwner.instance.directory?.mode).toBe("google");
    expect(meOwner.instance.directory?.connectAvailable).toBe(false);

    const meMember = (await (
      await req(e, R.me, { cookie: member.cookie })
    ).json()) as Me;
    expect(meMember.instance.directory?.connectAvailable).toBeUndefined();

    // GET /api/v1/directory reports mode: "off" and surfaces the problem to owner only.
    const ownerStatus = (await (
      await req(e, R.directory, { cookie: owner.cookie })
    ).json()) as SyncStatus;
    expect(ownerStatus.mode).toBe("off");
    expect(ownerStatus.healthy).toBeNull();
    expect(ownerStatus.lastError?.message).toBe(HOSTED_BROKER_UNAVAILABLE);

    const adminStatus = (await (
      await req(e, R.directory, { cookie: admin.cookie })
    ).json()) as SyncStatus;
    expect(adminStatus.mode).toBe("off");
    expect(adminStatus.lastError).toBeNull();

    // Non-navigation request fails closed with 404 (never starts a doomed OAuth redirect).
    expect(
      (await req(e, R.directoryConnect, { cookie: owner.cookie })).status,
    ).toBe(404);

    // Browser navigation by owner redirects gracefully in-app with an audit row.
    const nav = await req(e, R.directoryConnect, {
      cookie: owner.cookie,
      navigate: true,
    });
    expect(nav.status).toBe(302);
    const dest = new URL(loc(nav));
    expect(dest.pathname).toBe("/settings/directory");
    expect(dest.searchParams.get("error")).toBe("failed");

    const rows = (await connectAudits()).slice(beforeAudits);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      actor: owner.userId,
      detail: {
        outcome: "refused",
        error: "failed",
        stage: "transport_unavailable",
      },
    });

    // Non-owners still get 404 even on browser navigation (never redirect or audit).
    for (const caller of [admin, member, guest]) {
      expect(
        (
          await req(e, R.directoryConnect, {
            cookie: caller.cookie,
            navigate: true,
          })
        ).status,
      ).toBe(404);
    }
    expect((await connectAudits()).length).toBe(beforeAudits + 1);
  });

  it("hosted install with empty AUTH_DOMAINS or missing DIRECTORY_BROKER_URL: connectAvailable false, API 404, owner navigate redirects", async () => {
    const props = hostedProps();
    for (const [label, over, expectedMsg] of [
      ["empty AUTH_DOMAINS", { AUTH_DOMAINS: "" }, "AUTH_DOMAINS is empty"],
      [
        "missing DIRECTORY_BROKER_URL",
        { DIRECTORY_BROKER_URL: undefined },
        HOSTED_NEEDS_BROKER,
      ],
    ] as const) {
      const e = hostedEnv(over);
      const me = (await (
        await req(e, R.me, { cookie: owner.cookie, props })
      ).json()) as Me;
      expect(me.instance.directory?.connectAvailable, label).toBe(false);

      const status = (await (
        await req(e, R.directory, { cookie: owner.cookie, props })
      ).json()) as SyncStatus;
      expect(status.mode, label).toBe("off");
      expect(status.lastError?.message, label).toBe(expectedMsg);

      expect(
        (await req(e, R.directoryConnect, { cookie: owner.cookie, props }))
          .status,
        label,
      ).toBe(404);

      const nav = await req(e, R.directoryConnect, {
        cookie: owner.cookie,
        navigate: true,
        props,
      });
      expect(nav.status, label).toBe(302);
      expect(new URL(loc(nav)).pathname, label).toBe("/settings/directory");
      expect(new URL(loc(nav)).searchParams.get("error"), label).toBe("failed");

      // Non-owners still fail closed 404.
      expect(
        (
          await req(e, R.directoryConnect, {
            cookie: member.cookie,
            navigate: true,
            props,
          })
        ).status,
        label,
      ).toBe(404);
    }
  });

  it("hosted billing tier gating: Business allows 302; Team, Trial, and Solo refuse 403 plan_required", async () => {
    const e = hostedEnv({ FEATURES: "spaces,content_revocation" });
    const billing = fakeBilling(e.INSTALL_ID);
    const props = { ...hostedProps(), ...billing.props };
    const now = Date.now();
    const row = (over: Partial<BillingRow>): BillingRow => ({
      tier: "business",
      status: "active",
      trialEndsAt: null,
      graceUntil: null,
      version: 1,
      ...over,
    });

    await env.DB.prepare(
      "insert or replace into settings (key, value) values ('billing.contact_id', ?)",
    )
      .bind(owner.userId)
      .run();
    await cachePlan(row({ tier: "business", version: 1 }), now);
    const bizMe = (await (
      await req(e, R.me, { cookie: owner.cookie, props })
    ).json()) as Me;
    expect(bizMe.instance.directory?.mode).toBe("google");
    expect(bizMe.instance.directory?.connectAvailable).toBe(true);
    const bizRes = await req(e, R.directoryConnect, {
      cookie: owner.cookie,
      props,
    });
    expect(bizRes.status).toBe(302);

    let v = 2;
    for (const plan of [
      row({ tier: "team" }),
      row({ tier: "trial", trialEndsAt: now + DAY }),
      row({ tier: "solo", trialEndsAt: now + DAY }),
    ]) {
      const next = { ...plan, version: v++ };
      billing.s.row = next;
      await cachePlan(next, now);
      const me = (await (
        await req(e, R.me, { cookie: owner.cookie, props })
      ).json()) as Me;
      expect(me.instance.directory?.connectAvailable).toBe(false);

      for (const navigate of [false, true]) {
        const res = await req(e, R.directoryConnect, {
          cookie: owner.cookie,
          navigate,
          props,
        });
        expect(res.status).toBe(403);
        expect((await errOf(res)).code).toBe("plan_required");
      }
    }
  });

  it("hosted with sync_google off in FEATURES (no billing gate): connect refuses 404 even on navigate", async () => {
    const e = hostedEnv({ FEATURES: "spaces" });
    const props = hostedProps();
    for (const navigate of [false, true]) {
      expect(
        (
          await req(e, R.directoryConnect, {
            cookie: owner.cookie,
            navigate,
            props,
          })
        ).status,
      ).toBe(404);
    }
  });

  it("read-only PAT omits connectAvailable on /api/v1/me", async () => {
    const e = hostedEnv();
    const props = hostedProps();
    const { token } = await createPat(env, owner.userId, "ro-dir", "read");
    const res = await req(e, R.me, { token, props });
    expect(res.status).toBe(200);
    const me = (await res.json()) as Me;
    expect(me.instance.directory?.mode).toBe("google");
    expect(me.instance.directory?.connectAvailable).toBeUndefined();
  });
});

describe("self-hosted directory connect (#4838)", () => {
  it("configured direct transport: owner redirects 302 and sees connectAvailable true; non-owners refused", async () => {
    const e = directEnv({ FEATURES: "spaces" });
    const meOwner = (await (
      await req(e, R.me, { cookie: owner.cookie })
    ).json()) as Me;
    expect(meOwner.instance.directory?.mode).toBe("google");
    expect(meOwner.instance.directory?.connectAvailable).toBe(true);

    const res = await req(e, R.directoryConnect, { cookie: owner.cookie });
    expect(res.status).toBe(302);
    expect(new URL(loc(res)).origin).toBe("https://accounts.google.com");

    // Admin, member, guest -> 404; anonymous -> 401.
    for (const caller of [admin, member, guest]) {
      expect(
        (await req(e, R.directoryConnect, { cookie: caller.cookie })).status,
      ).toBe(404);
    }
    expect((await req(e, R.directoryConnect)).status).toBe(401);

    const meMember = (await (
      await req(e, R.me, { cookie: member.cookie })
    ).json()) as Me;
    expect(meMember.instance.directory?.connectAvailable).toBeUndefined();
  });

  it("self-hosted with sync_google on but missing secret: connectAvailable false, API 404, owner navigate redirects", async () => {
    const e = directEnv({ GOOGLE_DIRECTORY_CLIENT_SECRET: "" });
    const me = (await (
      await req(e, R.me, { cookie: owner.cookie })
    ).json()) as Me;
    expect(me.instance.directory?.connectAvailable).toBe(false);

    expect(
      (await req(e, R.directoryConnect, { cookie: owner.cookie })).status,
    ).toBe(404);

    const nav = await req(e, R.directoryConnect, {
      cookie: owner.cookie,
      navigate: true,
    });
    expect(nav.status).toBe(302);
    expect(new URL(loc(nav)).pathname).toBe("/settings/directory");
    expect(new URL(loc(nav)).searchParams.get("error")).toBe("failed");

    expect(
      (
        await req(e, R.directoryConnect, {
          cookie: member.cookie,
          navigate: true,
        })
      ).status,
    ).toBe(404);
  });
});
