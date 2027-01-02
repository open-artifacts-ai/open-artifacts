import { env } from "cloudflare:workers";
import { AUTH_DAFNY_POLICY_FLAG, newId, R } from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import {
  dafnyCan,
  dafnyCanSuggestAsCommenter,
  dafnyDecide,
  dafnyLiftsPlanCap,
  dafnyPlanRefuses,
} from "../../src/auth/dafny-policy/adapter.js";
import {
  createPolicyEvaluator,
  type DafnyPolicyEngine,
  evalCan,
  evalDecide,
  isDafnyPolicyEnabled,
  withDafnyPolicy,
} from "../../src/auth/dafny-policy/runtime.js";
import type { CanCtx, DecisionInput } from "../../src/auth/policy.js";
import type { Env } from "../../src/env.js";
import { resetFlagsMemoryCache } from "../../src/flags/index.js";
import { fetchAndWait, login } from "../helpers.js";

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

  it("default exported evalDecide/evalCan agree with TS under both flag states", () => {
    expect(evalDecide(sampleOwnerInput, false)).toBe("owner");
    expect(evalDecide(sampleOwnerInput, true)).toBe("owner");
    expect(evalCan("viewer", "view", sampleCanCtx, false)).toBe(true);
    expect(evalCan("viewer", "view", sampleCanCtx, true)).toBe(true);
    expect(evalCan("viewer", "delete", sampleCanCtx, false)).toBe(false);
    expect(evalCan("viewer", "delete", sampleCanCtx, true)).toBe(false);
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
});
