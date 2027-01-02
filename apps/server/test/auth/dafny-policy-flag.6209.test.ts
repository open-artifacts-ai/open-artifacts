import { env } from "cloudflare:workers";
import { AUTH_DAFNY_POLICY_FLAG, type Member, newId, R } from "@oa/shared";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { readsSharesSql } from "../../src/auth/authz.js";
import {
  dafnyCan,
  dafnyCanSuggestAsCommenter,
  dafnyDecide,
  dafnyLiftsPlanCap,
  dafnyPlanRefuses,
} from "../../src/auth/dafny-policy/adapter.js";
import Policy from "../../src/auth/dafny-policy/policy.mjs";
import {
  createPolicyEvaluator,
  type DafnyPolicyEngine,
  evalCan,
  evalDecide,
  isDafnyPolicyEnabled,
  withDafnyPolicy,
} from "../../src/auth/dafny-policy/runtime.js";
import { createPat } from "../../src/auth/pat.js";
import type { CanCtx, DecisionInput } from "../../src/auth/policy.js";
import type { Env } from "../../src/env.js";
import { resetFlagsMemoryCache } from "../../src/flags/index.js";
import { fetchAndWait, login } from "../helpers.js";
import { close, connect, tool } from "../mcp-helpers.js";

const app = createApp();

const makeEnv = (over: Record<string, unknown> = {}): Env =>
  ({
    ...(env as object),
    QUONFIG_SDK_KEY: undefined,
    QUONFIG_ENV: undefined,
    FLAG_OVERRIDES: undefined,
    ...over,
  }) as unknown as Env;

const sampleOwnerInput: DecisionInput = {
  caller: { id: "alice@secret-corp.example", orgRole: "member" },
  cap: null,
  artifact: {
    spaceId: "alice@secret-corp.example",
    spaceKind: "personal",
    visibility: "private",
    deleted: false,
  },
  space: { publicLinks: true, allMembersRole: null },
  spaceRole: null,
  shareRole: null,
  allowDeleted: false,
};

const sampleDeniedInput: DecisionInput = {
  ...sampleOwnerInput,
  artifact: {
    ...sampleOwnerInput.artifact,
    spaceId: "bob@secret-corp.example",
  },
};

const sampleCanCtx: CanCtx = {
  cap: null,
  personal: true,
  anonymous: false,
  dataWriters: "editors",
  shareRole: null,
  commenterPath: false,
  inheritedCommentAccess: true,
  sealed: false,
  firstThumbnail: false,
  inheritedRead: false,
  plan: null,
  suspended: false,
};

afterEach(() => {
  vi.restoreAllMocks();
  resetFlagsMemoryCache();
});

