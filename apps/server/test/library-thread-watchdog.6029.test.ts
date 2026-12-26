// #6029: server-side turn timeout, DO watchdog alarm, crash/eviction recovery,
// idempotent settlement against late replies, and active Stop cancellation for
// ai.library_thread turns (both self-hosted and HOSTED=1, zero sleeps).
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  newId,
  R,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assistant } from "../src/ai/assistant-stub.js";
import { setHostedAiTaskObserver } from "../src/ai/dispatch.js";
import {
  runLibraryTurn,
  setLibraryThreadTimeouts,
} from "../src/ai/library-thread.js";
import {
  type HostedAiMeter,
  registerHostedAiMeter,
} from "../src/ai/meter-types.js";
import { app } from "../src/app.js";
import type { Env } from "../src/env.js";
import * as db from "../src/services/library-thread.js";
import { api, deferred, login, NO_CHARGE } from "./helpers.js";

type Who = { cookie: string; userId: string };
type Step = string | { name: string; args: Record<string, unknown> }[];

const tasks: Promise<unknown>[] = [];
const settle = async () => {
  for (let i = 0; i < tasks.length; i++) await tasks[i];
};

const releasedTurns: Array<{ reservationId: string; reason: string }> = [];
const settledTurns: Array<{ reservationId: string; stoppedReason: string }> =
  [];

const trackingMeter: HostedAiMeter = {
  reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
  settleTurn: async (input) => {
    settledTurns.push({
      reservationId: input.reservationId,
      stoppedReason: input.stoppedReason,
    });
    return NO_CHARGE;
  },
  releaseTurn: async (input) => {
    releasedTurns.push({
      reservationId: input.reservationId,
      reason: input.reason,
    });
  },
};

beforeEach(() => {
  tasks.length = 0;
  releasedTurns.length = 0;
  settledTurns.length = 0;
  setHostedAiTaskObserver((task) => tasks.push(task));
  registerHostedAiMeter(trackingMeter);
  setLibraryThreadTimeouts();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await settle();
  tasks.length = 0;
  setHostedAiTaskObserver(null);
  registerHostedAiMeter(null);
  setLibraryThreadTimeouts();
});

