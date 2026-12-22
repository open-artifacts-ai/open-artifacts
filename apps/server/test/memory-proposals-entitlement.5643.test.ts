// #5643: staging needs the same right to create as save_memory: the plan, the
// membership and the credential, at entry and again in the batch that writes.
import { env } from "cloudflare:workers";
import { MEMORY_LIMITS, type Member, newId, R } from "@oa/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  type HostedAiMeter,
  registerHostedAiMeter,
} from "../src/ai/meter-types.js";
import { createApp } from "../src/app.js";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import { createPat } from "../src/auth/pat.js";
import { PLAN_KEY } from "../src/billing/plan.js";
import type { Env } from "../src/env.js";
import { stageMemoryProposals } from "../src/services/memory-proposals.js";
import { getUser } from "../src/services/users.js";
import { errOf, fetchAndWait, login, NO_CHARGE } from "./helpers.js";
import { close, connect, MEMORY_ENV, MEMORY_URL } from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const OWNER = `ent-owner-${tag}@x.com`;
const base = MEMORY_ENV({ PLAN: "paid", FEATURES: "spaces" }) as Env;
let calls = 0;
let onCall = async () => {};
const SELF = {
  ...base,
  FLAG_OVERRIDES: `${base.FLAG_OVERRIDES},folders.enabled=true,onboarding.context_bootstrap=true,agents.hosted_ai=true`,
  AI: {
    async run() {
      calls++;
      await onCall();
      const memory = { ...draft("Distilled"), signals: [1] };
      return {
        choices: [
          { message: { content: JSON.stringify({ memories: [memory] }) } },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      };
    },
  },
} as unknown as Env;
const HOSTED = {
  ...SELF,
  HOSTED: "1",
  TIER: "team",
  OWNER_EMAIL: OWNER,
} as Env;

const draft = (title: string) => ({
  title,
  summary: `About ${title}`,
  body: `Rule: ${title}`,
  scope: "global" as const,
  cadence: "onDemand" as const,
});
const packet = {
  version: 1,
  generatedAt: "2026-12-22T00:00:00Z",
  since: "2026-09-22T00:00:00Z",
  until: "2026-12-22T00:00:00Z",
  redaction: { applied: true, count: 0 },
  provenance: { sessions: 1, files: 1, harnesses: [] },
  signals: [{ kind: "rule", text: "Use pnpm" }],
};

let version = 1;
const setPlan = (tier: string, status: string) =>
  env.DB.prepare(
    `insert into settings (key, value) values (?1, ?2)
     on conflict(key) do update set value = excluded.value`,
  )
    .bind(
      PLAN_KEY,
      JSON.stringify({
        tier,
        status,
        trialEndsAt: null,
        graceUntil: null,
        version: ++version,
        asOf: Date.now(),
      }),
    )
    .run();
const BILLING = {
  fetch: async () => new Response("{}", { status: 200 }),
} as unknown as Fetcher;
const billed = <T>(fn: () => Promise<T>) =>
  withBrokerProps({ props: { BILLING } }, fn);

/** A signed-in write on the hosted install, with the billing gate bound. */
const post = (path: string, cookie: string, body: object) =>
  fetchAndWait(
    app,
    new Request(`http://app.localhost${path}`, {
      method: "POST",
      headers: {
        "x-oa-request": "1",
        "content-type": "application/json",
        cookie,
      },
      body: JSON.stringify(body),
    }),
    HOSTED,
    { BILLING },
  );

/** Everything staged for a member, and when their batch last moved. */
const stored = async (id: string) => ({
  proposals: (
    await env.DB.prepare(
      "select title from memory_proposals where owner_id = ?",
    )
      .bind(id)
      .all<{ title: string }>()
  ).results.map((r) => r.title),
  batches: (
    await env.DB.prepare(
      "select updated_at as at from memory_proposal_batches where owner_id = ?",
    )
      .bind(id)
      .all<{ at: number }>()
  ).results.map((r) => r.at),
});
const NOTHING = { proposals: [], batches: [] };
const member = async (e: Env, id: string) => (await getUser(e, id)) as Member;

let n = 0;
const person = () => login(`ent${n++}-${tag}@x.com`, "member");
const log: string[] = [];
const meter: HostedAiMeter = {
  async reserveTurn() {
    log.push("reserve");
    return { allowed: true, reservationId: "r" };
  },
  async settleTurn() {
    log.push("settle");
    return NO_CHARGE;
  },
  async releaseTurn() {
    log.push("release");
  },
};

afterEach(async () => {
  registerHostedAiMeter(null);
  log.length = 0;
  calls = 0;
  onCall = async () => {};
  await env.DB.prepare("delete from settings where key = ?")
    .bind(PLAN_KEY)
    .run();
});

describe("plan (hosted)", () => {
  it("refuses a plan-capped member on the MCP tool, as save_memory does", async () => {
    const u = await person();
    const { token } = await createPat(env, u.userId, "full");
    await billed(async () => {
      const call = async (name: string, args: object) => {
        const c = await connect(token, {
          url: MEMORY_URL,
          env: HOSTED,
          props: { BILLING },
        });
        const r = (await c.callTool({
          name,
          arguments: args as Record<string, unknown>,
        })) as { isError?: boolean; content: unknown };
        await close(c);
        return { isError: r.isError === true, text: JSON.stringify(r.content) };
      };
      const stage = { proposals: [draft("Capped")] };
      await setPlan("solo", "active");
      for (const r of [
        await call("stage_memory_proposals", stage),
        await call("save_memory", {
          title: "Capped",
          summary: "s",
          body: "b",
        }),
      ]) {
        expect(r.isError).toBe(true);
        expect(r.text).toContain("plan_required");
      }
      expect(await stored(u.userId)).toEqual(NOTHING);
      // The same member on a paid plan may.
      await setPlan("team", "active");
      expect((await call("stage_memory_proposals", stage)).isError).toBe(false);
      expect((await stored(u.userId)).proposals).toEqual(["Capped"]);
      // Refused at entry, even when every item would be skipped as a duplicate.
      await setPlan("solo", "active");
      const dup = await call("stage_memory_proposals", stage);
      expect(dup.isError).toBe(true);
      expect(dup.text).toContain("plan_required");
    });
  });

  it("refuses an unpaid Solo owner on stage and distill, spending nothing", async () => {
    const u = await login(OWNER, "owner");
    registerHostedAiMeter(meter);
    await billed(async () => {
      await setPlan("solo", "lapsed");
      for (const [path, body] of [
        [R.memoryProposals, { proposals: [draft("Lapsed")] }],
        [R.memoryProposalsDistill, packet],
      ] as const) {
        const r = await post(path, u.cookie, body);
        expect(r.status, path).toBe(403);
        expect((await errOf(r)).code, path).toBe("plan_read_only");
      }
      expect(calls).toBe(0);
      expect(log).toEqual([]);
      expect(await stored(u.userId)).toEqual(NOTHING);
      await setPlan("solo", "active");
      const ok = await post(R.memoryProposalsDistill, u.cookie, packet);
      expect(ok.status).toBe(201);
      expect(log).toEqual(["reserve", "settle"]);
    });
  });

  it("stages nothing when the plan ends during the model call", async () => {
    const u = await person();
    registerHostedAiMeter(meter);
    onCall = async () => {
      await setPlan("solo", "active");
    };
    await billed(async () => {
      await setPlan("team", "active");
      const r = await post(R.memoryProposalsDistill, u.cookie, packet);
      expect(calls).toBe(1);
      expect(r.status).toBe(403);
      expect((await errOf(r)).code).toBe("plan_required");
    });
    expect(await stored(u.userId)).toEqual(NOTHING);
  });
});

describe("changes between the check and the write", () => {
  /** Runs `change` after every check, just before the batch commits. */
  const race = async (e: Env, id: string, change: () => Promise<unknown>) =>
    stageMemoryProposals(e, await member(e, id), [draft("Racing")], {
      source: "agent",
      writeGuard: {
        sql: "1 = 1",
        params: [],
        beforeCommit: async () => {
          await change();
        },
      },
    });

  it.each([
    ["restricted", "restricted_manual = 1"],
    ["restricted by sync", "restricted_sync = 1"],
    ["made a guest", "role = 'guest'"],
    ["suspended", "status = 'suspended'"],
  ])("a member %s mid-request writes nothing", async (_, set) => {
    const u = await person();
    await stageMemoryProposals(
      SELF,
      await member(SELF, u.userId),
      [draft("Earlier")],
      { source: "distill" },
    );
    await env.DB.prepare(
      "update memory_proposal_batches set updated_at = 7 where owner_id = ?",
    )
      .bind(u.userId)
      .run();
    await expect(
      race(SELF, u.userId, () =>
        env.DB.prepare(`update users set ${set} where id = ?`)
          .bind(u.userId)
          .run(),
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    // The waiting batch is not touched either.
    expect(await stored(u.userId)).toEqual({
      proposals: ["Earlier"],
      batches: [7],
    });
  });

  it("a plan that ends mid-request writes nothing, and says it is the plan", async () => {
    const u = await person();
    await billed(async () => {
      await setPlan("team", "active");
      await expect(
        race(HOSTED, u.userId, () => setPlan("solo", "active")),
      ).rejects.toMatchObject({ code: "plan_required" });
    });
    expect(await stored(u.userId)).toEqual(NOTHING);
  });

  it("holds without a credential guard too, as on REST and distill", async () => {
    const u = await person();
    const user = await member(SELF, u.userId);
    let raced = false;
    const DB = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch")
          return async (stmts: D1PreparedStatement[]) => {
            // The write is the only batch of three here; listing sends two.
            if (stmts.length === 3 && !raced) {
              raced = true;
              await target
                .prepare("update users set restricted_manual = 1 where id = ?")
                .bind(u.userId)
                .run();
            }
            return target.batch(stmts);
          };
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await expect(
      stageMemoryProposals({ ...SELF, DB } as Env, user, [draft("Rest")], {
        source: "distill",
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    expect(raced).toBe(true);
    expect(await stored(u.userId)).toEqual(NOTHING);
  });
});

it("stores no trailing space when masking makes a title too long", async () => {
  const u = await person();
  const key = ["AK", "IAABCDEFGHIJKLMNOP"].join("");
  const marker = "[REDACTED:aws_key]";
  // The cut lands just after a space.
  const pad = "x".repeat(MEMORY_LIMITS.titleMax - marker.length - 2);
  const r = await stageMemoryProposals(
    SELF,
    await member(SELF, u.userId),
    [draft(`${key} ${pad} y`)],
    { source: "distill" },
  );
  expect(r.staged[0]?.title).toBe(`${marker} ${pad}`);
});
