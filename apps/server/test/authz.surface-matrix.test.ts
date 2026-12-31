// P3 T16: every caller on every artifact through every surface (REST, list
// and search, data and storage, content, sockets, all MCP tools), and every
// caller on every instance route, against the hand-written tables in
// test/authz/expect.ts. Then the customer_mismatch world: synced callers
// fail closed, and only a protected owner's break-glass reaches the directory.
// #839: every cookie write sends X-OA-Request (as the app does), so it runs
// through readOnlyCap and the route's rules; writes run for real on per-cell
// throwaways and count as allowed only on the route's documented success.
// "CSRF: a cookie write without X-OA-Request" checks the header itself.
import { waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BreakGlassRequiredDetailsSchema, R } from "@oa/shared";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main } from "../scripts/authz-probe.ts";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import {
  CONTENT_POLICY,
  ROUTE_POLICY,
  TOOL_POLICY,
} from "../src/auth/route-policy.js";
import { INTERACTIVE_ROUTES } from "../src/auth/route-policy-table.js";
import { featuresOf } from "../src/billing/features.js";
import { contentApp } from "../src/content/app.js";
import { DIRECTORY_DISCONNECT_CRON, scheduled } from "../src/cron.js";
import { type AppEnv, readOnlyCap } from "../src/http/middleware.js";
import worker from "../src/index.js";
import manifest from "../src/mcp/tool-manifest.json";
import { busOn, lookupBounds } from "../src/services/bus.js";
import {
  DOC_GATED_TOOLS,
  DOC_SWITCH,
  docToolOff,
} from "../src/services/doc-switch.js";
import { follow, unfollow } from "../src/services/follows.js";
import { getUser, getUserWithEpoch } from "../src/services/users.js";
import {
  ARTIFACTS,
  type ArtifactName,
  CALLERS,
  CAPPED_WRITES,
  type CallerName,
  expected,
  FOREIGN_CALLERS,
  GUEST_CAPPED_WRITES,
  orgExpected,
  spaceExpected,
  TRAITS,
  type Traits,
  traitsFor,
} from "./authz/expect.ts";
import {
  BASE,
  buildWorld,
  CONTENT,
  cookieOf,
  E,
  googleCookie,
  HAS_SHARING_GATE,
  HOSTED_RUN,
  io,
  mismatchHealth,
  staleHealth,
  type World,
} from "./authz/fixture.ts";
import { contentPath, uploadQuery } from "./authz/foreign.ts";
import {
  type Cred,
  callTool,
  contentUnlisted,
  hiddenToolAnswer,
  ORG_SURFACES,
  ORG_WRITES,
  type OrgTarget,
  PROBE_SHARE_EMAIL,
  type ProbeIO,
  PUBLIC_ROUTES,
  SPACE_SURFACES,
  type SpaceTarget,
  SURFACES,
  type Surface,
  uncovered,
  unlisted,
} from "./authz/surfaces.ts";
import { hubOf, machine } from "./bus/helpers.js";
import {
  createTrackedExecutionContext,
  drainPendingWaitUntil,
  fetchAndWait,
  login,
} from "./helpers.js";
import { oauthToken } from "./mcp-helpers.js";

let w: World;
let target: OrgTarget;
let space: SpaceTarget;
beforeAll(async () => {
  // #1100: edit_doc is offered only while docs are available (the world is PLAN paid).
  DOC_SWITCH.creation = true;
  w = await buildWorld();
  target = {
    spaceId: w.spaces.S,
    memberId: w.users.otherMember as string,
    departedId: w.users.removedUser as string,
    // In S only through the Every space mapping; S maps groups.viewer.
    spaceMemberId: w.users.everySpaceMember as string,
    groupId: w.groups.viewer,
  };
  space = {
    spaceId: w.spaces.S,
    personalSpaceId: w.spaces.otherPersonal,
    memberId: w.users.otherMember as string,
    editorId: w.users.spaceEditor as string,
    managerId: w.users.spaceManager as string,
    groups: w.groups,
  };
}, 120_000);
// #3912: drain any ctx.waitUntil promises registered after fetch returned
// (e.g. MCP Streamable HTTP tool handlers running while SSE streams) before
// the vitest worker closes its RPC channel.
afterAll(async () => {
  await drainPendingWaitUntil();
});