function scriptedModel(
  steps: Step[],
  gate?: (call: number) => Promise<unknown>,
) {
  const inputs: string[] = [];
  let n = 0;
  const AI = {
    async run(_name: string, input: Record<string, unknown>) {
      inputs.push(JSON.stringify(input));
      const callIdx = n++;
      const step = steps[Math.min(callIdx, steps.length - 1)];
      await gate?.(callIdx);
      return {
        choices: [
          {
            message:
              typeof step === "string"
                ? { content: step }
                : {
                    content: null,
                    tool_calls: step.map((c, i) => ({
                      id: `t${n}_${i}`,
                      type: "function",
                      function: {
                        name: c.name,
                        arguments: JSON.stringify(c.args),
                      },
                    })),
                  },
            finish_reason: typeof step === "string" ? "stop" : "tool_calls",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      };
    },
  } as unknown as Ai;
  return { AI, inputs };
}

const ON = `${HOSTED_AI_FLAG}=true,${LIBRARY_THREAD_FLAG}=true,folders.enabled=true`;
const OFF = `${HOSTED_AI_FLAG}=true,folders.enabled=true`;

function configureDo(instance: object, overrides: Partial<Env>) {
  const obj = instance as { env: Env };
  obj.env = { ...obj.env, ...overrides };
}

describe.each([
  ["self-hosted", undefined],
  ["hosted", "1"],
])(
  "Library thread watchdog & guaranteed settlement (#6029), %s",
  (_mode, HOSTED) => {
    const envWith = (AI: Ai, extra: Partial<Env> = {}): Env =>
      ({
        ...(env as Env),
        FLAG_OVERRIDES: ON,
        PLAN: "paid",
        FEATURES: "spaces",
        HOSTED,
        TIER: "team",
        ASSISTANT_AGENT: undefined,
        AI,
        ...extra,
      }) as Env;

    const call = (
      e: Env,
      who: Who,
      path: string,
      method = "GET",
      body?: unknown,
    ) => api(app as never, path, who.cookie, { method, body }, e);

    const json = async <T>(r: Response, status = 200) => {
      expect(r.status, await r.clone().text()).toBe(status);
      return (await r.json()) as T;
    };

    const person = (role: "member" | "owner" = "member") =>
      login(`watchdog-${newId().toLowerCase()}@x.com`, role);

    const start = async (e: Env, who: Who, prompt: string) => {
      const r = await app.fetch(
        new Request(`http://app.localhost${R.assistantThreadMessages}`, {
          method: "POST",
          headers: {
            cookie: who.cookie,
            "content-type": "application/json",
            "x-oa-request": "1",
          },
          body: JSON.stringify({ prompt }),
        }),
        e,
        createExecutionContext(),
      );
      return json<{ id: string; status: string }>(r, 202);
    };

    const thread = async (e: Env, who: Who) =>
      json<LibraryThread>(await call(e, who, R.assistantThread));

    it("aborts a stalled model call at server timeout, settles cleanly to failed, and recovers on retry", async () => {
      vi.useFakeTimers();
      const who = await person();
      const asked = deferred<void>();
      const hungModel = deferred<void>();
      setLibraryThreadTimeouts({
        turnTimeoutMs: 5_000,
        callTimeoutMs: 2_000,
      });
      const m = scriptedModel(["Never arrives in time"], async () => {
        asked.resolve();
        await hungModel.promise;
      });
      const e = envWith(m.AI);

      expect((await start(e, who, "Summarize Q4 plan")).status).toBe(
        "delivered",
      );
      await asked.promise;
      expect((await thread(e, who)).status).toBe("working");

      // Advance fake clock past per-call timeout while model promise stays hung.
      await vi.advanceTimersByTimeAsync(2_100);
      await settle();

      const after = await thread(e, who);
      expect(after.status).toBe("failed");
      expect(after.entries).toHaveLength(1);
      expect(after.entries[0]).toMatchObject({
        role: "user",
        status: "failed",
        error: db.TURN_TIMEOUT_ERROR,
      });
      // Error copy must be plain language (zero em dashes, zero vendor names).
      expect(after.entries[0].error).not.toContain("—");
      expect(after.entries[0].error).not.toMatch(
        /cloudflare|openai|anthropic|workers/i,
      );
      if (HOSTED === "1") {
        expect(releasedTurns.length).toBeGreaterThanOrEqual(1);
        expect(settledTurns).toHaveLength(0);
      }

      // Late resolution from the hung model MUST be an idempotent no-op.
      hungModel.resolve();
      await Promise.resolve();
      await Promise.resolve();

      const reloaded = await thread(e, who);
      expect(reloaded.status).toBe("failed");
      expect(reloaded.entries).toHaveLength(1);
      expect((await db.threadRow(e, who.userId))?.run_id).toBeNull();

      // Retry with a healthy model succeeds cleanly.
      vi.useRealTimers();
      const healthy = envWith(scriptedModel(["Q4 summary ready."]).AI);
      expect((await start(healthy, who, "Summarize Q4 plan")).status).toBe(
        "delivered",
      );
      await settle();
      const retried = await thread(healthy, who);
      expect(retried.status).toBe("answered");
      expect(retried.entries.at(-1)).toMatchObject({
        role: "assistant",
        body: "Q4 summary ready.",
      });
    });

    it("aborts a stalled tool call at server timeout and settles cleanly to failed", async () => {
      vi.useFakeTimers();
      const who = await person();
      const baseEnv = envWith(scriptedModel(["ok"]).AI);
      const page = await json<{ id: string }>(
        await call(baseEnv, who, R.artifacts, "POST", {
          title: "Stalled Read Target",
          format: "markdown",
          content: "# Content",
          visibility: "private",
        }),
        201,
      );

      const toolStarted = deferred<void>();
      const hungRead = deferred<R2ObjectBody | null>();
      const stallingFiles = new Proxy(env.FILES, {
        get(target, prop, receiver) {
          if (prop === "get") {
            return (key: string, ...rest: unknown[]) => {
              if (key.includes(page.id)) {
                toolStarted.resolve();
                return hungRead.promise;
              }
              return (target.get as (...a: unknown[]) => unknown)(key, ...rest);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as R2Bucket;

      setLibraryThreadTimeouts({
        turnTimeoutMs: 5_000,
        callTimeoutMs: 2_000,
      });
      const m = scriptedModel([
        [{ name: "get_artifact", args: { id: page.id } }],
        "This reply should never run.",
      ]);
      const e = envWith(m.AI, { FILES: stallingFiles });

      expect((await start(e, who, "Read the stalled page")).status).toBe(
        "delivered",
      );
      await toolStarted.promise;

      // Advance past per-call timeout while get_artifact's R2 read is hung.
      await vi.advanceTimersByTimeAsync(2_100);
      await settle();

      const after = await thread(e, who);
      expect(after.status).toBe("failed");
      expect(after.entries).toHaveLength(1);
      expect(after.entries[0]).toMatchObject({
        role: "user",
        status: "failed",
        error: db.TURN_TIMEOUT_ERROR,
      });
      expect(m.inputs).toHaveLength(1);
      expect((await db.threadRow(e, who.userId))?.run_id).toBeNull();

      // Late tool resolution leaves the settled failed state untouched.
      hungRead.resolve(null);
      await Promise.resolve();
      expect((await thread(e, who)).entries).toHaveLength(1);
    });

    it("recovers crashed/stale delivered and working turns on GET /thread and advances queued messages", async () => {
      const who = await person();
      let clock = 1_000_000;
      setLibraryThreadTimeouts({
        runStaleMs: 150_000,
        deliveredStaleMs: 30_000,
        now: () => clock,
      });
      const m = scriptedModel(["Second prompt answered."]);
      const e = envWith(m.AI);

      // 1. Stuck in `delivered` (alarm dropped) with a queued message behind it.
      await db.ensureThread(e, who.userId);
      await db.appendEntry(e, who.userId, {
        id: newId(),
        author: "user",
        body: "First dropped prompt",
        status: "queued",
      });
      await db.appendEntry(e, who.userId, {
        id: newId(),
        author: "user",
        body: "Second queued prompt",
        status: "queued",
      });
      const droppedRunId = newId();
      expect(await db.claimRun(e, who.userId, droppedRunId, clock)).toBe(true);

      // Before deliveredStaleMs, thread is legitimately `delivered`.
      clock += 10_000;
      expect((await thread(e, who)).status).toBe("delivered");

      // Past deliveredStaleMs, GET /thread settles #1 as failed and advances #2!
      clock += 25_000;
      await thread(e, who);
      await settle();

      const afterDelivered = await thread(e, who);
      expect(afterDelivered.status).toBe("answered");
      expect(
        afterDelivered.entries.map((x) => [x.role, x.body, x.status]),
      ).toEqual([
        ["user", "First dropped prompt", "failed"],
        ["user", "Second queued prompt", "answered"],
        ["assistant", "Second prompt answered.", undefined],
      ]);
      expect(afterDelivered.entries[0].error).toBe(db.TURN_TIMEOUT_ERROR);

      // Late finishRun from the dropped run is a strict no-op.
      expect(
        await db.finishRun(e, who.userId, droppedRunId, {
          status: "answered",
          reply: { id: newId(), body: "Zombie reply", meta: { replyTo: 1 } },
        }),
      ).toBe(false);
      expect((await thread(e, who)).entries).toHaveLength(3);

      // 2. Stuck in `working` past runStaleMs (crash with no active isolate task).
      await db.appendEntry(e, who.userId, {
        id: newId(),
        author: "user",
        body: "Crashed working prompt",
        status: "queued",
      });
      const crashedRunId = newId();
      expect(await db.claimRun(e, who.userId, crashedRunId, clock)).toBe(true);
      expect(await db.startRun(e, who.userId, crashedRunId)).not.toBeNull();

      // Still live before runStaleMs.
      clock += 60_000;
      expect((await thread(e, who)).status).toBe("working");

      // Past runStaleMs, GET /thread deterministically settles to failed.
      clock += 100_000;
      const afterWorking = await thread(e, who);
      expect(afterWorking.status).toBe("failed");
      expect(afterWorking.entries.at(-1)).toMatchObject({
        role: "user",
        body: "Crashed working prompt",
        status: "failed",
        error: db.TURN_TIMEOUT_ERROR,
      });
      expect((await db.threadRow(e, who.userId))?.run_id).toBeNull();
    });

    it("actively aborts in-flight execution on Stop without waiting for the hung model and blocks late replies", async () => {
      const who = await person();
      const asked = deferred<void>();
      const hungModel = deferred<void>();
      const m = scriptedModel(["Late reply after Stop"], async () => {
        asked.resolve();
        await hungModel.promise;
      });
      const e = envWith(m.AI);

      expect((await start(e, who, "First prompt")).status).toBe("delivered");
      await asked.promise;
      expect((await start(e, who, "Queued follow-up")).status).toBe("queued");
      expect((await thread(e, who)).status).toBe("working");

      // Stop MUST actively abort the in-flight turn so `settle()` resolves even
      // while `hungModel` is STILL unresolved!
      const stopped = await json<{ stopped: boolean }>(
        await call(e, who, R.assistantThreadStop, "POST", {}),
      );
      expect(stopped.stopped).toBe(true);
      await settle();

      const afterStop = await thread(e, who);
      expect(afterStop.status).toBe("stopped");
      expect(afterStop.entries.map((x) => [x.role, x.status])).toEqual([
        ["user", "stopped"],
        ["user", "stopped"],
      ]);
      expect((await db.threadRow(e, who.userId))?.run_id).toBeNull();

      // Resolving the abandoned model call late writes nothing and leaves stopped intact.
      hungModel.resolve();
      await Promise.resolve();
      await Promise.resolve();

      const reloaded = await thread(e, who);
      expect(reloaded.status).toBe("stopped");
      expect(reloaded.entries).toHaveLength(2);
      expect(m.inputs).toHaveLength(1);
    });

    it("never leaves a claimed run stuck when runLibraryTurn hits an early-return gate (flag disabled)", async () => {
      const who = await person();
      const e = envWith(scriptedModel(["ok"]).AI);
      await db.ensureThread(e, who.userId);
      await db.appendEntry(e, who.userId, {
        id: newId(),
        author: "user",
        body: "Flag flipped off mid-dispatch",
        status: "queued",
      });
      const runId = newId();
      expect(await db.claimRun(e, who.userId, runId)).toBe(true);

      // Run turn with library thread flag off: must settle run instead of leaving it delivered.
      await runLibraryTurn(
        envWith(scriptedModel(["ok"]).AI, { FLAG_OVERRIDES: OFF }),
        who.userId,
        runId,
      );

      const row = await db.threadRow(e, who.userId);
      expect(row?.run_id).toBeNull();
      const entry = await db.entryBySeq(e, who.userId, 1);
      expect(entry?.status).toBe("failed");
      expect(entry?.meta_json).toContain("Your message is kept");
    });

    it("recovers immediately when startLibraryTurn fails or refuses to schedule", async () => {
      const who = await person();
      const failingAgent = {
        idFromName: (name: string) => name,
        get: () => ({
          startLibraryTurn: async () => {
            throw new Error("do schedule unavailable");
          },
          checkLibraryTurn: async () => "not_started" as const,
          stopLibraryTurn: async () => false,
        }),
      } as unknown as Env["ASSISTANT_AGENT"];
      const e = envWith(scriptedModel(["ok"]).AI, {
        ASSISTANT_AGENT: failingAgent,
      });

      await start(e, who, "Prompt with broken DO");
      const t = await thread(e, who);
      expect(t.status).toBe("failed");
      expect(t.entries).toHaveLength(1);
      expect(t.entries[0]).toMatchObject({
        role: "user",
        status: "failed",
        error: db.TURN_FAILED_ERROR,
      });
      expect((await db.threadRow(e, who.userId))?.run_id).toBeNull();
    });

    it("recovers DO crash/eviction immediately on next GET /thread and advances queued turns", async () => {
      const who = await person();
      const stub = assistant(env as Env, who.userId);
      const baseOverrides: Partial<Env> = {
        FLAG_OVERRIDES: ON,
        PLAN: "paid",
        FEATURES: "spaces",
        HOSTED,
        TIER: "team",
      };

      // Post-eviction DO state: KV has `library:run:<runId>` marker but in-memory
      // `#libraryRuns` is empty (isolate restarted mid-turn). Next GET /thread
      // must recover IMMEDIATELY without waiting for RUN_STALE_MS, and advance queued #2.
      await db.ensureThread(env as Env, who.userId);
      await db.appendEntry(env as Env, who.userId, {
        id: newId(),
        author: "user",
        body: "Evicted DO turn",
        status: "queued",
      });
      await db.appendEntry(env as Env, who.userId, {
        id: newId(),
        author: "user",
        body: "Queued after eviction",
        status: "queued",
      });
      const evictedRunId = newId();
      expect(await db.claimRun(env as Env, who.userId, evictedRunId)).toBe(
        true,
      );
      expect(
        await db.startRun(env as Env, who.userId, evictedRunId),
      ).not.toBeNull();

      await runInDurableObject(stub, (instance, state) => {
        configureDo(instance, {
          ...baseOverrides,
          AI: scriptedModel(["Recovered next turn."]).AI,
        });
        state.storage.kv.put("assistant:name", `assistant:${who.userId}`);
        state.storage.kv.put(`library:run:${evictedRunId}`, {
          startedAt: Date.now(),
        });
      });

      const started: Array<{ userId: string; runId: string }> = [];
      const spyingAgent = {
        idFromName: (name: string) =>
          (
            env.ASSISTANT_AGENT as NonNullable<Env["ASSISTANT_AGENT"]>
          ).idFromName(name),
        get: (id: DurableObjectId) => {
          const real = (
            env.ASSISTANT_AGENT as NonNullable<Env["ASSISTANT_AGENT"]>
          ).get(id);
          return {
            checkLibraryTurn: (u: string, r: string) =>
              real.checkLibraryTurn(u, r),
            stopLibraryTurn: (u: string, r?: string) =>
              real.stopLibraryTurn(u, r),
            startLibraryTurn: async (u: string, r: string) => {
              started.push({ userId: u, runId: r });
              return true;
            },
          };
        },
      } as unknown as Env["ASSISTANT_AGENT"];
      const eWithDo = envWith(scriptedModel(["Recovered next turn."]).AI, {
        ASSISTANT_AGENT: spyingAgent,
      });

      const recovered = await thread(eWithDo, who);
      expect(recovered.entries[0]).toMatchObject({
        role: "user",
        body: "Evicted DO turn",
        status: "failed",
        error: db.TURN_INTERRUPTED_ERROR,
      });
      // Message #2 was automatically claimed & scheduled!
      expect(started).toHaveLength(1);
      expect(recovered.entries[1]).toMatchObject({
        role: "user",
        body: "Queued after eviction",
        status: "delivered",
      });
    });

    it("enforces DO watchdogLibraryTurn alarm to abort a hung DO turn and settle idempotently", async () => {
      const who = await person();
      const stub = assistant(env as Env, who.userId);
      const hungStarted = deferred<void>();
      const hungGate = deferred<void>();
      await runInDurableObject(stub, (instance, state) => {
        configureDo(instance, {
          FLAG_OVERRIDES: ON,
          PLAN: "paid",
          FEATURES: "spaces",
          HOSTED,
          TIER: "team",
          AI: scriptedModel(["Never returns"], async () => {
            hungStarted.resolve();
            await hungGate.promise;
          }).AI,
        });
        state.storage.kv.put("assistant:name", `assistant:${who.userId}`);
      });

      await db.ensureThread(env as Env, who.userId);
      await db.appendEntry(env as Env, who.userId, {
        id: newId(),
        author: "user",
        body: "Hung in DO",
        status: "queued",
      });
      const runId = newId();
      expect(await db.claimRun(env as Env, who.userId, runId)).toBe(true);

      // Start the turn via DO RPC (same isolate as the DO).
      const runningPromise = stub.runLibraryTurn({ userId: who.userId, runId });
      await hungStarted.promise;

      const eRead = envWith(scriptedModel(["ok"]).AI, {
        ASSISTANT_AGENT: env.ASSISTANT_AGENT,
      });
      expect((await thread(eRead, who)).status).toBe("working");

      // Fire the DO watchdog alarm via DO RPC while the turn is hung!
      await assistant(env as Env, who.userId).watchdogLibraryTurn({
        userId: who.userId,
        runId,
      });
      // The hung DO turn unwinds IMMEDIATELY without waiting for hungGate!
      await runningPromise;

      const afterWatchdog = await thread(eRead, who);
      expect(afterWatchdog.status).toBe("failed");
      expect(afterWatchdog.entries).toHaveLength(1);
      expect(afterWatchdog.entries[0]).toMatchObject({
        role: "user",
        body: "Hung in DO",
        status: "failed",
        error: db.TURN_TIMEOUT_ERROR,
      });
      expect((await db.threadRow(env as Env, who.userId))?.run_id).toBeNull();

      // Late resolution of the hung model inside the DO cannot write a duplicate reply.
      hungGate.resolve();
      await Promise.resolve();
      expect((await thread(eRead, who)).entries).toHaveLength(1);
    });

    it("actively aborts an in-flight DO turn via POST /stop without waiting for the hung model", async () => {
      const who = await person();
      const stub = assistant(env as Env, who.userId);
      const stopStarted = deferred<void>();
      const stopGate = deferred<void>();
      await runInDurableObject(stub, (instance, state) => {
        configureDo(instance, {
          FLAG_OVERRIDES: ON,
          PLAN: "paid",
          FEATURES: "spaces",
          HOSTED,
          TIER: "team",
          AI: scriptedModel(["Late after DO stop"], async () => {
            stopStarted.resolve();
            await stopGate.promise;
          }).AI,
        });
        state.storage.kv.put("assistant:name", `assistant:${who.userId}`);
      });

      await db.ensureThread(env as Env, who.userId);
      await db.appendEntry(env as Env, who.userId, {
        id: newId(),
        author: "user",
        body: "Cancel me in DO",
        status: "queued",
      });
      const runId = newId();
      expect(await db.claimRun(env as Env, who.userId, runId)).toBe(true);

      const stopRunningPromise = stub.runLibraryTurn({
        userId: who.userId,
        runId,
      });
      await stopStarted.promise;

      const eWithDo = envWith(scriptedModel(["ok"]).AI, {
        ASSISTANT_AGENT: env.ASSISTANT_AGENT,
      });
      // Issue POST /stop through the route -> aborts DO AbortController immediately!
      const stopRes = await json<{ stopped: boolean }>(
        await call(eWithDo, who, R.assistantThreadStop, "POST", {}),
      );
      expect(stopRes.stopped).toBe(true);
      await stopRunningPromise;

      const afterDoStop = await thread(eWithDo, who);
      expect(afterDoStop.status).toBe("stopped");
      expect(afterDoStop.entries).toHaveLength(1);
      expect(afterDoStop.entries[0]).toMatchObject({
        role: "user",
        body: "Cancel me in DO",
        status: "stopped",
      });
      stopGate.resolve();
      await Promise.resolve();
      expect((await thread(eWithDo, who)).entries).toHaveLength(1);
    });
  },
);
