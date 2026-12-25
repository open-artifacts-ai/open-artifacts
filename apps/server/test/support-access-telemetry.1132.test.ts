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
import * as encoding from "lib0/encoding";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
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
    const teammate = await login(
      `tel-mate-${newId().slice(0, 6).toLowerCase()}@example.org`,
      "member",
    );
    const userRow = await getUser(env, owner.userId);
    if (!userRow) throw new Error("expected owner row");
    const art = await publish(
      env,
      userRow,
      {
        title: secretTitle,
        format: "markdown",
        content: secretBody,
        visibility: "team",
      },
      null,
    );
    // Seed an active OAuth grant row and a teammate comment (produces a real
    // 'comment' inbox_items row for the owner) to verify non-zero accurate counts.
    await env.DB.prepare(
      "insert into agent_grants (grant_id, user_id, label, last_used_at) values (?1, ?2, ?3, ?4)",
    )
      .bind(`grant-${newId()}`, owner.userId, "Claude Code", Date.now())
      .run();
    const commentRes = await req(R.comments(art.id), hostedEnv(), {
      method: "POST",
      cookie: teammate.cookie,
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
    expect(parsedProps.content.commentsTotal).toBeGreaterThanOrEqual(1);
    expect(parsedProps.agents.oauthGrantsActive).toBeGreaterThanOrEqual(1);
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

    // Redeem validates reason min length 4 (aligned with Cloud).
    const shortReasonRedeem = await req(ADMIN_SUPPORT_ACCESS_REDEEM_PATH, h, {
      method: "POST",
      token: KEY,
      body: {
        userId: member.userId,
        operator: "ops@open-artifacts.app",
        reason: "abc",
        ttlMinutes: 15,
      },
    });
    expect(shortReasonRedeem.status).toBe(400);

    // Redeem fails with 403 no_support_access_grant when no active grant exists.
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
    expect(noGrantRedeem.status).toBe(403);
    expect(
      ((await noGrantRedeem.json()) as { error?: { code?: string } }).error
        ?.code,
    ).toBe("no_support_access_grant");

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

    // Second redeem of the same grant is rejected with 403 no_support_access_grant (single-use).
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
    expect(secondRedeem.status).toBe(403);
    expect(
      ((await secondRedeem.json()) as { error?: { code?: string } }).error
        ?.code,
    ).toBe("no_support_access_grant");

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

    // 7. Sensitive GET routes (including inline-edit WS) hard-blocked with 403 read_only_impersonation.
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
      `/api/v1/artifacts/${artifact.id}/inline-edit/ws`,
    ];
    for (const path of blockedGets) {
      const r = await req(path, h, { cookie: impCookie });
      const j = (await r.json()) as { error?: { code?: string } };
      expect({ status: r.status, code: j.error?.code }, `GET ${path}`).toEqual({
        status: 403,
        code: "read_only_impersonation",
      });
    }

    // 7b. Live Doc WebSocket during read-only impersonation:
    // - forced to role="read" (never "edit" or "suggest")
    // - cannot mutate Yjs doc
    // - awareness/presence frames are silently dropped (never relayed to peers)
    const docCreate = await req(
      R.artifacts,
      hostedEnv({
        FLAG_OVERRIDES: `${ADMIN_SUPPORT_ACCESS_FLAG}=true,docs.enabled=true`,
      }),
      {
        method: "POST",
        cookie: owner.cookie,
        body: {
          title: "Impersonation Doc",
          format: "doc",
          content: "# Original\n\nSafe body.\n",
        },
      },
    );
    expect(docCreate.status).toBe(201);
    const createdDoc = (await docCreate.json()) as { id: string };
    const docEnv = hostedEnv({
      FLAG_OVERRIDES: `${ADMIN_SUPPORT_ACCESS_FLAG}=true,docs.enabled=true`,
    });

    const openDocWs = async (cookie: string) => {
      const res = await callWorker(
        new Request(`${APP}/api/v1/artifacts/${createdDoc.id}/doc`, {
          method: "GET",
          headers: {
            Upgrade: "websocket",
            cookie,
          },
        }),
        docEnv,
      );
      expect(res.status).toBe(101);
      const ws = res.webSocket;
      if (!ws) throw new Error("expected WebSocket");
      ws.accept();
      return ws;
    };

    const nextTextFrame = (ws: WebSocket) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const onMessage = (ev: MessageEvent) => {
          if (typeof ev.data === "string") {
            ws.removeEventListener("message", onMessage);
            resolve(JSON.parse(ev.data) as Record<string, unknown>);
          }
        };
        ws.addEventListener("message", onMessage);
        ws.addEventListener("close", () => reject(new Error("ws closed")), {
          once: true,
        });
      });

    const peerWs = await openDocWs(owner.cookie);
    const peerHello = await nextTextFrame(peerWs);
    expect(peerHello.type).toBe("hello");
    expect(peerHello.role).toBe("edit");

    const peerAwarenessFrames: Uint8Array[] = [];
    peerWs.addEventListener("message", (ev: MessageEvent) => {
      if (ev.data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(ev.data);
        if (bytes[0] === 1) peerAwarenessFrames.push(bytes);
      }
    });

    const impWs = await openDocWs(impCookie);
    const impHello = await nextTextFrame(impWs);
    expect(impHello.type).toBe("hello");
    expect(impHello.role).toBe("read");

    // Attempt to send a Yjs awareness frame (MSG_AWARENESS = 1) as impersonated viewer.
    const awInner = encoding.createEncoder();
    encoding.writeVarUint(awInner, 1);
    encoding.writeVarUint(awInner, 99991);
    encoding.writeVarUint(awInner, 1);
    encoding.writeVarString(
      awInner,
      JSON.stringify({ user: { name: "Sneaky Support", color: "#ff0000" } }),
    );
    const awFrame = encoding.createEncoder();
    encoding.writeVarUint(awFrame, 1); // MSG_AWARENESS
    encoding.writeVarUint8Array(awFrame, encoding.toUint8Array(awInner));
    impWs.send(encoding.toUint8Array(awFrame));

    // Attempt to send a Yjs sync update (MSG_SYNC = 0, sub = 2) as impersonated viewer.
    const rogue = new Y.Doc();
    rogue.getText("rogue").insert(0, "UNAUTHORIZED_EDIT");
    const syncFrame = encoding.createEncoder();
    encoding.writeVarUint(syncFrame, 0); // MSG_SYNC
    encoding.writeVarUint(syncFrame, 2); // SYNC_UPDATE
    encoding.writeVarUint8Array(syncFrame, Y.encodeStateAsUpdate(rogue));
    impWs.send(encoding.toUint8Array(syncFrame));

    // Barrier: send SYNC_STEP1 on the same ordered socket and wait for the
    // room's binary SYNC_STEP2 reply — proves awareness + rogue update were
    // already processed with zero sleeps, and lets us inspect the live state.
    const step1 = encoding.createEncoder();
    encoding.writeVarUint(step1, 0); // MSG_SYNC
    encoding.writeVarUint(step1, 0); // SYNC_STEP1
    encoding.writeVarUint8Array(step1, Y.encodeStateVector(new Y.Doc()));
    const stateReplyPromise = new Promise<Uint8Array>((resolve, reject) => {
      const onMsg = (ev: MessageEvent) => {
        if (ev.data instanceof ArrayBuffer) {
          impWs.removeEventListener("message", onMsg);
          resolve(new Uint8Array(ev.data));
        }
      };
      impWs.addEventListener("message", onMsg);
      impWs.addEventListener("close", () => reject(new Error("ws closed")), {
        once: true,
      });
    });
    impWs.send(encoding.toUint8Array(step1));
    const stateReply = await stateReplyPromise;
    expect(new TextDecoder().decode(stateReply)).not.toContain(
      "UNAUTHORIZED_EDIT",
    );
    // Zero awareness frames relayed to peer.
    expect(peerAwarenessFrames).toHaveLength(0);

    impWs.close();
    peerWs.close();

    // 7c. PUBLIC_HOME: active impersonation cookie on GET / does NOT bounce to PUBLIC_HOME.
    const publicArt = await publish(
      env,
      ownerRow,
      {
        title: "Public Home",
        format: "markdown",
        content: "# Welcome",
        visibility: "public",
      },
      null,
    );
    const fakeAssets = {
      fetch: async () =>
        new Response("<!doctype html><html><body>SPA</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    };
    const publicHomeEnv = hostedEnv({
      PUBLIC_HOME: publicArt.id,
      ASSETS: fakeAssets,
    });
    const anonHome = await req("/", publicHomeEnv);
    expect(anonHome.status).toBe(302);
    expect(anonHome.headers.get("location")).toContain(publicArt.id);
    const impHome = await req("/", publicHomeEnv, { cookie: impCookie });
    expect(impHome.status).toBe(200);

    // 8. Flipping admin.support_access OFF mid-session immediately kills impersonation
    // AND emits clearSupportSessionCookie (Max-Age=0) + private, no-store on the 401 response.
    const killedByFlag = await req(
      R.me,
      hostedEnv({ FLAG_OVERRIDES: `${ADMIN_SUPPORT_ACCESS_FLAG}=false` }),
      { cookie: impCookie },
    );
    expect(killedByFlag.status).toBe(401);
    expect(killedByFlag.headers.get("cache-control")).toBe("private, no-store");
    expect(
      killedByFlag.headers
        .getSetCookie()
        .some((c) => c.startsWith(cookiePrefix) && c.includes("Max-Age=0")),
    ).toBe(true);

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

    // Subsequent call with old impersonation cookie fails 401 and emits clear cookie.
    const afterExit = await req(R.me, h, { cookie: impCookie });
    expect(afterExit.status).toBe(401);
    expect(afterExit.headers.get("cache-control")).toBe("private, no-store");
    expect(
      afterExit.headers
        .getSetCookie()
        .some((c) => c.startsWith(cookiePrefix) && c.includes("Max-Age=0")),
    ).toBe(true);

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
