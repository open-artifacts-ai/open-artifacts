import { env } from "cloudflare:workers";
import {
  ADMIN_SUPPORT_ACCESS_FLAG,
  ADMIN_SUPPORT_ACCESS_REDEEM_PATH,
  ADMIN_TELEMETRY_PATH,
  AdminTelemetrySnapshotSchema,
  AUTH,
  MeSchema,
  newId,
  R,
  SupportAccessStatusSchema,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_OBSERVABILITY_PROPS } from "../src/auth/broker-transport.js";
import { createPat } from "../src/auth/pat.js";
import { supportSessionCookieName } from "../src/auth/support-impersonation.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import { publish } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";
import { APP, callWorker, E, limiter } from "./mcp-helpers.js";

const KEY = "t".repeat(32);
const passRl = limiter(1_000_000);

function hostedEnv(over: Record<string, unknown> = {}) {
  return E({
    HOSTED: "1",
    INSTALL_ID: "inst-1132",
    PLAN: "paid",
    ADMIN_TELEMETRY_KEY: KEY,
    RL_ANON: passRl.RL_ANON,
    FLAG_OVERRIDES: `${ADMIN_SUPPORT_ACCESS_FLAG}=true`,
    ...over,
  });
}

function selfHostedEnv(over: Record<string, unknown> = {}) {
  return E({
    HOSTED: undefined,
    ADMIN_TELEMETRY_KEY: KEY,
    RL_ANON: passRl.RL_ANON,
    FLAG_OVERRIDES: `${ADMIN_SUPPORT_ACCESS_FLAG}=true`,
    ...over,
  });
}

function cookiePair(res: Response, prefix: string): string {
  const all = res.headers.getSetCookie();
  const match = all.find((h) => h.startsWith(prefix));
  if (!match) {
    throw new Error(
      `Expected cookie starting with ${prefix}, got: ${all.join(" | ")}`,
    );
  }
  return match.split(";")[0] ?? "";
}

async function req(
  path: string,
  e: unknown,
  init: {
    method?: string;
    cookie?: string;
    token?: string;
    csrf?: boolean;
    body?: unknown;
    props?: Record<string, unknown>;
  } = {},
) {
  const headers: Record<string, string> = {
    "cf-connecting-ip": "198.51.100.42",
  };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.csrf !== false) headers["x-oa-request"] = "1";
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  return callWorker(
    new Request(`${APP}${path}`, {
      method: init.method ?? "GET",
      headers,
      body,
      redirect: "manual",
    }),
    e,
    init.props,
  );
}