describe("auth.dafny_policy runtime scope and dual-run guard (#6209)", () => {
  it("keeps pure TS path with zero Dafny calls and zero mismatch logs when flag is off", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const engine: DafnyPolicyEngine = {
      decide: vi.fn(dafnyDecide),
      can: vi.fn(dafnyCan),
      planRefuses: vi.fn(dafnyPlanRefuses),
      liftsPlanCap: vi.fn(dafnyLiftsPlanCap),
      canSuggestAsCommenter: vi.fn(dafnyCanSuggestAsCommenter),
    };
    const ev = createPolicyEvaluator(engine);

    expect(isDafnyPolicyEnabled()).toBe(false);
    expect(ev.decide(sampleOwnerInput)).toBe("owner");
    expect(ev.can("owner", "publish", sampleCanCtx)).toBe(true);
    expect(
      ev.planRefuses("publish", { ...sampleCanCtx, plan: "viewOnly" }),
    ).toBe(true);
    expect(ev.liftsPlanCap("plan", false, "share")).toBe(true);
    expect(
      ev.canSuggestAsCommenter(
        { role: "member" },
        {
          cap: null,
          plan: null,
          shareRole: "commenter",
          commenterPath: true,
        },
        true,
      ),
    ).toBe(true);

    expect(engine.decide).not.toHaveBeenCalled();
    expect(engine.can).not.toHaveBeenCalled();
    expect(engine.planRefuses).not.toHaveBeenCalled();
    expect(engine.liftsPlanCap).not.toHaveBeenCalled();
    expect(engine.canSuggestAsCommenter).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("evaluates via Dafny ESM when flag is on and supports nested scope overrides", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const engine: DafnyPolicyEngine = {
      decide: vi.fn(dafnyDecide),
      can: vi.fn(dafnyCan),
      planRefuses: vi.fn(dafnyPlanRefuses),
      liftsPlanCap: vi.fn(dafnyLiftsPlanCap),
      canSuggestAsCommenter: vi.fn(dafnyCanSuggestAsCommenter),
    };
    const ev = createPolicyEvaluator(engine);

    withDafnyPolicy(true, () => {
      expect(isDafnyPolicyEnabled()).toBe(true);
      expect(ev.decide(sampleOwnerInput)).toBe("owner");
      expect(ev.can("owner", "publish", sampleCanCtx)).toBe(true);
      expect(
        ev.planRefuses("publish", { ...sampleCanCtx, plan: "viewOnly" }),
      ).toBe(true);
      expect(ev.liftsPlanCap("plan", false, "share")).toBe(true);
      expect(
        ev.canSuggestAsCommenter(
          { role: "member" },
          {
            cap: null,
            plan: null,
            shareRole: "commenter",
            commenterPath: true,
          },
          true,
        ),
      ).toBe(true);

      // Nested disable must override the outer true scope.
      withDafnyPolicy(false, () => {
        expect(isDafnyPolicyEnabled()).toBe(false);
        expect(ev.decide(sampleDeniedInput)).toBeNull();
      });
      expect(isDafnyPolicyEnabled()).toBe(true);
    });

    expect(isDafnyPolicyEnabled()).toBe(false);
    expect(engine.decide).toHaveBeenCalledTimes(1);
    expect(engine.can).toHaveBeenCalledTimes(1);
    expect(engine.planRefuses).toHaveBeenCalledTimes(1);
    expect(engine.liftsPlanCap).toHaveBeenCalledTimes(1);
    expect(engine.canSuggestAsCommenter).toHaveBeenCalledTimes(1);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it("fails closed and emits privacy-safe structured logs on forced mismatches and errors", () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg: unknown) => {
      logged.push(String(msg));
    });

    const brokenEngine: DafnyPolicyEngine = {
      // Opposite of TS: denies when TS allows, allows when TS denies.
      decide: (i) => (i.artifact.spaceId === i.caller?.id ? null : "owner"),
      can: (_level, _action, _ctx) => false,
      planRefuses: () => false,
      liftsPlanCap: () => false,
      canSuggestAsCommenter: () => false,
    };
    const ev = createPolicyEvaluator(brokenEngine);

    withDafnyPolicy(true, () => {
      // decide(): TS="owner" vs Dafny=null -> fail closed (null)
      expect(ev.decide(sampleOwnerInput)).toBeNull();
      // decide(): TS=null vs Dafny="owner" -> fail closed (null)
      expect(ev.decide(sampleDeniedInput)).toBeNull();
      // can(): TS=true vs Dafny=false -> fail closed (false)
      expect(ev.can("owner", "publish", sampleCanCtx)).toBe(false);
      // planRefuses(): TS=true vs Dafny=false -> fail closed (true = refuse)
      expect(
        ev.planRefuses("publish", { ...sampleCanCtx, plan: "viewOnly" }),
      ).toBe(true);
      // liftsPlanCap(): TS=true vs Dafny=false -> fail closed (false = do not lift)
      expect(ev.liftsPlanCap("plan", false, "share")).toBe(false);
      // canSuggestAsCommenter(): TS=true vs Dafny=false -> fail closed (false)
      expect(
        ev.canSuggestAsCommenter(
          { role: "member" },
          {
            cap: null,
            plan: null,
            shareRole: "commenter",
            commenterPath: true,
          },
          true,
        ),
      ).toBe(false);
    });

    expect(logged).toHaveLength(6);
    const parsed = logged.map((line) => JSON.parse(line));
    expect(parsed).toEqual([
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "decide",
        tsResult: "owner",
        dafnyResult: null,
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "decide",
        tsResult: null,
        dafnyResult: "owner",
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "can",
        action: "publish",
        tsResult: true,
        dafnyResult: false,
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "planRefuses",
        action: "publish",
        tsResult: true,
        dafnyResult: false,
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "liftsPlanCap",
        action: "share",
        tsResult: true,
        dafnyResult: false,
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "canSuggestAsCommenter",
        tsResult: true,
        dafnyResult: false,
      },
    ]);

    // Strict privacy check: zero emails, user IDs, or space IDs ever logged.
    const joined = logged.join("\n");
    expect(joined).not.toContain("alice");
    expect(joined).not.toContain("bob");
    expect(joined).not.toContain("secret-corp");

    // Also verify fail-closed when Dafny would wrongly ALLOW (TS=false, Dafny=true)
    // and when Dafny throws unexpectedly.
    logged.length = 0;
    const permissiveAndThrowing: DafnyPolicyEngine = {
      decide: () => {
        throw new Error("boom");
      },
      can: () => true,
      planRefuses: () => {
        throw new Error("boom");
      },
      liftsPlanCap: () => true,
      canSuggestAsCommenter: () => true,
    };
    const ev2 = createPolicyEvaluator(permissiveAndThrowing);
    withDafnyPolicy(true, () => {
      expect(ev2.decide(sampleOwnerInput)).toBeNull();
      expect(ev2.can("viewer", "delete", sampleCanCtx)).toBe(false);
      expect(ev2.planRefuses("view", sampleCanCtx)).toBe(true);
      expect(ev2.liftsPlanCap("guest", false, "share")).toBe(false);
      expect(
        ev2.canSuggestAsCommenter(
          { role: "member" },
          { cap: "guest", plan: null, shareRole: "commenter" },
          true,
        ),
      ).toBe(false);
    });
    expect(logged.map((line) => JSON.parse(line))).toEqual([
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "decide",
        tsResult: "owner",
        dafnyResult: "error",
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "can",
        action: "delete",
        tsResult: false,
        dafnyResult: true,
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "planRefuses",
        action: "view",
        tsResult: false,
        dafnyResult: "error",
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "liftsPlanCap",
        action: "share",
        tsResult: false,
        dafnyResult: true,
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "canSuggestAsCommenter",
        tsResult: false,
        dafnyResult: true,
      },
    ]);
  });

  it("fails closed and emits privacy-safe logs when the TS baseline evaluator throws under flag-on", () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg: unknown) => {
      logged.push(String(msg));
    });

    const dafnyEngine: DafnyPolicyEngine = {
      decide: dafnyDecide,
      can: dafnyCan,
      planRefuses: dafnyPlanRefuses,
      liftsPlanCap: dafnyLiftsPlanCap,
      canSuggestAsCommenter: dafnyCanSuggestAsCommenter,
    };
    const throwingTsEngine: DafnyPolicyEngine = {
      decide: () => {
        throw new Error("ts decide boom for alice@secret-corp.example");
      },
      can: () => {
        throw new Error("ts can boom for alice@secret-corp.example");
      },
      planRefuses: () => {
        throw new Error("ts planRefuses boom");
      },
      liftsPlanCap: () => {
        throw new Error("ts liftsPlanCap boom");
      },
      canSuggestAsCommenter: () => {
        throw new Error("ts canSuggestAsCommenter boom");
      },
    };
    const ev = createPolicyEvaluator(dafnyEngine, throwingTsEngine);

    withDafnyPolicy(true, () => {
      expect(ev.decide(sampleOwnerInput)).toBeNull();
      expect(ev.can("owner", "publish", sampleCanCtx)).toBe(false);
      expect(ev.planRefuses("view", { ...sampleCanCtx, plan: null })).toBe(
        true,
      );
      expect(ev.liftsPlanCap("plan", false, "share")).toBe(false);
      expect(
        ev.canSuggestAsCommenter(
          { role: "member" },
          {
            cap: null,
            plan: null,
            shareRole: "commenter",
            commenterPath: true,
          },
          true,
        ),
      ).toBe(false);
    });

    expect(logged.map((line) => JSON.parse(line))).toEqual([
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "decide",
        tsResult: "error",
        dafnyResult: "owner",
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "can",
        action: "publish",
        tsResult: "error",
        dafnyResult: true,
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "planRefuses",
        action: "view",
        tsResult: "error",
        dafnyResult: false,
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "liftsPlanCap",
        action: "share",
        tsResult: "error",
        dafnyResult: true,
      },
      {
        evt: "auth_dafny_policy_mismatch",
        fn: "canSuggestAsCommenter",
        tsResult: "error",
        dafnyResult: true,
      },
    ]);

    const joined = logged.join("\n");
    expect(joined).not.toContain("alice");
    expect(joined).not.toContain("secret-corp");
    expect(joined).not.toContain("boom");
  });

  it("default exported evalDecide/evalCan agree with TS under both flag states", () => {
    expect(evalDecide(sampleOwnerInput, false)).toBe("owner");
    expect(evalDecide(sampleOwnerInput, true)).toBe("owner");
    expect(evalCan("viewer", "view", sampleCanCtx, false)).toBe(true);
    expect(evalCan("viewer", "view", sampleCanCtx, true)).toBe(true);
    expect(evalCan("viewer", "delete", sampleCanCtx, false)).toBe(false);
    expect(evalCan("viewer", "delete", sampleCanCtx, true)).toBe(false);
  });

  it("evaluates readsSharesSql inside request scope and fails closed when Dafny denies share after import", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg: unknown) => {
      logged.push(String(msg));
    });
    const dialect = new SQLiteSyncDialect();
    const member: Member = {
      id: "u-shares-1",
      email: "owner@secret-corp.example",
      name: "Owner",
      role: "owner",
      lastSeenAt: null,
    };

    // Flag ON, normal Dafny: invokes Dafny per level and yields owner + manager.
    const spyNormal = vi.spyOn(Policy.__default, "Can");
    const normalQuery = withDafnyPolicy(true, () =>
      dialect.sqlToQuery(readsSharesSql(member)),
    );
    expect(spyNormal).toHaveBeenCalled();
    expect(normalQuery.params).toContain("owner");
    expect(normalQuery.params).toContain("manager");
    expect(logged).toEqual([]);
    spyNormal.mockRestore();

    // Flag ON, Dafny forced to deny `share` AFTER module import:
    // invokes Dafny, logs privacy-safe mismatch, and fails closed to a non-matching SQL predicate.
    const shareTag = Policy.PolicyAction.create_ActShare().$tag;
    const origCan = Policy.__default.Can.bind(Policy.__default);
    const denyShareSpy = vi
      .spyOn(Policy.__default, "Can")
      .mockImplementation((level, action, ctx) =>
        action.$tag === shareTag ? false : origCan(level, action, ctx),
      );
    const deniedQuery = withDafnyPolicy(true, () =>
      dialect.sqlToQuery(readsSharesSql(member)),
    );
    expect(denyShareSpy).toHaveBeenCalled();
    expect(deniedQuery.params).not.toContain("owner");
    expect(deniedQuery.params).not.toContain("manager");
    expect(deniedQuery.sql).toBe("1 = 0");
    // Confirm the fail-closed SQL executes validly in D1 and matches zero rows.
    const row = await env.DB.prepare(`SELECT 1 AS hit WHERE ${deniedQuery.sql}`)
      .bind(...deniedQuery.params)
      .first();
    expect(row).toBeNull();
    expect(
      logged.some(
        (l) =>
          l.includes('"evt":"auth_dafny_policy_mismatch"') &&
          l.includes('"action":"share"'),
      ),
    ).toBe(true);
    expect(logged.join("\n")).not.toContain("secret-corp");
    expect(logged.join("\n")).not.toContain("u-shares-1");

    // Flag OFF with the same spy: Dafny is not invoked and TS returns owner + manager.
    denyShareSpy.mockClear();
    logged.length = 0;
    const offQuery = withDafnyPolicy(false, () =>
      dialect.sqlToQuery(readsSharesSql(member)),
    );
    expect(denyShareSpy).not.toHaveBeenCalled();
    expect(offQuery.params).toContain("owner");
    expect(offQuery.params).toContain("manager");
    expect(logged).toEqual([]);
    denyShareSpy.mockRestore();
  });
});