describe("decision subscriptions (#5062)", () => {
  // The hub supplies the authenticated member and immutable subscriber.
  // This same matrix is run against both installation modes.
  const agent = { namespace: "test.local/decisions", name: "Coordinator" };
  const subscriber = `agent:${"c".repeat(64)}`;
  it.each(CALLERS)("requires member and comments.read for %s", async (who) => {
    const uid = w.users[who] ?? "missing-principal";
    const env = {
      ...E,
      FLAG_OVERRIDES: `${E.FLAG_OVERRIDES},asks.decision_subscriptions=true`,
    };
    for (const art of ARTIFACTS) {
      const ref = `artifact:${w.ids[art]}`;
      const result = follow(env, uid, agent, ref, { subscriber });
      if (TRAITS[who].mcp && expected(who, art, "comments.read") === "allow") {
        await expect(result, art).resolves.toMatchObject({ artifactId: ref });
        await expect(
          unfollow(env, uid, agent, ref, { subscriber }),
        ).resolves.toMatchObject({ removed: true });
      } else {
        await expect(result, art).rejects.toMatchObject({ code: "not_found" });
      }
    }
  });
  it("fails closed with the feature off, even for the page owner", async () => {
    const uid = w.users.personalOwner as string;
    await expect(
      follow(
        { ...E, FLAG_OVERRIDES: "asks.decision_subscriptions=false" },
        uid,
        agent,
        w.ids.personalPrivate,
        {
          subscriber,
          events: ["ask_answered"],
        },
      ),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});
/**
 * One Worker call's bound under suite load: the base config's testTimeout
 * (vitest.config.ts), which every single-call test lives under.
 */
const CALL_MS = 20_000;
/**
 * The most Worker calls a cell makes in sequence: a clone (mutating
 * surfaces), then the probe's mint or MCP call, then the content load.
 */
const CALLS_PER_CELL = 3;
/**
 * Probe-heavy tests: a row's cells (one per artifact) run concurrently on one
 * workerd, so under machine load they queue behind each other; the window is
 * every call of the row at its own bound, not a guess (it was a flat 120 s,
 * which the content and socket rows overran under load).
 */
const SLOW = CALL_MS * CALLS_PER_CELL * ARTIFACTS.length;

type RouteDef = { method: string; path: string; handler: { length: number } };
/** Answering routes only (middleware are ALL routes taking (c, next)). */
const answering = (routes: readonly RouteDef[]) => [
  ...new Set(
    routes
      .filter((r) => !(r.method === "ALL" && r.handler.length >= 2))
      .map((r) => `${r.method} ${r.path}`),
  ),
];

it("presenter notes read the private version payload only for an editor", async () => {
  const id = w.slidesIds.spacePrivate;
  const read = async (who: CallerName, version = 1) =>
    (await io.fetch?.(
      new Request(`${BASE}${R.presenterNotes(id, version)}`, {
        headers: w.creds[who].cookie
          ? { cookie: w.creds[who].cookie as string }
          : {},
      }),
    )) as Response;
  const editor = await read("spaceEditor");
  expect(editor.status).toBe(200);
  expect(editor.headers.get("cache-control")).toBe("private, no-store");
  expect(await editor.json()).toEqual({
    notes: { cover: "Private authz presenter note" },
  });
  expect((await read("spaceViewer")).status).toBe(404);
  expect((await read("guestMappedEditor")).status).toBe(HOSTED_RUN ? 404 : 200);
  expect((await read("restrictedContractor")).status).toBe(404);
  expect((await read("anonymous")).status).toBe(404);
  expect((await read("spaceEditor", 99)).status).toBe(404);
});

// The manifest was generated with the switch as it was at import, before the
// world opens it.
const GATED_IN_MANIFEST = DOC_GATED_TOOLS.filter((n) => !docToolOff(n));

describe("coverage (derived from the router and the registries)", () => {
  it("SURFACES cover every artifact entry in ROUTE_POLICY and every MCP tool", () => {
    expect(uncovered(SURFACES, ROUTE_POLICY, TOOL_POLICY)).toEqual([]);
    // Doc-gated tools stay out of the public manifest until the doc switch opens (#1100).
    expect(
      manifest
        .map((t) => t.name)
        .concat(DOC_GATED_TOOLS.filter((n) => !GATED_IN_MANIFEST.includes(n)))
        .sort(),
    ).toEqual(Object.keys(TOOL_POLICY).sort());
  });
  it("every mounted app route is listed (artifact surface, instance route or public)", () => {
    const mounted = answering(createApp().routes as RouteDef[]);
    expect(unlisted(Object.fromEntries(mounted.map((k) => [k, {}])))).toEqual(
      [],
    );
    expect(unlisted(ROUTE_POLICY)).toEqual([]);
  });
  it("every content-host route and CONTENT_POLICY key is probed or public", () => {
    const mounted = answering(contentApp.routes as RouteDef[]);
    expect(contentUnlisted(mounted)).toEqual([]);
    expect(contentUnlisted(Object.keys(CONTENT_POLICY))).toEqual([]);
    expect(mounted).toContain("GET /*");
    expect(
      SURFACES.filter((s) => s.routes.includes("content:GET /*")),
    ).toHaveLength(3);
  });
  it("every listed route is a real registry entry", () => {
    const known = new Set([
      ...Object.keys(ROUTE_POLICY),
      ...Object.keys(TOOL_POLICY).map((t) => `tool:${t}`),
      ...Object.keys(CONTENT_POLICY).map((k) => `content:${k}`),
    ]);
    expect(
      [
        ...SURFACES.flatMap((s) => s.routes),
        ...ORG_SURFACES.map((s) => s.route),
        ...SPACE_SURFACES.map((s) => s.route),
      ].filter((r) => !known.has(r)),
    ).toEqual([]);
  });
  it("ORG_WRITES has a request for every instance write route, and only those", () => {
    expect(Object.keys(ORG_WRITES).sort()).toEqual(
      ORG_SURFACES.map((s) => s.route)
        .filter((r) => !r.startsWith("GET "))
        .sort(),
    );
  });
  it.each([
    ["restrictedContractor", CAPPED_WRITES],
    ["guestShared", GUEST_CAPPED_WRITES],
  ] as const)(
    "CAPPED_WRITES matches readOnlyCap for %s",
    async (who, writes) => {
      const capEnv =
        who === "guestShared"
          ? ({ ...env, HOSTED: "1" } as never)
          : (env as never);
      const member = await getUser(capEnv, w.users[who] as string);
      if (!member) throw new Error("missing matrix caller");
      const app = new Hono<AppEnv>();
      app.use(async (c, next) => {
        c.set("user", member);
        await next();
      });
      app.use(readOnlyCap());
      app.all("*", (c) => c.text("open"));
      const open: string[] = [];
      for (const k of Object.keys(ROUTE_POLICY)) {
        const [m = "", path = ""] = k.split(" ");
        if (["GET", "HEAD", "ALL"].includes(m) || !path.startsWith("/api/v1/"))
          continue;
        const r = await app.request(
          path.replace(/:[A-Za-z]+/g, "AAAAAAAAAAAAAAAA").replace("*", "x"),
          { method: m },
          env,
        );
        if ((await r.text()) === "open") open.push(k);
      }
      expect(open.sort()).toEqual([...writes].sort());
    },
  );
  it("ORG_SURFACES rules match ROUTE_POLICY", () => {
    // offWhen and runtimeFlag (feature-off 404s, T19 / #3947) are not access
    // rules, and refuse (#4308) only changes the refusal's status.
    for (const s of ORG_SURFACES) {
      const {
        offWhen: _,
        runtimeFlag: _rf,
        refuse: _refuse,
        ...p
      } = ROUTE_POLICY[s.route] as {
        offWhen?: string;
        runtimeFlag?: string | readonly string[];
        refuse?: string;
      };
      expect(p, s.route).toEqual(
        "user" in s.rule ? { user: expect.any(String) } : s.rule,
      );
    }
    for (const s of SPACE_SURFACES)
      expect(ROUTE_POLICY[s.route], s.route).toEqual({
        user: expect.any(String),
      });
  });
});

/**
 * #1137: every credential kind the server accepts, and where the matrix sends
 * one issued by another install (test/authz/foreign.ts). A new kind fails
 * the coverage test below until it is listed here with its foreign case.
 */
const FOREIGN_KINDS = {
  /** `__Host-oa_session`, HMAC under SESSION_SECRET's "oa:session" key. */
  "session cookie": "foreignSession",
  /** `oa_pat_…`, looked up by hash in the install's D1. */
  PAT: "foreignPat",
  /** The OAuth provider's access token, held in the install's OAuth store. */
  "OAuth access token": "foreignOAuth",
  /** `/c/{token}/…`, HMAC under CONTENT_SIGNING_KEY's "oa:content-url" key. */
  "content URL token": "foreign signed URLs",
  /** `PUT /api/v1/uploads/:id?exp&sig`, HMAC under the "oa:upload" key. */
  "upload URL signature": "foreign signed URLs",
} as const;

describe("foreign credentials: another install's, valid there (#1137)", () => {
  const meAt = async (e: unknown, cred: Cred) => {
    const r = await fetchAndWait(
      worker as never,
      new Request(`${BASE}${R.me}`, {
        headers: cred.cookie
          ? { cookie: cred.cookie }
          : { authorization: `Bearer ${cred.token}` },
      }),
      e,
    );
    const body = (await r.json().catch(() => ({}))) as {
      user?: { id?: string };
    };
    return { status: r.status, id: body.user?.id };
  };
  const toolsAt = async (e: unknown, token: string) => {
    const r = await fetchAndWait(
      worker as never,
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      e,
    );
    await r.body?.cancel();
    return r.status;
  };

  it("every credential kind has a foreign case, and every foreign caller is a matrix caller", () => {
    expect(Object.keys(FOREIGN_KINDS).sort()).toEqual(
      [
        "OAuth access token",
        "PAT",
        "content URL token",
        "session cookie",
        "upload URL signature",
      ].sort(),
    );
    const callers = Object.values(FOREIGN_KINDS).filter(
      (v) => v !== "foreign signed URLs",
    );
    expect([...callers].sort()).toEqual([...FOREIGN_CALLERS].sort());
    for (const c of FOREIGN_CALLERS) {
      expect(CALLERS).toContain(c);
      expect(TRAITS[c]).toEqual(TRAITS.anonymous);
    }
    // Each sends exactly one credential, of its own kind.
    const sent = (c: Cred) =>
      Object.keys(c).filter((k) => k === "cookie" || k === "token");
    expect(sent(w.creds.foreignSession)).toEqual(["cookie"]);
    expect(sent(w.creds.foreignPat)).toEqual(["token"]);
    expect(w.creds.foreignPat.token).toMatch(/^oa_pat_/);
    expect(sent(w.creds.foreignOAuth)).toEqual(["token"]);
    expect(w.creds.foreignOAuth.token).toMatch(/^[^:]+:[^:]+:[^:]+$/);
    // Bearer writes (cookie write probes sent by token) only for callers
    // every write must refuse: the foreign token callers.
    expect(CALLERS.filter((c) => w.creds[c].bearerWrites).sort()).toEqual([
      "foreignOAuth",
      "foreignPat",
    ]);
  });

  it("each works at A, the install that issued it, as B's owner id; at B it is no one", async () => {
    const { a, subject } = w.foreign;
    for (const c of ["foreignSession", "foreignPat"] as const) {
      expect(await meAt(a, w.creds[c]), `${c} at A`).toEqual({
        status: 200,
        id: subject,
      });
      expect((await meAt(E, w.creds[c])).status, `${c} at B`).toBe(401);
    }
    const oauth = w.creds.foreignOAuth.token as string;
    expect(await toolsAt(a, oauth), "foreignOAuth at A").toBe(200);
    expect(await toolsAt(E, oauth), "foreignOAuth at B").toBe(401);
    // B's own owner credential, the same request: the subject is real at B.
    expect(await meAt(E, w.creds.orgOwner)).toEqual({
      status: 200,
      id: subject,
    });
  });

  it("foreign signed URLs: A's content tokens and upload signature for B's ids are refused at B", async () => {
    const { a, subject } = w.foreign;
    const viewerFor = async (id: string) => {
      const user = await getUserWithEpoch(E, id);
      if (!user) throw new Error(`Missing fixture user ${id}`);
      return { uid: id, epoch: user.sessionEpoch };
    };
    const owner = await viewerFor(subject);
    const sharedGuest = await viewerFor(w.users.guestShared as string);
    const load = async (path: string) => {
      const r = await io.fetch?.(new Request(`${CONTENT}${path}`));
      await r?.body?.cancel();
      return r?.status ?? 0;
    };
    const got: Record<string, number> = {};
    const exp: Record<string, number | "refused"> = {};
    for (const art of ARTIFACTS) {
      const viewer =
        art === "personalPrivate" || art === "spacePrivate"
          ? sharedGuest
          : owner;
      for (const [kind, mode, v] of [
        ["frame", "frame", null],
        ["frame, viewer-bound", "frame", viewer],
        ["dl", "dl", null],
        ["dl, viewer-bound", "dl", viewer],
      ] as const) {
        const id = w.ids[art];
        // B's own signature on the same URL: served (the trash: 404), so
        // the request shape works and only the key differs.
        const own = await load(await contentPath(E, id, mode, v));
        got[`${art} ${kind} B's key`] = own;
        exp[`${art} ${kind} B's key`] = art.startsWith("deleted") ? 404 : 200;
        const foreign = await load(await contentPath(a, id, mode, v));
        got[`${art} ${kind} A's key`] = foreign;
        exp[`${art} ${kind} A's key`] = "refused";
      }
    }
    for (const k of Object.keys(exp))
      if (exp[k] === "refused") {
        expect([401, 403, 404], k).toContain(got[k]);
        exp[k] = got[k] as number;
      }
    expect(got).toEqual(exp);

    // A real pending upload at B (its owner's), then A's signature for it.
    const created = await fetchAndWait(
      worker as never,
      new Request(`${BASE}/api/v1/uploads`, {
        method: "POST",
        headers: {
          cookie: w.creds.personalOwner.cookie as string,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ path: "foreign.txt", size: 3 }),
      }),
      E,
    );
    expect(created.status).toBe(201);
    const { uploadId, url } = (await created.json()) as {
      uploadId: string;
      url: string;
    };
    const put = async (q: string) => {
      const r = await io.fetch?.(
        new Request(`${BASE}/api/v1/uploads/${uploadId}?${q}`, {
          method: "PUT",
          headers: { "content-length": "3", "content-type": "text/plain" },
          body: "abc",
        }),
      );
      await r?.body?.cancel();
      return r?.status;
    };
    expect(await put(await uploadQuery(a, uploadId)), "A's signature").toBe(
      404,
    );
    // B's own URL for it still works: A's attempt took nothing.
    expect(await put(new URL(url).search.slice(1)), "B's own URL").toBeLessThan(
      300,
    );
  });
});

/**
 * Known bugs, pinned so the suite stays green and fails once they are fixed
 * (then delete the entry). None today (B1, a restricted member's PAT at
 * /mcp, was fixed in #606).
 */
const KNOWN: Partial<Record<CallerName, { via: string; traits: Traits }>> = {};

/**
 * The bus is off on this world (busOn false): the hosted run, as on
 * staging's red-line installs (HOSTED 1, no bus feature for an rl- slug).
 * Then its MCP tool isn't offered (mcp/tools/bus.ts registerBusTools) and
 * these routes answer 404 to everyone (bus/routes.ts), as the live per-route
 * file's bus-off cases on staging (cloud tests/redline/src/surfaces.ts
 * BUS_TOOLS, BUS_OFF_ROUTES and the roleWriter writes). Self-hosted (the
 * default run) the bus is on.
 */
const BUS_OFF = !busOn(E);
const BUS_TOOL_SURFACES = new Set(["mcp bus_role_propose"]);
/** #3998: artifacts.streams defaults to false; its surfaces fail closed (404). */
const STREAMS_OFF = true;
const STREAM_SURFACES = new Set([
  "ws stream",
  "rest stream action",
  "mcp stream_health",
]);
/**
 * With onboarding.context_bootstrap off these answer 404 to everyone
 * (#5643; memory-proposals.5643.test.ts proves who may call them when on,
 * hosted and self-hosted).
 */
const CONTEXT_BOOTSTRAP_OFF = true;
const CONTEXT_BOOTSTRAP_SURFACES = new Set(["mcp stage_memory_proposals"]);
const CONTEXT_BOOTSTRAP_OFF_ROUTES = new Set([
  "GET /api/v1/memory/proposals",
  "POST /api/v1/memory/proposals",
  "PATCH /api/v1/memory/proposals/:id",
  "POST /api/v1/memory/proposals/review",
  "POST /api/v1/memory/proposals/distill",
  "GET /api/v1/memory/proposals/distill/:receiptId",
]);
const CONTEXT_BOOTSTRAP_ON = {
  ...E,
  FLAG_OVERRIDES: `${E.FLAG_OVERRIDES},onboarding.context_bootstrap=true,agents.hosted_ai=true`,
};
/**
 * With capture.email off these answer 404 to everyone (#5725;
 * email-capture.5725.test.ts proves member-only interactive access with it on).
 */
const CAPTURE_EMAIL_OFF = true;
const CAPTURE_EMAIL_OFF_ROUTES = new Set([
  "GET /api/v1/capture/email",
  "PUT /api/v1/capture/email",
  "POST /api/v1/capture/email/rotate",
]);
const CAPTURE_EMAIL_ON = {
  ...E,
  FLAG_OVERRIDES: `${E.FLAG_OVERRIDES},capture.email=true`,
};
/**
 * With capture.url off this answers 404 to everyone (#5722;
 * url-capture.5722.test.ts proves member-only interactive access with it on).
 */
const CAPTURE_URL_OFF = true;
const CAPTURE_URL_OFF_ROUTES = new Set([
  "POST /api/v1/capture/url",
  "POST /api/v1/capture/url/preview",
]);
const CAPTURE_URL_ON = {
  ...E,
  FLAG_OVERRIDES: `${E.FLAG_OVERRIDES},capture.url=true`,
};
/**
 * With capture.meetings off this answers 404 to everyone (#5723;
 * meeting-capture.5723.test.ts proves member-only interactive access with it on).
 */
const CAPTURE_MEETINGS_OFF = true;
const CAPTURE_MEETINGS_OFF_ROUTES = new Set(["POST /api/v1/capture/meeting"]);
const CAPTURE_MEETINGS_ON = {
  ...E,
  FLAG_OVERRIDES: `${E.FLAG_OVERRIDES},capture.meetings=true`,
};
/**
 * With capture.chrome_extension off these answer 404 to everyone (#6011;
 * chrome-extension.6011.test.ts proves member-only interactive access with it on).
 */
const CAPTURE_CHROME_EXTENSION_OFF = true;
const CAPTURE_CHROME_EXTENSION_OFF_ROUTES = new Set([
  "GET /api/v1/capture/chrome-extension",
  "PUT /api/v1/capture/chrome-extension",
]);
const CAPTURE_CHROME_EXTENSION_ON = {
  ...E,
  FLAG_OVERRIDES: `${E.FLAG_OVERRIDES},capture.chrome_extension=true`,
};
/**
 * With admin.support_access off (or self-hosted) these answer 404 to everyone
 * (open-artifacts-cloud#1132; support-access-telemetry.1132.test.ts proves the
 * full hosted + flag-on matrix).
 */
const SUPPORT_ACCESS_OFF = true;
const SUPPORT_ACCESS_OFF_ROUTES = new Set([
  "GET /api/v1/me/support-access",
  "POST /api/v1/me/support-access",
  "DELETE /api/v1/me/support-access",
  "POST /api/v1/support-access/exit",
]);
const SUPPORT_ACCESS_ON = {
  ...E,
  HOSTED: "1",
  FLAG_OVERRIDES: `${E.FLAG_OVERRIDES},admin.support_access=true`,
};
/**
 * With ai.library_thread off these answer 404 to everyone (#5948;
 * library-thread.5948.test.ts proves who may call them when on, hosted and
 * self-hosted).
 */
const LIBRARY_THREAD_OFF = true;
const LIBRARY_THREAD_OFF_ROUTES = new Set([
  "GET /api/v1/assistant/thread",
  "DELETE /api/v1/assistant/thread",
  "POST /api/v1/assistant/thread/messages",
  "POST /api/v1/assistant/thread/stop",
  "POST /api/v1/assistant/thread/promote",
  "DELETE /api/v1/assistant/thread/draft",
  "POST /api/v1/assistant/thread/read",
  "POST /api/v1/assistant/thread/approvals",
  "POST /api/v1/assistant/thread/pictures",
  "PUT /api/v1/assistant/thread/pictures/:pictureId",
  "GET /api/v1/assistant/thread/pictures/:pictureId",
]);
const LIBRARY_THREAD_ON = {
  ...E,
  FLAG_OVERRIDES: `${E.FLAG_OVERRIDES},ai.library_thread=true,agents.hosted_ai=true`,
};
/**
 * With ai.assistant_personalization off these answer 404 to everyone (#6108;
 * assistant-personalization.6108.test.ts proves who may call them when on).
 */
const ASSISTANT_PERSONALIZATION_OFF = true;
const ASSISTANT_PERSONALIZATION_OFF_ROUTES = new Set([
  "GET /api/v1/assistant/identity",
  "PATCH /api/v1/assistant/identity",
  "GET /api/v1/assistant/identity/handle",
  "PUT /api/v1/assistant/identity/avatar",
  "DELETE /api/v1/assistant/identity/avatar",
  "GET /api/v1/assistant/avatars/:userId",
]);
const ASSISTANT_PERSONALIZATION_ON = {
  ...E,
  FLAG_OVERRIDES: `${E.FLAG_OVERRIDES},ai.assistant_personalization=true,agents.hosted_ai=true`,
};
/**
 * With ai.frontier_models off these answer 404 to everyone (#6142;
 * frontier-models.6142.test.ts proves who may call them when on).
 */
const FRONTIER_MODELS_OFF = true;
const FRONTIER_MODELS_OFF_ROUTES = new Set([
  "GET /api/v1/assistant/model",
  "PATCH /api/v1/assistant/model",
]);
const FRONTIER_MODELS_ON = {
  ...E,
  FLAG_OVERRIDES: `${E.FLAG_OVERRIDES},ai.frontier_models=true,agents.hosted_ai=true`,
};
/**
 * With onboarding.wizard_v1 off these answer 404 to everyone (#6109;
 * onboarding-wizard.6109.test.ts proves who may call them when on).
 */
const ONBOARDING_WIZARD_OFF = true;
const ONBOARDING_WIZARD_OFF_ROUTES = new Set([
  "GET /api/v1/onboarding/wizard",
  "PATCH /api/v1/onboarding",
  "POST /api/v1/onboarding/starter",
]);
const ONBOARDING_WIZARD_ON = {
  ...E,
  FLAG_OVERRIDES: `${E.FLAG_OVERRIDES},onboarding.wizard_v1=true`,
};
const BUS_OFF_ROUTES = new Set([
  "GET /api/v1/bus/ping",
  "POST /api/v1/bus/roles",
  "PUT /api/v1/bus/roles",
  "POST /api/v1/bus/roles/proposals/:id",
  "DELETE /api/v1/bus/roles/:id",
  "PUT /api/v1/bus/links",
  "DELETE /api/v1/bus/links/:id",
  "PUT /api/v1/bus/reach",
  "DELETE /api/v1/bus/reach/:id",
]);
/** Skip ordinary policy cases for unavailable features. Hidden tools are probed separately. */
const notOffered = (s: Surface) =>
  (HOSTED_RUN && s.offeredTool?.startsWith("github_")) ||
  (BUS_OFF && BUS_TOOL_SURFACES.has(s.name)) ||
  (STREAMS_OFF && STREAM_SURFACES.has(s.name)) ||
  (CONTEXT_BOOTSTRAP_OFF && CONTEXT_BOOTSTRAP_SURFACES.has(s.name));

/**
 * One caller's row on one surface: every artifact, probed. A surface with a
 * real mode (#839) writes for real on a per-cell copy and counts only its
 * documented success as allowed.
 */
async function row(
  s: Surface,
  cred: Cred,
  want: (art: ArtifactName) => string,
  ids: Record<ArtifactName, string> = w.ids,
  editorsOnly = false,
) {
  const got = {} as Record<ArtifactName, string>;
  const exp = {} as Record<ArtifactName, string>;
  await Promise.all(
    ARTIFACTS.map(async (art) => {
      const copy = s.real || s.mutates === "access";
      const id = copy
        ? await w.clone(art, {
            editorsOnly,
            noThumbnail: s.realCopy === "noThumbnail",
          })
        : s.fixture === "slides"
          ? w.slidesIds[art]
          : ids[art];
      got[art] = await (s.real ?? s.probe)(BASE, cred, id, {
        ...io,
        real: w.artReal,
      }).catch((e: Error) => `error: ${e.message}`);
      exp[art] = want(art);
    }),
  );
  return { got, exp };
}

const want = (who: CallerName, s: Surface) => (art: ArtifactName) => {
  const bug = KNOWN[who];
  return expected(
    who,
    art,
    s.action,
    s.via,
    bug?.via === s.via ? bug.traits : traitsFor(who, HOSTED_RUN),
    "viewers",
    HOSTED_RUN,
  );
};

describe("artifact surfaces (sync stale 8 days)", () => {
  describe.each(SURFACES.filter((s) => !notOffered(s)).map((s) => ({ ...s })))(
    "$name",
    (s) => {
      it.concurrent.each(CALLERS.map((c) => [c]))(
        "%s",
        async (who) => {
          const { got, exp } = await row(s, w.creds[who], want(who, s));
          expect(got).toEqual(exp);
        },
        SLOW,
      );
      it.concurrent(
        "staleSynced's PAT (its grant runs above)",
        async () => {
          const cred = { ...w.creds.staleSynced, token: w.staleSyncedPat };
          const { got, exp } = await row(s, cred, want("staleSynced", s));
          expect(got).toEqual(exp);
        },
        SLOW,
      );
      // The 24 h browser-session cap while sync is unhealthy (T18): a synced
      // user's 25 h old cookie resolves to no one; a 23 h one still works.
      it.concurrent.each([
        [25, "anonymous"],
        [23, "staleSynced"],
      ] as const)(
        "staleSynced's %i h old cookie",
        async (hours, as) => {
          const cred = {
            cookie: await cookieOf(
              w.users.staleSynced as string,
              hours * 3_600_000,
            ),
          };
          const { got, exp } = await row(s, cred, (art) =>
            s.via === "rest"
              ? expected(as, art, s.action, s.via)
              : expected("anonymous", art, s.action, s.via),
          );
          expect(got).toEqual(exp);
        },
        SLOW,
      );
    },
  );
});

describe("unattended live data over plain HTTP (#3925)", () => {
  it("enforces token scope, revocation and the page's writer policy independently of link history", async () => {
    const id = await w.clone("spacePrivate", { editorsOnly: true });
    const editor = w.users.spaceEditor as string;
    const script = await createPat(E, editor, "status publisher");
    const readOnly = await createPat(E, editor, "status reader", "read");
    const target = { id, collection: "status", docId: "current" };
    const read = (cred: Cred) =>
      callTool(io, BASE, cred, "artifact_data_get", target);
    const write = (cred: Cred, state: string) =>
      callTool(io, BASE, cred, "artifact_data_set", {
        ...target,
        data: { state },
      });

    if (busOn(E)) {
      // Only this PAT linked. It cannot write without proof, even for an
      // editor, and a denied page still gets its ordinary authorization error.
      const chat = await createPat(E, editor, "chat");
      await (await hubOf(editor)).linkVerdict({
        cred: `token:${chat.id}`,
        linked: true,
        call: false,
      });
      expect((await write(chat, "chat")).text).toMatch(/^not_linked:/);
      const denied = await callTool(io, BASE, chat, "artifact_data_set", {
        ...target,
        id: w.ids.personalPrivate,
        data: { state: "private" },
      });
      expect(denied.text).toMatch(/^not_found:/);
    }

    expect(await write(script, "ready")).toMatchObject({
      http: 200,
      isError: false,
      structured: { data: { state: "ready" } },
    });
    const snapshot = await read(readOnly);
    expect(snapshot).toMatchObject({
      http: 200,
      isError: false,
      structured: { doc: { data: { state: "ready" } } },
    });
    const denied = await write(readOnly, "read-only");
    expect(denied.http).toBe(403);
    expect(denied.text).toContain("insufficient_scope");
    expect((await write(w.creds.spaceViewer, "viewer")).text).toMatch(
      /^data_editors_only:/,
    );

    const revoked = await io.fetch?.(
      new Request(`${BASE}${R.token(script.id)}`, {
        method: "DELETE",
        headers: { cookie: await cookieOf(editor), "x-oa-request": "1" },
      }),
    );
    expect(revoked?.status).toBe(204);
    expect((await write(script, "revoked")).http).toBe(401);
    expect((await read(script)).http).toBe(401);
    expect(await read(readOnly)).toEqual(snapshot);
  });
});

// #681: the same data-write and anon-id surfaces on copies of every artifact
// with dataWriters "editors": only uncapped editors and up write; nobody
// gets an anon id.
describe("artifact surfaces, dataWriters editors (#681)", () => {
  describe.each(
    SURFACES.filter((s) => s.action === "data.write" || s.action === "anonId"),
  )("$name", (s) => {
    it.concurrent.each(CALLERS.map((c) => [c]))(
      "%s",
      async (who) => {
        const { got, exp } = await row(
          s,
          w.creds[who],
          (art) =>
            expected(
              who,
              art,
              s.action,
              s.via,
              traitsFor(who, HOSTED_RUN),
              "editors",
              HOSTED_RUN,
            ),
          w.editorsOnly,
          true,
        );
        expect(got).toEqual(exp);
      },
      SLOW,
    );
  });
});

/**
 * A route its policy switches off under one of this world's FEATURES (the
 * table's offWhen: GET /api/v1/usage under hosted's usage_off) answers 404
 * to everyone (enforcePolicy, src/auth/route-policy.ts), and so does a bus
 * route while the bus is off (BUS_OFF_ROUTES).
 */
const switchedOff = (route: string) => {
  // GitHub Apps are self-hosted only. Exercise the deny for every hosted caller.
  if (HOSTED_RUN && route.endsWith(" /api/v1/ai/github-reads")) return true;
  if (!HAS_SHARING_GATE && route.includes(" /api/v1/xshare/")) return true;
  if (BUS_OFF && BUS_OFF_ROUTES.has(route)) return true;
  if (CONTEXT_BOOTSTRAP_OFF && CONTEXT_BOOTSTRAP_OFF_ROUTES.has(route))
    return true;
  if (CAPTURE_EMAIL_OFF && CAPTURE_EMAIL_OFF_ROUTES.has(route)) return true;
  if (CAPTURE_URL_OFF && CAPTURE_URL_OFF_ROUTES.has(route)) return true;
  if (CAPTURE_MEETINGS_OFF && CAPTURE_MEETINGS_OFF_ROUTES.has(route))
    return true;
  if (
    CAPTURE_CHROME_EXTENSION_OFF &&
    CAPTURE_CHROME_EXTENSION_OFF_ROUTES.has(route)
  )
    return true;
  if (SUPPORT_ACCESS_OFF && SUPPORT_ACCESS_OFF_ROUTES.has(route)) return true;
  if (LIBRARY_THREAD_OFF && LIBRARY_THREAD_OFF_ROUTES.has(route)) return true;
  if (
    ASSISTANT_PERSONALIZATION_OFF &&
    ASSISTANT_PERSONALIZATION_OFF_ROUTES.has(route)
  )
    return true;
  if (FRONTIER_MODELS_OFF && FRONTIER_MODELS_OFF_ROUTES.has(route)) return true;
  if (ONBOARDING_WIZARD_OFF && ONBOARDING_WIZARD_OFF_ROUTES.has(route))
    return true;
  const p = ROUTE_POLICY[route];
  return !!p && "org" in p && !!p.offWhen && featuresOf(E).includes(p.offWhen);
};

describe("instance routes", () => {
  describe.each(ORG_SURFACES.map((s) => ({ ...s })))("$route", (s) => {
    it.concurrent(
      "every caller",
      async () => {
        const got = {} as Record<CallerName, string>;
        const exp = {} as Record<CallerName, string>;
        await Promise.all(
          CALLERS.map(async (who) => {
            // On a self-hosted world (fixture E) a hosted-only route
            // refuses everyone; on any world, so does a switched-off one.
            exp[who] = switchedOff(s.route)
              ? "deny"
              : orgExpected(who, s.rule, s.route, {
                  hosted: E.HOSTED === "1",
                  ...(s.hostedOnly ? { hostedOnly: true } : {}),
                });
            // Allowed, it changes the instance: "instance writes" runs it
            // last, on its own.
            if (s.instance && exp[who] === "allow") {
              got[who] = "allow";
              return;
            }
            // Writes run for real, on this cell's own throwaways.
            const t = s.route.startsWith("GET ")
              ? target
              : { ...target, real: await w.orgReal(who, s.needs ?? []) };
            got[who] = await s
              .probe(BASE, w.creds[who], t, io)
              .catch((e: Error) => `error: ${e.message}`);
          }),
        );
        expect(got).toEqual(exp);
      },
      SLOW,
    );
  });
});

describe.runIf(HOSTED_RUN)("GitHub MCP tools on hosted", () => {
  it.each(
    SURFACES.flatMap((s) =>
      s.offeredTool?.startsWith("github_") ? [s.offeredTool] : [],
    ),
  )(
    "%s is unavailable to every caller",
    async (name) => {
      for (const who of CALLERS)
        expect(await hiddenToolAnswer(io, BASE, w.creds[who], name), who).toBe(
          "unknown_tool",
        );
    },
    SLOW,
  );
});

// The bus tool, while the bus is off: never allowed. A caller MCP admits
// finds no such tool; the rest are refused before the tool list.
describe.runIf(BUS_OFF)("bus off: its MCP tool is offered to no one", () => {
  const s = SURFACES.find((x) => x.name === "mcp bus_role_propose") as Surface;
  it.concurrent.each(CALLERS.map((c) => [c]))(
    "%s",
    async (who) => {
      const { got } = await row(s, w.creds[who], () => "deny");
      for (const [art, v] of Object.entries(got))
        expect(v, `${who} on ${art}`).toMatch(
          /^(deny|error: bus_role_propose: Tool bus_role_propose not found)$/,
        );
    },
    SLOW,
  );
});

// The status table above can't see a body: GET R.loginSettings answers 200
// whether or not the owner may change the login. On the hosted run (staging's
// props: LOGIN and LOGIN_EDITABLE true) it says editable; self-hosted, no.
describe("GET /api/v1/settings/login: editable as the install's setup says", () => {
  it.each([
    ["session", "cookie"],
    ["PAT", "token"],
  ] as const)("the owner and an admin by %s", async (_, kind) => {
    for (const who of ["orgOwner", "orgAdmin"] as const) {
      const v = w.creds[who][kind] as string;
      const r = (await io.fetch?.(
        new Request(`${BASE}${R.loginSettings}`, {
          headers:
            kind === "cookie"
              ? { cookie: v }
              : { authorization: `Bearer ${v}` },
        }),
      )) as Response;
      expect(r.status, `${who} by ${kind}`).toBe(200);
      const body = (await r.json()) as { editable?: unknown };
      expect(body.editable, `${who} by ${kind}`).toBe(HOSTED_RUN);
    }
  });
});

describe("personal connectors, model keys and PDF receipts require a browser session", () => {
  const routes = Object.keys(ROUTE_POLICY).filter(
    (route) =>
      route.includes(" /api/v1/ai/connectors") ||
      route.includes(" /api/v1/ai/github-reads") ||
      route.includes(" /api/v1/ai/byok") ||
      route.includes(" /api/v1/ai/pdf/"),
  );
  it.each(["PAT", "MCP OAuth"] as const)(
    "refuses %s on every connector, GitHub grant, model key and private PDF route",
    async (kind) => {
      expect(routes).toHaveLength(23);
      const email =
        kind === "PAT"
          ? "connectorpat@example.com"
          : "connectoroauth@example.com";
      const actor = await login(email, "member");
      const token =
        kind === "PAT"
          ? (await createPat(E, actor.userId, "connectors")).token
          : (await oauthToken(email, "Connectors", actor)).accessToken;
      const app = createApp();
      for (const route of routes) {
        expect(INTERACTIVE_ROUTES.has(route), route).toBe(true);
        const [method, path] = route.split(" ");
        for (const cookie of [undefined, actor.cookie]) {
          const result = await fetchAndWait(
            app,
            new Request(
              BASE +
                path
                  .replace(":id", "test")
                  .replace(":token", "probe_token_1234567890123456")
                  .replace(":assistantKey", "hosted%3Aassistant"),
              {
                method,
                headers: {
                  authorization: `Bearer ${token}`,
                  ...(cookie ? { cookie } : {}),
                  "x-oa-request": "1",
                },
              },
            ),
            E,
          );
          expect(result.status, route).toBe(403);
          expect(await result.json()).toMatchObject({
            error: { code: "members_only" },
          });
        }
      }
    },
  );
});

describe("ownership changes require a browser session", () => {
  const temporaryOwners: string[] = [];
  afterAll(async () => {
    // The later recovery matrix starts with the world's single active owner.
    await env.DB.prepare(
      "update users set role = 'member' where id in (select value from json_each(?))",
    )
      .bind(JSON.stringify(temporaryOwners))
      .run();
  });
  it.each(["PAT", "agent machine", "MCP OAuth"] as const)(
    "%s cannot promote, demote or leave",
    async (kind) => {
      const email = `owner-${kind.split(" ")[0].toLowerCase()}@owner.test`;
      const actor = await login(email, "owner");
      const second = await login(`second-${email}`, "owner");
      temporaryOwners.push(actor.userId, second.userId);
      const target = await login(`member-${email}`, "member");
      const token =
        kind === "PAT"
          ? (await createPat(E, actor.userId, "ownership matrix")).token
          : kind === "agent machine"
            ? (await machine("ownership matrix", actor.userId)).token
            : (await oauthToken(email, "Ownership Matrix", actor)).accessToken;
      for (const [method, id, role] of [
        ["PATCH", target.userId, "owner"],
        ["PATCH", second.userId, "member"],
        ["DELETE", actor.userId, undefined],
      ] as const) {
        const result = await fetchAndWait(
          createApp(),
          new Request(`${BASE}${R.member(id)}`, {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              "x-oa-request": "1",
              "content-type": "application/json",
            },
            body: role ? JSON.stringify({ role }) : undefined,
          }),
          E,
        );
        expect(
          [401, 403, 404],
          `${kind} ${method} ${role ?? "leave"}`,
        ).toContain(result.status);
      }
      for (const [user, role] of [
        [actor, "owner"],
        [second, "owner"],
        [target, "member"],
      ] as const)
        expect((await getUser(E, user.userId))?.role).toBe(role);
    },
  );
});

describe("directory disconnect: cookie sessions only, plus the platform system job", () => {
  it("no bearer token disconnects, the org owner's PAT included", async () => {
    const got: Record<string, number> = {};
    for (const who of CALLERS) {
      const token = w.creds[who].token;
      if (!token) continue;
      for (const method of ["POST", "DELETE"] as const) {
        const r = await fetchAndWait(
          createApp(),
          new Request(
            `${BASE}${method === "POST" ? R.directoryDisconnect : R.directory}`,
            { method, headers: { authorization: `Bearer ${token}` } },
          ),
          env,
        );
        await r.body?.cancel();
        got[`${who} ${method}`] = r.status;
      }
    }
    expect(Object.keys(got)).toContain("orgOwner POST");
    for (const [k, s] of Object.entries(got))
      expect([401, 403, 404], k).toContain(s);
  });

  it("system jobs run only by scheduled() name; an unknown one is refused", async () => {
    const ctx = createTrackedExecutionContext();
    await expect(
      scheduled({ cron: DIRECTORY_DISCONNECT_CRON }, env as never, ctx),
    ).resolves.toBeUndefined();
    await expect(
      scheduled({ cron: "oa:directory-disconnect-x" }, env as never, ctx),
    ).rejects.toThrow("unknown system job");
    await waitOnExecutionContext(ctx);
  });
});

/**
 * Option C (#839): red-line and scripts/authz-probe.ts run the instance
 * write probes in refusal mode against a live world (the "no-directory"
 * ones included: red-line runs them). Run every one, as every caller, with
 * this world's target and with a red-line-shaped one (no spaceMemberId or
 * groupId), and prove nothing was written: the world space S gained no
 * member row, and no audit row was written anywhere but the owner's broker
 * check (POST admin/broker-check audits each run). Every route must have
 * sent at least one write request, counted at the fetch.
 */
describe("refusal mode writes nothing on the world space", () => {
  it(
    "every refusal-mode instance write, every caller, both target shapes",
    async () => {
      const S = w.spaces.S;
      const members = async () =>
        (
          await env.DB.prepare(
            "select user_id, role, source from space_members where space_id = ? order by user_id",
          )
            .bind(S)
            .all()
        ).results;
      const before = await members();
      const since = Date.now();
      const redline: OrgTarget = {
        spaceId: target.spaceId,
        memberId: target.memberId,
        departedId: target.departedId,
      };
      const routes = ORG_SURFACES.filter(
        (s) => !s.route.startsWith("GET ") && s.realOnly !== true && !s.mutates,
      );
      // Write requests that reached the Worker, per route (GET R.me for
      // the caller's own id doesn't count).
      const sent: Record<string, number> = Object.fromEntries(
        routes.map((s) => [s.route, 0]),
      );
      for (const t of [target, redline])
        await Promise.all(
          routes.flatMap((s) =>
            CALLERS.map(async (who) => {
              const counted: ProbeIO = {
                ...io,
                fetch: (req) => {
                  if (req.method !== "GET")
                    sent[s.route] = (sent[s.route] ?? 0) + 1;
                  return io.fetch?.(req) as Promise<Response>;
                },
              };
              // A verdict or a refusal to send: neither may write.
              await s
                .probe(BASE, w.creds[who], t, counted)
                .catch(() => "error");
            }),
          ),
        );
      expect(
        Object.entries(sent)
          .filter(([, n]) => n === 0)
          .map(([r]) => r),
      ).toEqual([]);
      expect(await members()).toEqual(before);
      const audit = (
        await env.DB.prepare(
          "select action, target_id, space_id from audit_events where at >= ? and action <> 'auth.broker_check'",
        )
          .bind(since)
          .all()
      ).results;
      expect(audit).toEqual([]);
    },
    SLOW,
  );
});

describe("space writes (the service rules behind { user })", () => {
  describe.each(SPACE_SURFACES.map((s) => ({ ...s })))("$name", (s) => {
    it.concurrent(
      "every caller",
      async () => {
        const got = {} as Record<CallerName, string>;
        const exp = {} as Record<CallerName, string>;
        await Promise.all(
          CALLERS.map(async (who) => {
            const t = s.mutates
              ? { ...space, cloneId: await w.cloneSpace() }
              : space;
            got[who] = await s
              .probe(BASE, w.creds[who], t, io)
              .catch((e: Error) => `error: ${e.message}`);
            exp[who] = spaceExpected(who, s.rule, HOSTED_RUN);
          }),
        );
        expect(got).toEqual(exp);
      },
      SLOW,
    );
  });
});

describe("attack seeds: another member's personal space", () => {
  const send = (path: string, cookie: string, method = "GET", body?: unknown) =>
    io.fetch?.(
      new Request(`${BASE}${path}`, {
        method,
        headers: {
          cookie,
          "x-oa-request": "1",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    ) as Promise<Response>;
  const count = async (space: string) =>
    (
      await env.DB.prepare(
        "select count(*) n from artifacts where space_id = ?",
      )
        .bind(space)
        .first<{ n: number }>()
    )?.n ?? 0;

  it("publish into it, move into it and list it are refused for everyone else", async () => {
    const other = w.spaces.otherPersonal;
    const before = await count(other);
    for (const who of ["orgOwner", "spaceManager", "personalOwner"] as const) {
      const cookie = w.creds[who].cookie as string;
      const pub = await send(R.artifacts, cookie, "POST", {
        title: "x",
        format: "html",
        content: "<p>x</p>",
        spaceId: other,
      });
      expect([400, 403, 404], `${who} publish`).toContain(pub.status);
      const art = await w.clone(
        who === "personalOwner" ? "personalPrivate" : "spacePrivate",
      );
      const mv = await send(`${R.artifact(art)}/move`, cookie, "POST", {
        spaceId: other,
      });
      expect([400, 403, 404], `${who} move`).toContain(mv.status);
      const ls = await send(
        `${R.artifacts}?scope=space&spaceId=${other}`,
        cookie,
      );
      expect([400, 403, 404], `${who} list`).toContain(ls.status);
    }
    expect(await count(other)).toBe(before);
  });
});

/** One cell of scripts/authz-probe.ts against this world. */
async function probeCell(name: string) {
  const lines: string[] = [];
  const code = await main(
    ["--base", BASE, "--creds", "world.json"],
    {},
    {
      log: (l) => lines.push(l),
      fetch: io.fetch,
      only: (n) => n === name,
      readFile: async () =>
        JSON.stringify({
          callers: w.creds,
          artifacts: w.ids,
          slidesArtifacts: w.slidesIds,
          org: target,
          space,
          contentBase: io.contentBase,
          guestsReadOnly: HOSTED_RUN,
        }),
    },
  );
  expect(lines.filter((l) => l.startsWith("MISMATCH"))).toEqual([]);
  expect(code).toBe(0);
  expect(lines.at(-1)).toMatch(/^[1-9]\d* cells, \d+ mismatches$/);
}

/** The one cell whose answer depends on latency (BUS_HUB_TIMEOUT_MS): see the describe below. */
const PING_CELL = "GET /api/v1/bus/ping";

describe("scripts/authz-probe.ts against this world (read-only cells)", () => {
  it("skips presenter notes without explicit Slides targets", async () => {
    const lines: string[] = [];
    const code = await main(
      ["--base", BASE, "--creds", "world.json"],
      {},
      {
        log: (line) => lines.push(line),
        fetch: async (request) => {
          expect(new URL(request.url).pathname).not.toContain(
            "presenter-notes",
          );
          return (await io.fetch?.(request)) as Response;
        },
        only: (name) => name === "rest presenter notes",
        readFile: async () =>
          JSON.stringify({ callers: w.creds, artifacts: w.ids }),
      },
    );
    expect(code).toBe(0);
    expect(lines.at(-1)).toBe("0 cells, 0 mismatches");
  });
  // The role proposal probe makes a real link-verdict RPC. Await its answer
  // under concurrent load so the matrix measures access, not hub latency.
  const verdictBound = lookupBounds.verdict;
  beforeAll(() => {
    lookupBounds.verdict = null;
  });
  afterAll(() => {
    lookupBounds.verdict = verdictBound;
  });

  const names = [
    ...SURFACES.filter((s) => !s.mutates && !notOffered(s)).map((s) => s.name),
    // realOnly: no refusal mode holds in this world (the instance routes
    // above run them for real).
    // A switched-off route is the instance routes' deny for everyone, as is
    // a hosted-only route off hosted (the probe script can't tell a hosted
    // install; the instance routes above check that deny).
    ...ORG_SURFACES.filter(
      (s) =>
        !s.mutates &&
        !s.realOnly &&
        !switchedOff(s.route) &&
        !(s.hostedOnly && E.HOSTED !== "1"),
    ).map((s) => s.route),
    ...SPACE_SURFACES.filter((s) => !s.mutates).map((s) => s.name),
  ];
  // The ping cell is the one answer that depends on latency: the hub must
  // answer inside BUS_HUB_TIMEOUT_MS (2 s), and 300 cells released together
  // can stall the one isolate for longer than that, which turns the cell into
  // a 503 that says nothing about who may ask. It runs alone, after them.
  it.concurrent.each(names.filter((n) => n !== PING_CELL).map((n) => [n]))(
    "%s",
    probeCell,
    SLOW,
  );
});

// A switched-off route (the hosted run, bus off) is the instance routes' deny
// for everyone, as in the group above: no cell to probe there.
describe.skipIf(switchedOff(PING_CELL))(
  "scripts/authz-probe.ts against this world (the ping cell, alone)",
  () => {
    it(PING_CELL, () => probeCell(PING_CELL), SLOW);
  },
);

describe("scripts/authz-probe.ts on an install whose tools/list hides edit_doc", () => {
  // tools/list without edit_doc. `calls` "unknown": a call to it answers
  // the unknown-tool error, as a real install without it does; "callable":
  // calls still reach the tool.
  const hide =
    (calls: "unknown" | "callable") =>
    async (req: Request): Promise<Response> => {
      const r = (await io.fetch?.(req.clone() as never)) as Response;
      const body = (await req.clone().text()) || "";
      if (body.includes('"tools/list"')) {
        const text = await r.text();
        const strip = (j: string) => {
          const m = JSON.parse(j) as {
            result?: { tools?: { name: string }[] };
          };
          if (m.result?.tools)
            m.result.tools = m.result.tools.filter(
              (t) => t.name !== "edit_doc",
            );
          return JSON.stringify(m);
        };
        const out = text.trimStart().startsWith("{")
          ? strip(text)
          : text
              .split("\n")
              .map((l) =>
                l.startsWith("data:") ? `data:${strip(l.slice(5))}` : l,
              )
              .join("\n");
        return new Response(out, { status: r.status, headers: r.headers });
      }
      if (calls === "unknown" && body.includes('"name":"edit_doc"'))
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32602, message: "Tool edit_doc not found" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      return r;
    };
  const run = async (fetch: typeof io.fetch) => {
    const lines: string[] = [];
    await main(
      ["--base", BASE, "--creds", "world.json"],
      {},
      {
        log: (l) => lines.push(l),
        fetch,
        only: (n) => n === "mcp edit_doc",
        readFile: async () =>
          JSON.stringify({ callers: w.creds, artifacts: w.ids }),
      },
    );
    return lines;
  };

  it(
    "hidden and unknown: every caller gets the unknown-tool answer, no mismatch",
    async () => {
      const lines = await run(hide("unknown"));
      expect(lines.filter((l) => l.startsWith("MISMATCH"))).toEqual([]);
      expect(lines.at(-1)).toMatch(/^[1-9]\d* cells, 0 mismatches$/);
    },
    SLOW,
  );

  it(
    "hidden but still callable is a mismatch",
    async () => {
      const lines = await run(hide("callable"));
      expect(lines.some((l) => l.startsWith("MISMATCH mcp edit_doc"))).toBe(
        true,
      );
    },
    SLOW,
  );

  it(
    "offered (this world opens the switch): the normal surface runs",
    async () => {
      const lines = await run(io.fetch);
      expect(lines.filter((l) => l.startsWith("MISMATCH"))).toEqual([]);
      expect(lines.at(-1)).toMatch(/^[1-9]\d* cells, 0 mismatches$/);
    },
    SLOW,
  );
});

// Last: it changes the instance's health for everything after it.
describe("customer_mismatch: synced callers resolve to no one", () => {
  beforeAll(mismatchHealth);
  afterAll(staleHealth);
  const SYNCED = ["orgOwner", "staleSynced"] as const;

  describe.each(SURFACES.filter((s) => !notOffered(s)).map((s) => ({ ...s })))(
    "$name",
    (s) => {
      it.concurrent.each([
        ...SYNCED.map((c) => [c, "cookie and token"] as const),
        ["staleSynced", "PAT"] as const,
      ])(
        "%s (%s)",
        async (who, kind) => {
          const cred =
            kind === "PAT"
              ? { ...w.creds[who], token: w.staleSyncedPat }
              : w.creds[who];
          const { got, exp } = await row(s, cred, (art) =>
            expected("anonymous", art, s.action, s.via),
          );
          expect(got).toEqual(exp);
        },
        SLOW,
      );
    },
  );

  it("GET R.me: the org owner gets break_glass_required, a synced member a plain 401", async () => {
    const me = (cookie: string) =>
      io.fetch?.(
        new Request(`${BASE}${R.me}`, { headers: { cookie } }),
      ) as Promise<Response>;
    const owner = await me(await googleCookie(w.users.orgOwner as string));
    expect(owner.status).toBe(401);
    const e = (
      (await owner.json()) as { error: { code: string; details: unknown } }
    ).error;
    expect(e.code).toBe("break_glass_required");
    expect(BreakGlassRequiredDetailsSchema.parse(e.details)).toEqual({
      fresh: true,
    });
    const member = await me(w.creds.staleSynced.cookie as string);
    expect(member.status).toBe(401);
    expect(
      ((await member.json()) as { error: { code: string } }).error.code,
    ).toBe("unauthorized");
  });

  /** Directory routes break-glass opens (T18); the rest stay anonymous. */
  const BREAK_GLASS = new Set([
    "GET /api/v1/directory",
    "GET /api/v1/directory/connect",
    "GET /api/v1/directory/callback",
    "POST /api/v1/directory/confirm",
    "POST /api/v1/directory/cancel",
    "POST /api/v1/directory/sync",
  ]);
  it(
    "rechecks the last owner and hosted contact on all six recovery routes",
    async () => {
      const owner = w.users.orgOwner as string;
      const other = w.users.staleSynced as string;
      const primary = await googleCookie(owner);
      const secondary = await googleCookie(other);
      const check = async (cookie: string, allowed: boolean) => {
        const routes = ORG_SURFACES.filter((s) => BREAK_GLASS.has(s.route));
        expect(routes).toHaveLength(BREAK_GLASS.size);
        for (const s of routes) {
          if (allowed && s.route === "POST /api/v1/directory/confirm")
            await w.seedConsent(true);
          if (allowed && s.route === "POST /api/v1/directory/cancel")
            await w.seedConsent(false);
          const result = await s.probe(
            BASE,
            { cookie },
            { ...target, real: {} },
            io,
          );
          expect(result, s.route).toBe(allowed ? "allow" : "deny");
        }
        const me = await io.fetch?.(
          new Request(`${BASE}${R.me}`, { headers: { cookie } }),
        );
        expect(me?.status).toBe(401);
        expect(
          (await me?.json<{ error: { code: string } }>())?.error.code,
        ).toBe(allowed ? "break_glass_required" : "unauthorized");
      };
      const role = (value: string) =>
        env.DB.prepare("update users set role = ? where id = ?")
          .bind(value, other)
          .run();
      await check(secondary, false); // Synced member with fresh, forced Google auth.
      await role("owner");
      try {
        // No resolved contact. The same fresh sessions confer no exemption.
        await check(primary, false);
        await env.DB.prepare(
          "insert into settings(key, value) values ('billing.contact_id', ?)",
        )
          .bind(owner)
          .run();
        await check(secondary, false); // Ordinary co-owner.
        await check(primary, HOSTED_RUN); // Billing has no authority on self-host.
        expect(
          await env.DB.prepare(
            "select count(*) as n from audit_events where action = 'directory.break_glass' and actor_id = ?",
          )
            .bind(other)
            .first("n"),
        ).toBe(0);
      } finally {
        await env.DB.prepare(
          "delete from settings where key = 'billing.contact_id'",
        ).run();
        await role("member");
      }
      await check(primary, true); // Last active owner, same cookie.
    },
    SLOW,
  );
  it(
    "break-glass: the owner's fresh forced Google session reaches the directory routes only",
    async () => {
      const cred = { cookie: await googleCookie(w.users.orgOwner as string) };
      const got: Record<string, string> = {};
      const exp: Record<string, string> = {};
      // Writes run for real; the instance ones (one consent slot) serially.
      const probe = async (s: (typeof ORG_SURFACES)[number]) => {
        const t = s.route.startsWith("GET ")
          ? target
          : { ...target, real: await w.orgReal("orgOwner", s.needs ?? []) };
        if (s.route === "POST /api/v1/directory/confirm")
          await w.seedConsent(true);
        if (s.route === "POST /api/v1/directory/cancel")
          await w.seedConsent(false);
        got[s.route] = await s
          .probe(BASE, cred, t, io)
          .catch((e: Error) => `error: ${e.message}`);
        exp[s.route] = BREAK_GLASS.has(s.route) ? "allow" : "deny";
      };
      await Promise.all(ORG_SURFACES.filter((s) => !s.instance).map(probe));
      for (const s of ORG_SURFACES.filter((x) => x.instance)) await probe(s);
      expect(got).toEqual(exp);
      // A public artifact still opens, as for anyone.
      const pub = await io.fetch?.(
        new Request(`${BASE}${R.artifact(w.ids.spacePublic)}`, {
          headers: { cookie: cred.cookie },
        }),
      );
      expect(pub?.status).toBe(200);
    },
    SLOW,
  );
  describe.each(
    SURFACES.filter((x) => x.via === "rest" && !notOffered(x)).map((s) => ({
      ...s,
    })),
  )("break-glass session on $name", (s) => {
    it.concurrent(
      "is anonymous",
      async () => {
        const cred = {
          cookie: await googleCookie(w.users.orgOwner as string),
        };
        const { got, exp } = await row(s, cred, (art) =>
          expected("anonymous", art, s.action, s.via),
        );
        expect(got).toEqual(exp);
      },
      SLOW,
    );
  });
});

/**
 * #839: every cookie write route (ROUTE_POLICY, derived, so none is missed)
 * without X-OA-Request is 403 csrf, sent with the session of a caller the
 * route admits (the matrix's own tables), so only the header is missing.
 */
describe("CSRF: a cookie write without X-OA-Request", () => {
  const WRITE = /^(POST|PUT|PATCH|DELETE) (\/api\/v1\/|\/auth\/logout$)/;
  /** Authenticated by its URL signature: no session, so no CSRF check (app.ts unlessSigned). */
  const SIGNED = [
    "PUT /api/v1/uploads/:uploadId",
    "PUT /api/v1/artifacts/:id/pictures/:pictureId",
  ];
  const routes = Object.keys(ROUTE_POLICY).filter(
    (k) => WRITE.test(k) && !SIGNED.includes(k),
  );
  it("covers every cookie write route", () => {
    expect(routes.length).toBeGreaterThan(40);
  });
  /** A caller the route admits, and the path it is sent to. */
  const admitted = (route: string): { who: CallerName; path: string } => {
    const [, path = ""] = route.split(" ");
    const s = SURFACES.find((x) => x.routes.includes(route));
    if (s)
      for (const art of ARTIFACTS)
        for (const who of CALLERS)
          if (
            expected(who, art, s.action, s.via) === "allow" &&
            who !== "anonymous"
          )
            return {
              who,
              path: path
                .replace(
                  ":id",
                  s.fixture === "slides" ? w.slidesIds[art] : w.ids[art],
                )
                .replace(":v", "1")
                .replace(":col", "c")
                .replace(":doc", "d")
                .replace(":key", "k")
                .replace(":email", encodeURIComponent(PROBE_SHARE_EMAIL)),
            };
    const o = ORG_SURFACES.find((x) => x.route === route);
    const fill = (p: string) =>
      p
        .replace(/^\/api\/v1\/spaces\/:id/, `/api/v1/spaces/${w.spaces.S}`)
        .replace(":id", w.users.otherMember as string)
        .replace(":userId", w.users.otherMember as string)
        .replace(/:[A-Za-z]+/g, "probe");
    if (o)
      for (const who of CALLERS)
        if (orgExpected(who, o.rule, route) === "allow")
          return { who, path: fill(path) };
    // Public (an upload's signed PUT, logout): any signed-in caller.
    if (PUBLIC_ROUTES.includes(route))
      return { who: "orgOwner", path: fill(path) };
    throw new Error(`${route}: no caller the route admits`);
  };
  it.concurrent.each(routes.map((r) => [r]))("%s", async (route) => {
    const { who, path } = admitted(route);
    const [method] = route.split(" ");
    const req = new Request(`${BASE}${path}`, {
      method,
      headers: {
        cookie: w.creds[who].cookie as string,
        "content-type": "application/json",
      },
      body: "{}",
    });
    // Off, a policy-gated route answers 404 before it reads the header.
    const r = CONTEXT_BOOTSTRAP_OFF_ROUTES.has(route)
      ? await fetchAndWait(worker as never, req, CONTEXT_BOOTSTRAP_ON)
      : CAPTURE_EMAIL_OFF_ROUTES.has(route)
        ? await fetchAndWait(worker as never, req, CAPTURE_EMAIL_ON)
        : CAPTURE_URL_OFF_ROUTES.has(route)
          ? await fetchAndWait(worker as never, req, CAPTURE_URL_ON)
          : CAPTURE_MEETINGS_OFF_ROUTES.has(route)
            ? await fetchAndWait(worker as never, req, CAPTURE_MEETINGS_ON)
            : CAPTURE_CHROME_EXTENSION_OFF_ROUTES.has(route)
              ? await fetchAndWait(
                  worker as never,
                  req,
                  CAPTURE_CHROME_EXTENSION_ON,
                )
              : LIBRARY_THREAD_OFF_ROUTES.has(route)
                ? await fetchAndWait(worker as never, req, LIBRARY_THREAD_ON)
                : ASSISTANT_PERSONALIZATION_OFF_ROUTES.has(route)
                  ? await fetchAndWait(
                      worker as never,
                      req,
                      ASSISTANT_PERSONALIZATION_ON,
                    )
                  : FRONTIER_MODELS_OFF_ROUTES.has(route)
                    ? await fetchAndWait(
                        worker as never,
                        req,
                        FRONTIER_MODELS_ON,
                      )
                    : ONBOARDING_WIZARD_OFF_ROUTES.has(route)
                      ? await fetchAndWait(
                          worker as never,
                          req,
                          ONBOARDING_WIZARD_ON,
                        )
                      : SUPPORT_ACCESS_OFF_ROUTES.has(route)
                        ? await fetchAndWait(
                            worker as never,
                            req,
                            SUPPORT_ACCESS_ON,
                          )
                        : await io.fetch?.(req);
    const body = (await r?.json().catch(() => ({}))) as {
      error?: { code?: string };
    };
    expect({ status: r?.status, code: body.error?.code }, `${who}`).toEqual({
      status: 403,
      code: "csrf",
    });
  });
});

/**
 * #6135: PATCH /api/v1/oauth-clients/:grantId admits capped callers and demoted
 * guests for pause (`{ enabled: false }`, probed in ORG_WRITES above), while
 * label edits (`{ label: "probe" }`) remain restricted to uncapped active team
 * members. Verify both member allows and capped/guest refusals explicitly.
 */
describe("PATCH /api/v1/oauth-clients/:grantId label edit policy (#6135)", () => {
  it.each([
    ["orgOwner", 200],
    ["orgAdmin", 200],
    ["personalOwner", 200],
    ["otherMember", 200],
    ["staleSynced", 200],
    ["restrictedContractor", 404],
    ["guestShared", 404],
    ["guestMappedEditor", 404],
    ["everySpaceGuest", 404],
    ["suspendedUser", 401],
    ["removedUser", 401],
  ] as const)("%s -> %i on { label: 'probe' }", async (who, want) => {
    const { grantId } = await w.orgReal(who, ["grantId"]);
    const r = await io.fetch?.(
      new Request(`${BASE}/api/v1/oauth-clients/${grantId}`, {
        method: "PATCH",
        headers: {
          cookie: w.creds[who].cookie as string,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ label: "probe" }),
      }),
    );
    expect(r?.status).toBe(want);
  });
});

/**
 * The OAuth store copy (#1008) is a public write with no session: only its
 * bearer key opens it, so there is no CSRF case or refusal mode. No caller's
 * cookie or token is that key: each answers 404, the header on or off, with
 * the route on. oauth-copy-route.test.ts covers the key itself.
 */
describe("POST /__oa/oauth-store/copy: no caller's credential opens it", () => {
  it("every caller's cookie and token: 404", async () => {
    const on = { ...E, OAUTH_COPY_KEY: "k".repeat(32) };
    const got: Record<string, number> = {};
    for (const who of CALLERS) {
      const { cookie, token } = w.creds[who];
      for (const [how, h] of [
        ["cookie", cookie ? { cookie } : {}],
        ["cookie+header", cookie ? { cookie, "x-oa-request": "1" } : {}],
        ["token", token ? { authorization: `Bearer ${token}` } : {}],
      ] as const) {
        const r = await fetchAndWait(
          worker as never,
          new Request(`${BASE}/__oa/oauth-store/copy`, {
            method: "POST",
            headers: { ...h, "content-type": "application/json" },
            body: "{}",
          }),
          on,
        );
        await r.body?.cancel();
        if (r.status !== 404) got[`${who} ${how}`] = r.status;
      }
    }
    expect(got).toEqual({});
  });
});

/**
 * Last: the instance-wide writes (the directory connection), each allowed
 * caller for real, serially, consent seeded per probe: sync (202), confirm
 * of an expired consent (409 conflict), cancel (204), disconnect (200), and
 * DELETE R.directory after it (204, idempotent).
 */
describe("instance writes (last: they change the directory connection)", () => {
  it(
    "each allowed caller, for real",
    async () => {
      const got: Record<string, string> = {};
      const exp: Record<string, string> = {};
      for (const s of ORG_SURFACES.filter((x) => x.instance))
        for (const who of CALLERS) {
          if (orgExpected(who, s.rule, s.route) !== "allow") continue;
          if (s.route === "POST /api/v1/directory/confirm")
            await w.seedConsent(true);
          if (s.route === "POST /api/v1/directory/cancel")
            await w.seedConsent(false);
          const k = `${s.route} ${who}`;
          got[k] = await s
            .probe(BASE, w.creds[who], { ...target, real: {} }, io)
            .catch((e: Error) => `error: ${e.message}`);
          exp[k] = "allow";
        }
      expect(Object.keys(exp).length).toBeGreaterThan(0);
      expect(got).toEqual(exp);
    },
    SLOW,
  );
});