beforeEach(() => {
  resetFlagsMemoryCache();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("open-artifacts-cloud#1132 internal metadata telemetry", () => {
  it("fails closed with 404 on self-hosted and for unauthenticated/normal-user callers", async () => {
    const owner = await login(
      `tel-owner-${newId().slice(0, 6)}@example.org`,
      "owner",
    );
    const guest = await login(
      `tel-guest-${newId().slice(0, 6)}@example.org`,
      "guest",
    );
    const pat = (await createPat(env, owner.userId, "tel-pat")).token;

    // Self-hosted: always 404 even with valid key or props.
    for (const [label, opts] of [
      ["key", { token: KEY }],
      ["props", { props: { [ADMIN_OBSERVABILITY_PROPS]: true } }],
    ] as const) {
      const r = await req(ADMIN_TELEMETRY_PATH, selfHostedEnv(), opts);
      expect(r.status, `self-hosted ${label}`).toBe(404);
    }

    // Hosted: anon, owner cookie, guest cookie, PAT, wrong key, short key all 404.
    const h = hostedEnv();
    for (const [label, opts] of [
      ["anon", {}],
      ["owner cookie", { cookie: owner.cookie }],
      ["guest cookie", { cookie: guest.cookie }],
      ["PAT", { token: pat }],
      ["wrong bearer key", { token: "x".repeat(32) }],
      ["short bearer key", { token: "short" }],
    ] as const) {
      const r = await req(ADMIN_TELEMETRY_PATH, h, opts);
      expect(r.status, `hosted ${label}`).toBe(404);
    }
  });

  it("returns schema-valid metadata-only snapshot via ctx.props or ADMIN_TELEMETRY_KEY with zero customer content leakage", async () => {
    const secretEmail = `secret-user-${newId().slice(0, 6)}@private-corp.test`;
    const secretTitle = "CONFIDENTIAL_BOARD_DECK_TITLE_99182";
    const secretBody = "TOP_SECRET_REVENUE_PROJECTION_BODY_77412";
    const secretComment = "PRIVATE_EXECUTIVE_COMMENT_TEXT_55209";

    const owner = await login(secretEmail, "owner");
    const userRow = await getUser(env, owner.userId);
    if (!userRow) throw new Error("expected owner row");
    const art = await publish(
      env,
      userRow,
      {
        title: secretTitle,
        format: "markdown",
        content: secretBody,
      },
      null,
    );
    const commentRes = await req(R.comments(art.id), hostedEnv(), {
      method: "POST",
      cookie: owner.cookie,
      body: { anchor: { kind: "note" }, body: secretComment },
    });
    expect(commentRes.status).toBe(201);

    const viaProps = await req(
      ADMIN_TELEMETRY_PATH,
      hostedEnv({ ADMIN_TELEMETRY_KEY: undefined }),
      {
        props: { [ADMIN_OBSERVABILITY_PROPS]: true },
      },
    );
    expect(viaProps.status).toBe(200);
    expect(viaProps.headers.get("cache-control")).toBe("private, no-store");
    const propsText = await viaProps.text();
    const parsedProps = AdminTelemetrySnapshotSchema.parse(
      JSON.parse(propsText),
    );
    expect(parsedProps.hosted).toBe(true);
    expect(parsedProps.plan).toBe("paid");
    expect(parsedProps.content.artifactsTotal).toBeGreaterThanOrEqual(1);
    expect(parsedProps.content.commentsTotal).toBeGreaterThanOrEqual(0);
    expect(parsedProps.members.active).toBeGreaterThanOrEqual(1);
    expect(parsedProps.sparklines30d.publishes).toHaveLength(30);
    expect(parsedProps.sparklines30d.activeMembers).toHaveLength(30);
    expect(parsedProps.sparklines30d.agentActivity).toHaveLength(30);

    // Zero customer content leakage anywhere in serialized response.
    for (const secret of [
      secretEmail,
      secretTitle,
      secretBody,
      secretComment,
    ]) {
      expect(propsText).not.toContain(secret);
    }

    // Also works via configured ADMIN_TELEMETRY_KEY.
    const viaKey = await req(ADMIN_TELEMETRY_PATH, hostedEnv(), { token: KEY });
    expect(viaKey.status).toBe(200);
    const keySnapshot = AdminTelemetrySnapshotSchema.parse(await viaKey.json());
    expect(keySnapshot.hosted).toBe(true);
  });
});

describe("open-artifacts-cloud#1132 support-access grants and read-only impersonation", () => {
  it("fails closed 404 when admin.support_access is OFF or install is self-hosted", async () => {
    const owner = await login(
      `sa-off-${newId().slice(0, 6)}@example.org`,
      "owner",
    );
    const offEnv = hostedEnv({
      FLAG_OVERRIDES: `${ADMIN_SUPPORT_ACCESS_FLAG}=false`,
    });
    const shEnv = selfHostedEnv();

    for (const [label, targetEnv] of [
      ["flag-off hosted", offEnv],
      ["self-hosted flag-on", shEnv],
    ] as const) {
      expect(
        (await req(R.meSupportAccess, targetEnv, { cookie: owner.cookie }))
          .status,
        `${label} GET status`,
      ).toBe(404);
      expect(
        (
          await req(R.meSupportAccess, targetEnv, {
            method: "POST",
            cookie: owner.cookie,
          })
        ).status,
        `${label} POST grant`,
      ).toBe(404);
      expect(
        (
          await req(R.meSupportAccess, targetEnv, {
            method: "DELETE",
            cookie: owner.cookie,
          })
        ).status,
        `${label} DELETE grant`,
      ).toBe(404);
      expect(
        (
          await req(R.supportAccessExit, targetEnv, {
            method: "POST",
            cookie: owner.cookie,
          })
        ).status,
        `${label} POST exit`,
      ).toBe(404);
      expect(
        (
          await req(ADMIN_SUPPORT_ACCESS_REDEEM_PATH, targetEnv, {
            method: "POST",
            token: KEY,
            body: {
              userId: owner.userId,
              operator: "ops@open-artifacts.app",
              reason: "Diagnose layout bug",
              ttlMinutes: 20,
            },
          })
        ).status,
        `${label} POST internal redeem`,
      ).toBe(404);
      expect(
        (await req(`${AUTH.supportAccessRedeem}?code=bogus`, targetEnv)).status,
        `${label} GET browser redeem`,
      ).toBe(404);
    }
  });

  it("enforces interactive member-only grant lifecycle, 24h expiry, audit trail, and single-use handoff", async () => {
    const member = await login(
      `sa-mem-${newId().slice(0, 6)}@example.org`,
      "member",
    );
    const guest = await login(
      `sa-gst-${newId().slice(0, 6)}@example.org`,
      "guest",
    );
    const pat = (await createPat(env, member.userId, "sa-pat")).token;
    const h = hostedEnv();

    // Guests and PATs cannot read or create grants.
    expect(
      (await req(R.meSupportAccess, h, { cookie: guest.cookie })).status,
    ).toBe(404);
    expect(
      (
        await req(R.meSupportAccess, h, {
          method: "POST",
          cookie: guest.cookie,
        })
      ).status,
    ).toBe(404);
    expect((await req(R.meSupportAccess, h, { token: pat })).status).toBe(404);
    expect(
      (await req(R.meSupportAccess, h, { method: "POST", token: pat })).status,
    ).toBe(404);

    // CSRF header required on POST/DELETE.
    const noCsrf = await req(R.meSupportAccess, h, {
      method: "POST",
      cookie: member.cookie,
      csrf: false,
    });
    expect(noCsrf.status).toBe(403);

    // Initial state is off.
    const s0 = SupportAccessStatusSchema.parse(
      await (await req(R.meSupportAccess, h, { cookie: member.cookie })).json(),
    );
    expect(s0.state).toBe("off");

    // Redeem fails when no grant exists.
    const noGrantRedeem = await req(ADMIN_SUPPORT_ACCESS_REDEEM_PATH, h, {
      method: "POST",
      token: KEY,
      body: {
        userId: member.userId,
        operator: "ops@open-artifacts.app",
        reason: "Check broken sync",
        ttlMinutes: 15,
      },
    });
    expect(noGrantRedeem.status).toBe(404);

    // Create 24h grant.
    const beforeGrant = Date.now();
    const granted = SupportAccessStatusSchema.parse(
      await (
        await req(R.meSupportAccess, h, {
          method: "POST",
          cookie: member.cookie,
        })
      ).json(),
    );
    expect(granted.state).toBe("granted");
    expect(granted.grantId).toBeTruthy();
    expect(granted.expiresAt).toBeTruthy();
    const diffMs = Date.parse(granted.expiresAt as string) - beforeGrant;
    expect(diffMs).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000 - 5000);
    expect(diffMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 5000);

    // Idempotent second POST returns same active grant.
    const grantedAgain = SupportAccessStatusSchema.parse(
      await (
        await req(R.meSupportAccess, h, {
          method: "POST",
          cookie: member.cookie,
        })
      ).json(),
    );
    expect(grantedAgain.grantId).toBe(granted.grantId);

    // Revoke returns to off and writes audit rows for grant + revoke.
    const revoked = SupportAccessStatusSchema.parse(
      await (
        await req(R.meSupportAccess, h, {
          method: "DELETE",
          cookie: member.cookie,
        })
      ).json(),
    );
    expect(revoked.state).toBe("off");

    const audits = (
      await env.DB.prepare(
        "select action from audit_events where actor_id = ? order by at asc",
      )
        .bind(member.userId)
        .all<{ action: string }>()
    ).results.map((r) => r.action);
    expect(audits).toContain("support_access.grant");
    expect(audits).toContain("support_access.revoke");
  });

  it("hard-blocks all mutations and sensitive GET routes during read-only impersonation and supports customer end + operator exit + flag kill switch", async () => {
    const email = `sa-live-${newId().slice(0, 6).toLowerCase()}@example.org`;
    const owner = await login(email, "owner");
    const ownerRow = await getUser(env, owner.userId);
    if (!ownerRow) throw new Error("expected owner row");
    const artifact = await publish(
      env,
      ownerRow,
      {
        title: "Customer troubleshooting page",
        format: "markdown",
        content: "# Hello support",
      },
      null,
    );

    const h = hostedEnv();

    // 1. Customer grants support access.
    const gRes = await req(R.meSupportAccess, h, {
      method: "POST",
      cookie: owner.cookie,
    });
    expect(gRes.status).toBe(200);

    // 2. Internal platform redeems grant for 20-minute read-only session.
    const redeemRes = await req(ADMIN_SUPPORT_ACCESS_REDEEM_PATH, h, {
      method: "POST",
      props: { [ADMIN_OBSERVABILITY_PROPS]: true },
      body: {
        userId: owner.userId,
        operator: "leo@open-artifacts.app",
        reason: "Ticket #1132 reproduce rendering glitch",
        ttlMinutes: 20,
      },
    });
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as {
      grantId: string;
      handoffUrl: string;
      expiresAt: string;
    };
    expect(redeemed.handoffUrl).toContain(AUTH.supportAccessRedeem);
    const handoffPath =
      new URL(redeemed.handoffUrl).pathname +
      new URL(redeemed.handoffUrl).search;

    // Second redeem of the same grant is rejected (single-use).
    const secondRedeem = await req(ADMIN_SUPPORT_ACCESS_REDEEM_PATH, h, {
      method: "POST",
      props: { [ADMIN_OBSERVABILITY_PROPS]: true },
      body: {
        userId: owner.userId,
        operator: "leo@open-artifacts.app",
        reason: "Second attempt",
        ttlMinutes: 15,
      },
    });
    expect(secondRedeem.status).toBe(404);

    // 3. Browser exchanges one-time handoff code for dedicated support session cookie.
    const handoffRes = await req(handoffPath, h);
    expect(handoffRes.status).toBe(302);
    expect(handoffRes.headers.get("location")).toBe("/");
    expect(handoffRes.headers.get("referrer-policy")).toBe("no-referrer");
    const cookiePrefix = `${supportSessionCookieName(h as never)}=`;
    const impCookie = cookiePair(handoffRes, cookiePrefix);
    expect(impCookie).not.toContain("oa_session=");

    // Replaying the same handoff code fails 404.
    const replayHandoff = await req(handoffPath, h);
    expect(replayHandoff.status).toBe(404);

    // Telemetry snapshot reflects live support access state without leaking operator/content.
    const telLive = AdminTelemetrySnapshotSchema.parse(
      await (
        await req(ADMIN_TELEMETRY_PATH, h, {
          props: { [ADMIN_OBSERVABILITY_PROPS]: true },
        })
      ).json(),
    );
    expect(telLive.supportAccess.liveSessionCount).toBeGreaterThanOrEqual(1);

    // Customer sees live state on Account > Profile.
    const customerLive = SupportAccessStatusSchema.parse(
      await (await req(R.meSupportAccess, h, { cookie: owner.cookie })).json(),
    );
    expect(customerLive.state).toBe("live");
    expect(customerLive.impersonationExpiresAt).toBeTruthy();

    // 4. Operator reads /api/v1/me: readOnly=true, impersonatedBy populated, sensitive fields stripped.
    const meRes = await req(R.me, h, { cookie: impCookie });
    expect(meRes.status).toBe(200);
    const me = MeSchema.parse(await meRes.json());
    expect(me.user.email).toBe(email);
    expect(me.auth?.method).toBe("support_impersonation");
    expect(me.auth?.readOnly).toBe(true);
    expect(me.auth?.impersonatedBy?.operator).toBe("leo@open-artifacts.app");
    expect(me.auth?.impersonatedBy?.expiresAt).toBe(redeemed.expiresAt);
    expect(me.instance.billing).toBeUndefined();
    expect(me.instance.signIn).toBeUndefined();
    expect(me.instance.directory).toBeUndefined();
    expect(me.canConnect).toBe(false);
    expect(me.busOn).toBe(false);

    // 5. Operator CAN read customer's artifacts (read-only view).
    const listRes = await req(R.artifacts, h, { cookie: impCookie });
    expect(listRes.status).toBe(200);
    const artRes = await req(R.artifact(artifact.id), h, { cookie: impCookie });
    expect(artRes.status).toBe(200);

    // 6. ALL mutations hard-blocked with 403 read_only_impersonation.
    const blockedMutations: Array<[string, string, unknown?]> = [
      [
        "POST",
        R.artifacts,
        { title: "nope", format: "markdown", content: "x" },
      ],
      ["PATCH", R.me, { displayName: "Hacked" }],
      ["POST", R.tokens, { label: "stolen-pat" }],
      [
        "PUT",
        R.shares(artifact.id),
        { email: "evil@example.org", role: "viewer" },
      ],
      ["DELETE", R.artifact(artifact.id)],
      ["PATCH", R.settings, { instanceName: "Pwned" }],
      ["POST", R.meSupportAccess, {}],
      ["DELETE", R.meSupportAccess],
    ];
    for (const [method, path, body] of blockedMutations) {
      const r = await req(path, h, { method, cookie: impCookie, body });
      const j = (await r.json()) as { error?: { code?: string } };
      expect(
        { status: r.status, code: j.error?.code },
        `${method} ${path}`,
      ).toEqual({
        status: 403,
        code: "read_only_impersonation",
      });
    }

    // 7. Sensitive GET routes hard-blocked with 403 read_only_impersonation.
    const blockedGets = [
      R.meSignInMethods,
      R.meSupportAccess,
      R.passkeys,
      R.tokens,
      R.oauthClients,
      R.billingAiCredits,
      R.auditExport,
      R.shares(artifact.id),
      R.aiByok,
      R.directory,
    ];
    for (const path of blockedGets) {
      const r = await req(path, h, { cookie: impCookie });
      const j = (await r.json()) as { error?: { code?: string } };
      expect({ status: r.status, code: j.error?.code }, `GET ${path}`).toEqual({
        status: 403,
        code: "read_only_impersonation",
      });
    }

    // 8. Flipping admin.support_access OFF mid-session immediately kills impersonation.
    const killedByFlag = await req(
      R.me,
      hostedEnv({ FLAG_OVERRIDES: `${ADMIN_SUPPORT_ACCESS_FLAG}=false` }),
      { cookie: impCookie },
    );
    expect(killedByFlag.status).toBe(401);

    // 9. Operator exiting via POST /api/v1/support-access/exit clears support cookie & ends grant.
    const exitRes = await req(R.supportAccessExit, h, {
      method: "POST",
      cookie: impCookie,
    });
    expect(exitRes.status).toBe(200);
    expect(await exitRes.json()).toEqual({ ok: true });
    expect(
      exitRes.headers
        .getSetCookie()
        .some((c) => c.startsWith(cookiePrefix) && c.includes("Max-Age=0")),
    ).toBe(true);

    // Subsequent call with old impersonation cookie fails immediately.
    const afterExit = await req(R.me, h, { cookie: impCookie });
    expect(afterExit.status).toBe(401);

    // Customer now sees "used" state with lastViewedAt + lastDurationMinutes.
    const customerUsed = SupportAccessStatusSchema.parse(
      await (await req(R.meSupportAccess, h, { cookie: owner.cookie })).json(),
    );
    expect(customerUsed.state).toBe("used");
    expect(customerUsed.lastViewedAt).toBeTruthy();
    expect(customerUsed.lastDurationMinutes).toBeGreaterThanOrEqual(1);

    // Audit trail recorded impersonate_start (with operator & reason) and impersonate_end.
    const auditRows = (
      await env.DB.prepare(
        "select action, detail from audit_events where target_id = ? order by at asc",
      )
        .bind(owner.userId)
        .all<{ action: string; detail: string | null }>()
    ).results;
    const startAudit = auditRows.find(
      (r) =>
        r.action === "support_access.impersonate_start" &&
        r.detail?.includes(redeemed.grantId),
    );
    expect(startAudit).toBeTruthy();
    expect(startAudit?.detail).toContain("leo@open-artifacts.app");
    expect(startAudit?.detail).toContain("Ticket #1132");
    expect(
      auditRows.some(
        (r) =>
          r.action === "support_access.impersonate_end" &&
          r.detail?.includes(redeemed.grantId),
      ),
    ).toBe(true);
  });

  it("customer clicking End access immediately terminates a live impersonation session", async () => {
    const owner = await login(
      `sa-end-${newId().slice(0, 6)}@example.org`,
      "owner",
    );
    const h = hostedEnv();

    await req(R.meSupportAccess, h, { method: "POST", cookie: owner.cookie });
    const redeemed = (await (
      await req(ADMIN_SUPPORT_ACCESS_REDEEM_PATH, h, {
        method: "POST",
        token: KEY,
        body: {
          userId: owner.userId,
          operator: "support@open-artifacts.app",
          reason: "Investigate permissions",
          ttlMinutes: 15,
        },
      })
    ).json()) as { handoffUrl: string };

    const handoffPath =
      new URL(redeemed.handoffUrl).pathname +
      new URL(redeemed.handoffUrl).search;
    const handoffRes = await req(handoffPath, h);
    const impCookie = cookiePair(
      handoffRes,
      `${supportSessionCookieName(h as never)}=`,
    );
    expect((await req(R.me, h, { cookie: impCookie })).status).toBe(200);

    // Customer ends access from Account > Profile.
    const endRes = await req(R.meSupportAccess, h, {
      method: "DELETE",
      cookie: owner.cookie,
    });
    expect(endRes.status).toBe(200);
    const statusAfter = SupportAccessStatusSchema.parse(await endRes.json());
    expect(statusAfter.state).toBe("used");

    // Operator's next request is rejected immediately.
    const nextOp = await req(R.me, h, { cookie: impCookie });
    expect(nextOp.status).toBe(401);
  });
});