describe("auth.dafny_policy end-to-end route parity (self-hosted and hosted)", () => {
  it.each([
    { mode: "self-hosted", envOver: {} },
    {
      mode: "hosted",
      envOver: {
        HOSTED: "1",
        FEATURES: "spaces,guests_read_only",
        PLAN: "paid",
      },
    },
  ])(
    "produces identical allow/deny decisions for flag-off vs flag-on in $mode mode",
    async ({ envOver }) => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const tag = newId().slice(0, 8);
      const owner = await login(`dafny-owner-${tag}@x.test`, "owner");
      const viewer = await login(`dafny-viewer-${tag}@x.test`, "member");
      const commenter = await login(`dafny-commenter-${tag}@x.test`, "member");
      const outsider = await login(`dafny-outsider-${tag}@x.test`, "member");

      const envOff = makeEnv({
        ...envOver,
        FLAG_OVERRIDES: `${AUTH_DAFNY_POLICY_FLAG}=false`,
      });
      const envOn = makeEnv({
        ...envOver,
        FLAG_OVERRIDES: `${AUTH_DAFNY_POLICY_FLAG}=true`,
      });

      // Publish a private page under flag-on.
      const pub = await fetchAndWait(
        app,
        new Request(`http://app.localhost${R.artifacts}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-oa-request": "1",
            cookie: owner.cookie,
          },
          body: JSON.stringify({
            title: `Dafny Policy ${tag}`,
            format: "html",
            content: "<p>hello</p>",
          }),
        }),
        envOn,
      );
      expect(pub.status).toBe(201);
      const { id } = (await pub.json()) as { id: string };

      // Share with viewer (viewer) and commenter (commenter).
      for (const [email, role] of [
        [`dafny-viewer-${tag}@x.test`, "viewer"],
        [`dafny-commenter-${tag}@x.test`, "commenter"],
      ] as const) {
        const shareRes = await fetchAndWait(
          app,
          new Request(`http://app.localhost${R.shares(id)}`, {
            method: "PUT",
            headers: {
              "content-type": "application/json",
              "x-oa-request": "1",
              cookie: owner.cookie,
            },
            body: JSON.stringify({ email, role }),
          }),
          envOn,
        );
        expect(shareRes.status).toBe(200);
      }

      const probe = async (targetEnv: Env) => {
        const req = (
          method: string,
          path: string,
          cookie: string | null,
          body?: unknown,
        ) =>
          fetchAndWait(
            app,
            new Request(`http://app.localhost${path}`, {
              method,
              headers: {
                ...(cookie ? { cookie } : {}),
                "x-oa-request": "1",
                ...(body !== undefined
                  ? { "content-type": "application/json" }
                  : {}),
              },
              ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            }),
            targetEnv,
          );

        return {
          ownerRead: (await req("GET", R.artifact(id), owner.cookie)).status,
          ownerPatch: (
            await req("PATCH", R.artifact(id), owner.cookie, {
              title: `Updated ${tag}`,
            })
          ).status,
          viewerRead: (await req("GET", R.artifact(id), viewer.cookie)).status,
          viewerPatch: (
            await req("PATCH", R.artifact(id), viewer.cookie, { title: "Nope" })
          ).status,
          viewerComments: (await req("GET", R.comments(id), viewer.cookie))
            .status,
          commenterRead: (await req("GET", R.artifact(id), commenter.cookie))
            .status,
          commenterComments: (
            await req("GET", R.comments(id), commenter.cookie)
          ).status,
          commenterPatch: (
            await req("PATCH", R.artifact(id), commenter.cookie, {
              title: "Nope",
            })
          ).status,
          outsiderRead: (await req("GET", R.artifact(id), outsider.cookie))
            .status,
          anonRead: (await req("GET", R.artifact(id), null)).status,
        };
      };

      const offResults = await probe(envOff);
      const onResults = await probe(envOn);

      expect(offResults).toEqual({
        ownerRead: 200,
        ownerPatch: 200,
        viewerRead: 200,
        viewerPatch: 404,
        viewerComments: 404,
        commenterRead: 200,
        commenterComments: 200,
        commenterPatch: 404,
        outsiderRead: 404,
        anonRead: 404,
      });
      expect(onResults).toEqual(offResults);

      const mismatchCalls = errSpy.mock.calls.filter((call) =>
        String(call[0]).includes("auth_dafny_policy_mismatch"),
      );
      expect(mismatchCalls).toEqual([]);
    },
  );

  it("enforces fail-closed forced disagreement across live REST and MCP paths", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg: unknown) => {
      logged.push(String(msg));
    });

    const tag = newId().slice(0, 8);
    const owner = await login(`dafny-e2e-owner-${tag}@x.test`, "owner");
    const viewer = await login(`dafny-e2e-viewer-${tag}@x.test`, "member");
    const envOff = makeEnv({
      FLAG_OVERRIDES: `${AUTH_DAFNY_POLICY_FLAG}=false`,
    });
    const envOn = makeEnv({
      FLAG_OVERRIDES: `${AUTH_DAFNY_POLICY_FLAG}=true`,
    });

    // Publish an artifact without db capability (so artifact_data_set exercises data.seed in mcp/tools/data.ts).
    const pub = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.artifacts}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-oa-request": "1",
          cookie: owner.cookie,
        },
        body: JSON.stringify({
          title: `Forced Disagreement ${tag}`,
          format: "html",
          content: "<p>hello</p>",
        }),
      }),
      envOn,
    );
    expect(pub.status).toBe(201);
    const { id } = (await pub.json()) as { id: string };

    // Share with viewer (viewer role).
    const shareRes = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.shares(id)}`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-oa-request": "1",
          cookie: owner.cookie,
        },
        body: JSON.stringify({
          email: `dafny-e2e-viewer-${tag}@x.test`,
          role: "viewer",
        }),
      }),
      envOn,
    );
    expect(shareRes.status).toBe(200);

    // 1. Live REST forced disagreement (Dafny says false while TS says true): fails closed 404.
    const denySpy = vi.spyOn(Policy.__default, "Can").mockReturnValue(false);
    const restDenied = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.artifact(id)}`, {
        headers: { "x-oa-request": "1", cookie: owner.cookie },
      }),
      envOn,
    );
    expect(restDenied.status).toBe(404);
    expect(
      logged.some((line) =>
        line.includes('"evt":"auth_dafny_policy_mismatch"'),
      ),
    ).toBe(true);
    expect(logged.join("\n")).not.toContain(`dafny-e2e-owner-${tag}`);
    expect(logged.join("\n")).not.toContain(id);

    // Flag OFF with the same spy: Dafny is never invoked and REST succeeds.
    denySpy.mockClear();
    logged.length = 0;
    const restOffOk = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.artifact(id)}`, {
        headers: { "x-oa-request": "1", cookie: owner.cookie },
      }),
      envOff,
    );
    expect(restOffOk.status).toBe(200);
    expect(denySpy).not.toHaveBeenCalled();
    expect(logged).toEqual([]);
    denySpy.mockRestore();

    // 2. Live REST forced disagreement (Dafny wrongly says true while TS says false): still fails closed 404.
    const allowSpy = vi.spyOn(Policy.__default, "Can").mockReturnValue(true);
    const restViewerPatch = await fetchAndWait(
      app,
      new Request(`http://app.localhost${R.artifact(id)}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-oa-request": "1",
          cookie: viewer.cookie,
        },
        body: JSON.stringify({ title: "Escalated" }),
      }),
      envOn,
    );
    expect(restViewerPatch.status).toBe(404);
    expect(
      logged.some((line) =>
        line.includes('"evt":"auth_dafny_policy_mismatch"'),
      ),
    ).toBe(true);
    allowSpy.mockRestore();

    // 3. Live MCP forced disagreement (PAT /mcp -> withDafnyPolicy -> enforceMcpTool & mcp/tools/data.ts evalCan).
    const pat = await createPat(envOn, owner.userId, `dafny-mcp-${tag}`);
    const clientOn = await connect(pat.token, { env: envOn });
    try {
      // Baseline ON without spy: get_artifact and artifact_data_set (data.seed path) succeed.
      logged.length = 0;
      const getOk = await tool(clientOn, "get_artifact", { id });
      expect(getOk.isError).not.toBe(true);
      const seedOk = await tool(clientOn, "artifact_data_set", {
        id,
        collection: "items",
        docId: "k1",
        data: { ok: true },
      });
      expect(seedOk.isError).not.toBe(true);
      expect(
        logged.filter((l) => l.includes("auth_dafny_policy_mismatch")),
      ).toEqual([]);

      // Forced disagreement on MCP: fails closed (isError: true) + privacy-safe mismatch log.
      const mcpDenySpy = vi
        .spyOn(Policy.__default, "Can")
        .mockReturnValue(false);
      logged.length = 0;
      const getDenied = await tool(clientOn, "get_artifact", { id });
      expect(getDenied.isError).toBe(true);
      const seedDenied = await tool(clientOn, "artifact_data_set", {
        id,
        collection: "items",
        docId: "k2",
        data: { ok: false },
      });
      expect(seedDenied.isError).toBe(true);
      expect(
        logged.some((l) => l.includes('"evt":"auth_dafny_policy_mismatch"')),
      ).toBe(true);
      expect(logged.join("\n")).not.toContain(`dafny-e2e-owner-${tag}`);
      expect(logged.join("\n")).not.toContain(id);
      mcpDenySpy.mockRestore();

      // Targeted disagreement specifically on ActDataSeed (mcp/tools/data.ts evalCan path).
      const origCan = Policy.__default.Can.bind(Policy.__default);
      const seedTag = Policy.PolicyAction.create_ActDataSeed().$tag;
      const seedOnlySpy = vi
        .spyOn(Policy.__default, "Can")
        .mockImplementation((level, action, ctx) =>
          action.$tag === seedTag ? false : origCan(level, action, ctx),
        );
      logged.length = 0;
      const seedTargetedDenied = await tool(clientOn, "artifact_data_set", {
        id,
        collection: "items",
        docId: "k3",
        data: { ok: false },
      });
      expect(seedTargetedDenied.isError).toBe(true);
      expect(
        logged.some(
          (l) =>
            l.includes('"evt":"auth_dafny_policy_mismatch"') &&
            l.includes('"action":"data.seed"'),
        ),
      ).toBe(true);
      seedOnlySpy.mockRestore();
    } finally {
      await close(clientOn);
    }

    // MCP with flag OFF and deny spy: Dafny is never invoked and get_artifact succeeds.
    const clientOff = await connect(pat.token, { env: envOff });
    const mcpOffSpy = vi.spyOn(Policy.__default, "Can").mockReturnValue(false);
    try {
      logged.length = 0;
      const getOffOk = await tool(clientOff, "get_artifact", { id });
      expect(getOffOk.isError).not.toBe(true);
      expect(mcpOffSpy).not.toHaveBeenCalled();
      expect(logged).toEqual([]);
    } finally {
      mcpOffSpy.mockRestore();
      await close(clientOff);
    }
  });

  it("does not trigger a cold Quonfig fetch on ordinary API traffic and activates Dafny once cache is warm", async () => {
    const tag = newId().slice(0, 8);
    const owner = await login(`dafny-cold-${tag}@x.test`, "owner");
    const quonfigEnv = makeEnv({
      QUONFIG_SDK_KEY: `test-6209-cold-${tag}`,
      FLAG_OVERRIDES: undefined,
    });
    const fetchFlags = vi.fn(async () =>
      Response.json({
        configs: [
          {
            key: AUTH_DAFNY_POLICY_FLAG,
            type: "feature_flag",
            valueType: "bool",
            default: {
              rules: [{ criteria: [], value: { type: "bool", value: true } }],
            },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchFlags);
    try {
      const canSpy = vi.spyOn(Policy.__default, "Can");
      // 1. Cold cache: ordinary API traffic must NOT probe Quonfig or invoke Dafny.
      const cold = await fetchAndWait(
        app,
        new Request(`http://app.localhost${R.tokens}`, {
          headers: { cookie: owner.cookie },
        }),
        quonfigEnv,
      );
      expect(cold.status).toBe(200);
      expect(fetchFlags).not.toHaveBeenCalled();
      expect(canSpy).not.toHaveBeenCalled();

      // 2. /me warms the Quonfig cache once.
      const me = await fetchAndWait(
        app,
        new Request(`http://app.localhost${R.me}`, {
          headers: { cookie: owner.cookie },
        }),
        quonfigEnv,
      );
      expect(me.status).toBe(200);
      expect(fetchFlags).toHaveBeenCalledTimes(1);

      // 3. Subsequent API traffic uses the warm snapshot (activates Dafny) with zero extra Quonfig fetches.
      const pub = await fetchAndWait(
        app,
        new Request(`http://app.localhost${R.artifacts}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-oa-request": "1",
            cookie: owner.cookie,
          },
          body: JSON.stringify({
            title: `Warm Cache ${tag}`,
            format: "html",
            content: "<p>warm</p>",
          }),
        }),
        quonfigEnv,
      );
      expect(pub.status).toBe(201);
      const { id } = (await pub.json()) as { id: string };
      canSpy.mockClear();
      const warm = await fetchAndWait(
        app,
        new Request(`http://app.localhost${R.artifact(id)}`, {
          headers: { cookie: owner.cookie },
        }),
        quonfigEnv,
      );
      expect(warm.status).toBe(200);
      expect(canSpy).toHaveBeenCalled();
      expect(fetchFlags).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
