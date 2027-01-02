// #6029: server-side turn timeout, DO watchdog alarm, crash/eviction recovery,
// idempotent settlement against late replies, and active Stop cancellation for
// ai.library_thread turns (both self-hosted and HOSTED=1, zero sleeps).
import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  AI_CONNECTORS_FLAG,
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  newId,
  R,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStepSignal, TurnTimeoutError } from "../src/ai/abort.js";
import * as admissionModule from "../src/ai/admission.js";
import { assistant } from "../src/ai/assistant-stub.js";
import * as byokModule from "../src/ai/byok.js";
import * as connectorBroker from "../src/ai/connector-broker.js";
import { CALL } from "../src/ai/connector-tools.js";
import { setHostedAiTaskObserver } from "../src/ai/dispatch.js";
import {
  compactLibraryThread,
  runLibraryTurn,
  setLibraryThreadBudget,
  setLibraryThreadTimeouts,
} from "../src/ai/library-thread.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import {
  type HostedAiMeter,
  registerHostedAiMeter,
} from "../src/ai/meter-types.js";
import { app } from "../src/app.js";
import type { Env } from "../src/env.js";
import * as flagsModule from "../src/flags/index.js";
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
  setLibraryThreadBudget();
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
      // P1 #3: mid-turn empty tool timeout (0 final text, 0 committed mutations)
      // must RELEASE the hosted credit reservation, never settle it!
      if (HOSTED === "1") {
        expect(releasedTurns).toHaveLength(1);
        expect(settledTurns).toHaveLength(0);
      }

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
      expect(
        await db.startRun(e, who.userId, crashedRunId, clock),
      ).not.toBeNull();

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
            clearLibraryTurnMarker: (u: string, r: string) =>
              real.clearLibraryTurnMarker(u, r),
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

    it("does not strand a queued second message when the first startLibraryTurn rejects or when an idle thread has queued work", async () => {
      const who = await person();
      let rejectFirst!: (err: Error) => void;
      const firstHold = new Promise<boolean>((_resolve, reject) => {
        rejectFirst = reject;
      });
      const firstReached = deferred<void>();
      const scheduledRuns: Array<{ userId: string; runId: string }> = [];
      let callCount = 0;
      const flakyAgent = {
        idFromName: (name: string) => name,
        get: () => ({
          startLibraryTurn: async (userId: string, runId: string) => {
            callCount += 1;
            if (callCount === 1) {
              firstReached.resolve();
              return firstHold;
            }
            scheduledRuns.push({ userId, runId });
            return true;
          },
          checkLibraryTurn: async () => "not_started" as const,
          clearLibraryTurnMarker: async () => {},
          stopLibraryTurn: async () => false,
        }),
      } as unknown as Env["ASSISTANT_AGENT"];
      const e = envWith(scriptedModel(["ok"]).AI, {
        ASSISTANT_AGENT: flakyAgent,
      });

      // Hold first schedule, enqueue second message while first is still pending.
      const firstSend = start(e, who, "First message");
      await firstReached.promise;

      const secondRes = await start(e, who, "Second queued message");
      expect(secondRes.status).toBe("queued");

      // Now reject first schedule: #1 must settle failed AND #2 must be claimed & scheduled!
      rejectFirst(new Error("transient schedule failure"));
      await firstSend;

      expect(scheduledRuns).toHaveLength(1);
      const t = await thread(e, who);
      expect(t.entries.map((x) => [x.body, x.status])).toEqual([
        ["First message", "failed"],
        ["Second queued message", "delivered"],
      ]);

      // Also verify GET /thread advances an idle thread with a stranded queued entry.
      await db.finishRun(e, who.userId, scheduledRuns[0].runId, {
        status: "failed",
        error: db.TURN_FAILED_ERROR,
      });
      await db.appendEntry(e, who.userId, {
        id: newId(),
        author: "user",
        body: "Stranded queued third",
        status: "queued",
      });
      const recovered = await thread(e, who);
      expect(scheduledRuns).toHaveLength(2);
      expect(recovered.entries.at(-1)).toMatchObject({
        body: "Stranded queued third",
        status: "delivered",
      });
    });

    it("does not abort a newer active DO run when Stop targets an older runId", async () => {
      const who = await person();
      const stub = assistant(env as Env, who.userId);
      const liveStarted = deferred<void>();
      const liveGate = deferred<void>();
      await runInDurableObject(stub, (instance, state) => {
        configureDo(instance, {
          FLAG_OVERRIDES: ON,
          PLAN: "paid",
          FEATURES: "spaces",
          HOSTED,
          TIER: "team",
          AI: scriptedModel(["Newer run completed cleanly."], async () => {
            liveStarted.resolve();
            await liveGate.promise;
          }).AI,
        });
        state.storage.kv.put("assistant:name", `assistant:${who.userId}`);
      });

      await db.ensureThread(env as Env, who.userId);
      await db.appendEntry(env as Env, who.userId, {
        id: newId(),
        author: "user",
        body: "Newer live prompt",
        status: "queued",
      });
      const newerRunId = newId();
      const olderRunId = newId();
      expect(await db.claimRun(env as Env, who.userId, newerRunId)).toBe(true);

      const livePromise = stub.runLibraryTurn({
        userId: who.userId,
        runId: newerRunId,
      });
      await liveStarted.promise;

      const eRead = envWith(scriptedModel(["ok"]).AI, {
        ASSISTANT_AGENT: env.ASSISTANT_AGENT,
      });
      expect((await thread(eRead, who)).status).toBe("working");

      // Delayed Stop referencing an older runId must NOT abort newerRunId or clear its marker!
      const freshStub = assistant(env as Env, who.userId);
      expect(await freshStub.stopLibraryTurn(who.userId, olderRunId)).toBe(
        false,
      );
      expect(await freshStub.checkLibraryTurn(who.userId, newerRunId)).toBe(
        "running",
      );
      const markerStillPresent = await runInDurableObject(
        freshStub,
        (_instance, state) =>
          state.storage.kv.get(`library:run:${newerRunId}`) !== undefined,
      );
      expect(markerStillPresent).toBe(true);

      // Letting newerRunId finish completes normally as `answered`.
      liveGate.resolve();
      await livePromise;
      const after = await thread(eRead, who);
      expect(after.status).toBe("answered");
      expect(after.entries.at(-1)?.body).toBe("Newer run completed cleanly.");
    });

    it("settles hosted credit once when a committed mutation occurred before mid-turn tool timeout", async () => {
      if (HOSTED !== "1") return;
      vi.useFakeTimers();
      const who = await person();
      const baseEnv = envWith(scriptedModel(["ok"]).AI);
      const page = await json<{ id: string }>(
        await call(baseEnv, who, R.artifacts, "POST", {
          title: "Second Tool Target",
          format: "markdown",
          content: "# Content",
          visibility: "private",
        }),
        201,
      );

      const tool2Started = deferred<void>();
      const hungRead = deferred<R2ObjectBody | null>();
      const stallingFiles = new Proxy(env.FILES, {
        get(target, prop, receiver) {
          if (prop === "get") {
            return (key: string, ...rest: unknown[]) => {
              if (key.includes(page.id)) {
                tool2Started.resolve();
                return hungRead.promise;
              }
              return (target.get as (...a: unknown[]) => unknown)(key, ...rest);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as R2Bucket;

      // Stub a bus send succeeding (committed mutation) before the second tool stalls.
      const busAgent = {
        idFromName: (name: string) => name,
        get: () => ({
          sendBusMessage: async () => ({
            ok: true as const,
            to: "Design",
            state: "delivered" as const,
            chainId: newId(),
          }),
          startLibraryTurn: async () => true,
          checkLibraryTurn: async () => "not_started" as const,
          clearLibraryTurnMarker: async () => {},
          stopLibraryTurn: async () => false,
        }),
      } as unknown as Env["ASSISTANT_AGENT"];

      setLibraryThreadTimeouts({
        turnTimeoutMs: 5_000,
        callTimeoutMs: 2_000,
      });
      const m = scriptedModel([
        [
          {
            name: "send_message",
            args: { to: "Design", text: "Heads up on Q4" },
          },
          { name: "get_artifact", args: { id: page.id } },
        ],
        "Never reached",
      ]);
      const e = envWith(m.AI, {
        FEATURES: "spaces,bus",
        BUS_HUB: env.BUS_HUB,
        ASSISTANT_AGENT: busAgent,
        FILES: stallingFiles,
      });

      await db.ensureThread(e, who.userId);
      await db.appendEntry(e, who.userId, {
        id: newId(),
        author: "user",
        body: "Message Design and read page",
        status: "queued",
      });
      const runId = newId();
      expect(await db.claimRun(e, who.userId, runId)).toBe(true);

      const turnPromise = runLibraryTurn(e, who.userId, runId);
      await tool2Started.promise;
      await vi.advanceTimersByTimeAsync(2_100);
      await turnPromise;

      // Because send_message committed before get_artifact timed out, meter must settle once (0 releases).
      expect(settledTurns).toHaveLength(1);
      expect(settledTurns[0].stoppedReason).toBe("timeout");
      expect(releasedTurns).toHaveLength(0);
      hungRead.resolve(null);
    });

    it("preserves KV recovery marker and watchdog on alarm redelivery and on read-only checkLibraryTurn until D1 commits", async () => {
      const who = await person();
      const stub = assistant(env as Env, who.userId);
      await db.ensureThread(env as Env, who.userId);
      await db.appendEntry(env as Env, who.userId, {
        id: newId(),
        author: "user",
        body: "Working when redelivered",
        status: "queued",
      });
      const runId = newId();
      expect(await db.claimRun(env as Env, who.userId, runId)).toBe(true);
      expect(await db.startRun(env as Env, who.userId, runId)).not.toBeNull();

      // Seed DO with persisted crash marker + watchdog schedule id (post-eviction state).
      await runInDurableObject(stub, (instance, state) => {
        configureDo(instance, {
          FLAG_OVERRIDES: ON,
          PLAN: "paid",
          FEATURES: "spaces",
          HOSTED,
          TIER: "team",
          AI: scriptedModel(["unused"]).AI,
        });
        state.storage.kv.put("assistant:name", `assistant:${who.userId}`);
        state.storage.kv.put(`library:run:${runId}`, {
          startedAt: Date.now(),
        });
        state.storage.kv.put(`library:watchdog:${runId}`, "watchdog-sched-1");
      });

      // (a) Redelivering runLibraryTurn while D1 row is still `working` MUST keep marker + watchdog alive!
      await stub.runLibraryTurn({ userId: who.userId, runId });
      expect(await stub.checkLibraryTurn(who.userId, runId)).toBe("crashed");
      const afterReplay = await runInDurableObject(
        stub,
        (_instance, state) => ({
          marker: state.storage.kv.get(`library:run:${runId}`),
          watchdog: state.storage.kv.get(`library:watchdog:${runId}`),
        }),
      );
      expect(afterReplay.marker).toBeTruthy();
      expect(afterReplay.watchdog).toBe("watchdog-sched-1");

      // (b) checkLibraryTurn is strictly read-only: calling it repeatedly (simulating a
      //     lost/failed D1 recovery write) leaves marker + watchdog intact until D1 commits!
      expect(await stub.checkLibraryTurn(who.userId, runId)).toBe("crashed");
      expect(await stub.checkLibraryTurn(who.userId, runId)).toBe("crashed");

      // Now next GET /thread commits D1 settlement AND clears the DO marker cleanly.
      const eWithDo = envWith(scriptedModel(["ok"]).AI, {
        ASSISTANT_AGENT: env.ASSISTANT_AGENT,
      });
      const settled = await thread(eWithDo, who);
      expect(settled.status).toBe("failed");
      expect(settled.entries[0].error).toBe(db.TURN_INTERRUPTED_ERROR);
      expect(await stub.checkLibraryTurn(who.userId, runId)).toBe(
        "not_started",
      );
    });

    it("aborts a stalled agent.servers() setup call under real scheduled DO alarm delivery and bounds compaction", async () => {
      vi.useFakeTimers();
      const who = await person();
      const stub = assistant(env as Env, who.userId);
      const serversCalled = deferred<void>();
      const hungServers =
        deferred<
          Array<{
            slug: string;
            name: string;
            presetId: string | null;
            writePolicy: "read_only" | "confirm_writes";
          }>
        >();

      const stalledServersNs = {
        idFromName: (name: string) => name,
        get: () => ({
          servers: () => {
            serversCalled.resolve();
            return hungServers.promise;
          },
          report: async () => {},
          scratchClear: async () => {},
        }),
      } as unknown as Env["ASSISTANT_AGENT"];

      setLibraryThreadTimeouts({
        turnTimeoutMs: 2_000,
        callTimeoutMs: 1_500,
        watchdogGraceMs: 5_000,
      });

      await runInDurableObject(stub, (instance, state) => {
        configureDo(instance, {
          FLAG_OVERRIDES: `${ON},${AI_CONNECTORS_FLAG}=true`,
          PLAN: "paid",
          FEATURES: "spaces",
          HOSTED,
          TIER: "team",
          ASSISTANT_AGENT: stalledServersNs,
          AI: scriptedModel(["Never reached"]).AI,
        });
        state.storage.kv.put("assistant:name", `assistant:${who.userId}`);
      });

      await db.ensureThread(env as Env, who.userId);
      await db.appendEntry(env as Env, who.userId, {
        id: newId(),
        author: "user",
        body: "Prompt stalled in agent.servers()",
        status: "queued",
      });
      const runId = newId();
      expect(await db.claimRun(env as Env, who.userId, runId)).toBe(true);

      // Schedule via real startLibraryTurn -> execute via real DO alarm!
      expect(await stub.startLibraryTurn(who.userId, runId)).toBe(true);
      const alarmPromise = runDurableObjectAlarm(stub);
      await serversCalled.promise;

      // Advance fake timers past per-call / turn timeout while agent.servers() stays hung.
      await vi.advanceTimersByTimeAsync(2_100);
      await alarmPromise;

      const eRead = envWith(scriptedModel(["ok"]).AI, {
        ASSISTANT_AGENT: env.ASSISTANT_AGENT,
      });
      const after = await thread(eRead, who);
      expect(after.status).toBe("failed");
      expect(after.entries[0]).toMatchObject({
        body: "Prompt stalled in agent.servers()",
        status: "failed",
        error: db.TURN_TIMEOUT_ERROR,
      });
      hungServers.resolve([]);

      // Also verify compactLibraryThread enforces its own overall deadline and never hangs.
      const compactAsked = deferred<void>();
      const hungCompact = deferred<void>();
      setLibraryThreadBudget({ tokens: 5, keep: 1 });
      setLibraryThreadTimeouts({ compactTimeoutMs: 1_000 });
      await db.appendEntry(env as Env, who.userId, {
        id: newId(),
        author: "user",
        body: `Long history ${"word ".repeat(40)}`,
        status: "answered",
      });
      await db.appendEntry(env as Env, who.userId, {
        id: newId(),
        author: "assistant",
        body: "Long reply",
      });
      const compactEnv = envWith(
        scriptedModel(["Never summarizes"], async () => {
          compactAsked.resolve();
          await hungCompact.promise;
        }).AI,
      );
      const compactPromise = compactLibraryThread(compactEnv, who.userId).catch(
        (e) => e,
      );
      await compactAsked.promise;
      await vi.advanceTimersByTimeAsync(1_100);
      await compactPromise;
      hungCompact.resolve();
    });

    it("stops connector retry after aborted brokerRefresh and blocks bus hub send after Stop/timeout during recordSend", async () => {
      // (a) Abort during deferred brokerRefresh must NOT invoke retry agent.invoke()!
      const who = await person();
      const refreshStarted = deferred<void>();
      const refreshGate = deferred<connectorBroker.BrokerRefreshResult>();
      let invokeCalls = 0;
      const connectorAgent = {
        idFromName: (name: string) => name,
        get: () => ({
          servers: async () => [
            {
              slug: "demo",
              name: "Demo",
              presetId: "google" as const,
              writePolicy: "read_only" as const,
            },
          ],
          invoke: async () => {
            invokeCalls += 1;
            return {
              brokerRefresh: {
                connectorId: "conn_1",
                presetId: "google" as const,
              },
            };
          },
          manage: async () => ({ data: {} }),
          report: async () => {},
          scratchClear: async () => {},
          step: async () => ({
            content: "",
            finishReason: "tool_calls",
            usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10 },
            toolCalls: [
              {
                id: "tc_1",
                name: CALL,
                arguments: { connector: "demo", tool: "ping", args: {} },
              },
            ],
          }),
        }),
      } as unknown as Env["ASSISTANT_AGENT"];

      vi.spyOn(
        connectorBroker,
        "refreshBrokerConnectorTokens",
      ).mockImplementation(async () => {
        refreshStarted.resolve();
        return refreshGate.promise;
      });

      const controller = new AbortController();
      const e = envWith(scriptedModel(["unused"]).AI, {
        FLAG_OVERRIDES: `${ON},${AI_CONNECTORS_FLAG}=true`,
        ASSISTANT_AGENT: connectorAgent,
      });
      const { mintHostedAiJobCaller } = await import(
        "../src/page-reads/index.js"
      );
      const auth = await mintHostedAiJobCaller(e, who.userId);
      if (!auth) throw new Error("expected auth");
      const turnPromise = runHostedAiTurn({
        env: e,
        user: auth.user,
        caller: auth.caller,
        prompt: "Ping demo connector",
        entryPoint: "library",
        signal: controller.signal,
        stepTimeoutMs: 60_000,
      }).catch((err) => err);

      await refreshStarted.promise;
      controller.abort(new Error("stopped"));
      await turnPromise;
      // Resolve the deferred brokerRefresh AFTER abort: retry invoke must NOT run!
      refreshGate.resolve({ ok: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(invokeCalls).toBe(1);

      // (b) Stop arriving DURING deferred recordSend must NOT dispatch to hub.assistantSendMessage!
      const stub = assistant(env as Env, who.userId);
      let hubSendCalls = 0;
      const fakeHubNs = {
        idFromName: (name: string) => name,
        get: () => ({
          assistantSendMessage: async () => {
            hubSendCalls += 1;
            return {
              ok: true as const,
              to: "Design",
              state: "delivered" as const,
            };
          },
        }),
      } as unknown as Env["BUS_HUB"];

      await db.ensureThread(env as Env, who.userId);
      const seq = await db.appendEntry(env as Env, who.userId, {
        id: newId(),
        author: "user",
        body: "Ask Design",
        status: "queued",
      });
      const runId = newId();
      expect(await db.claimRun(env as Env, who.userId, runId)).toBe(true);

      const recordStarted = deferred<void>();
      const recordGate = deferred<void>();
      await runInDurableObject(stub, (instance, state) => {
        const realDb = (instance as unknown as { env: Env }).env.DB;
        const gatingDb = new Proxy(realDb, {
          get(target, prop, receiver) {
            if (prop === "prepare") {
              return (query: string) => {
                const stmt = target.prepare(query);
                if (query.includes("into assistant_thread_sends")) {
                  const origBind = stmt.bind.bind(stmt);
                  return {
                    ...stmt,
                    bind: (...args: unknown[]) => {
                      const bound = origBind(...args);
                      const origRun = bound.run.bind(bound);
                      return {
                        ...bound,
                        run: async () => {
                          recordStarted.resolve();
                          await recordGate.promise;
                          return origRun();
                        },
                      };
                    },
                  };
                }
                return stmt;
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }) as D1Database;
        configureDo(instance, {
          FLAG_OVERRIDES: ON,
          FEATURES: "spaces,bus",
          HOSTED,
          BUS_HUB: fakeHubNs,
          DB: gatingDb,
        });
        state.storage.kv.put("assistant:name", `assistant:${who.userId}`);
      });

      const sendPromise = stub.sendBusMessage(
        who.userId,
        { to: "Design", text: "Should never send" },
        undefined,
        { messageSeq: seq, runId },
      );
      await recordStarted.promise;
      // Switch cleanly to test-runner context via app.fetch before D1 stopRun.
      const eRead = envWith(scriptedModel(["ok"]).AI, {
        ASSISTANT_AGENT: env.ASSISTANT_AGENT,
      });
      await thread(eRead, who);
      // Stop arrives while recordSend is in flight!
      await db.stopRun(env as Env, who.userId);
      recordGate.resolve();

      const receipt = await sendPromise;
      expect(receipt).toBeNull();
      expect(hubSendCalls).toBe(0);
      expect(await db.sends(env as Env, who.userId)).toHaveLength(0);
    });

    it("guards stale expiry across delivered->working transition and refuses draft writes on terminal rows", async () => {
      const who = await person();
      let clock = 2_000_000;
      const e = envWith(scriptedModel(["ok"]).AI);
      await db.ensureThread(e, who.userId);
      await db.appendEntry(e, who.userId, {
        id: newId(),
        author: "user",
        body: "Transitioning run",
        status: "queued",
      });
      const runId = newId();
      expect(await db.claimRun(e, who.userId, runId, clock)).toBe(true);

      // Transition delivered -> working at t = +25s; working gets its full 150s allowance!
      clock += 25_000;
      expect(await db.startRun(e, who.userId, runId, clock)).not.toBeNull();

      // At t = +40s (past 30s deliveredStaleMs from claim, but only 15s into working),
      // expireStaleRun MUST NOT prematurely fail the working run!
      clock += 15_000;
      expect(
        await db.expireStaleRun(e, who.userId, {
          now: clock,
          deliveredStaleMs: 30_000,
          runStaleMs: 150_000,
        }),
      ).toBe(false);
      expect((await db.entryBySeq(e, who.userId, 1))?.status).toBe("working");

      // Terminal draft guard: if a message is already terminal (`stopped`) while
      // `assistant_threads.run_id` still references it, finishRun with draftJson
      // must NOT overwrite draft_json or append a reply!
      await e.DB.prepare(
        "update assistant_thread_messages set status = 'stopped' where user_id = ? and seq = 1",
      )
        .bind(who.userId)
        .run();
      const wrote = await db.finishRun(e, who.userId, runId, {
        status: "answered",
        draftJson: JSON.stringify({
          id: newId(),
          revision: 1,
          format: "html",
          title: "Zombie draft",
          content: "<p>zombie</p>",
        }),
        reply: {
          id: newId(),
          body: "Zombie answer",
          meta: { replyTo: 1, drafted: true },
        },
      });
      expect(wrote).toBe(false);
      expect((await db.threadRow(e, who.userId))?.draft_json).toBeNull();
      expect(await db.entries(e, who.userId, 10)).toHaveLength(1);
    });

    it("aborts a hung hosted reserveTurn at turn deadline and releases a late-resolving reservation", async () => {
      if (HOSTED !== "1") return;
      vi.useFakeTimers();
      const who = await person();
      const reserveStarted = deferred<void>();
      const lateReserve = deferred<{
        allowed: true;
        reservationId: string;
        reservedMicroUsd: number;
      }>();
      const leakedResId = newId();
      const customReleased: Array<{ reservationId: string; reason: string }> =
        [];
      const customSettled: string[] = [];

      registerHostedAiMeter({
        reserveTurn: async () => {
          reserveStarted.resolve();
          return lateReserve.promise;
        },
        settleTurn: async (input) => {
          customSettled.push(input.reservationId);
          return NO_CHARGE;
        },
        releaseTurn: async (input) => {
          customReleased.push({
            reservationId: input.reservationId,
            reason: input.reason,
          });
        },
      });

      setLibraryThreadTimeouts({
        turnTimeoutMs: 2_000,
        callTimeoutMs: 1_500,
      });
      const e = envWith(scriptedModel(["Never called"]).AI);
      expect((await start(e, who, "Hung in reserveTurn")).status).toBe(
        "delivered",
      );
      await reserveStarted.promise;

      // Turn deadline fires while reserveTurn is still pending.
      await vi.advanceTimersByTimeAsync(2_100);
      await settle();

      const after = await thread(e, who);
      expect(after.status).toBe("failed");
      expect(after.entries[0]).toMatchObject({
        body: "Hung in reserveTurn",
        status: "failed",
        error: db.TURN_TIMEOUT_ERROR,
      });
      expect(customSettled).toHaveLength(0);
      expect(customReleased).toHaveLength(0);

      // Late resolution from reserveTurn MUST immediately release the reservation!
      lateReserve.resolve({
        allowed: true,
        reservationId: leakedResId,
        reservedMicroUsd: 100,
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(customSettled).toHaveLength(0);
      expect(customReleased).toEqual([
        { reservationId: leakedResId, reason: "timeout_empty_reply" },
      ]);
    });

    it("does not invoke connector after abort during connector flag recheck before first invoke", async () => {
      const who = await person();
      const flagRecheckStarted = deferred<void>();
      type FlagsResult = Awaited<ReturnType<typeof flagsModule.runtimeFlags>>;
      const flagRecheckGate = deferred<FlagsResult>();
      let invokeCalls = 0;

      const connectorAgent = {
        idFromName: (name: string) => name,
        get: () => ({
          servers: async () => [
            {
              slug: "demo",
              name: "Demo",
              presetId: "google" as const,
              writePolicy: "read_only" as const,
            },
          ],
          invoke: async () => {
            invokeCalls += 1;
            return { content: "should never run" };
          },
          manage: async () => ({ data: {} }),
          report: async () => {},
          scratchClear: async () => {},
          step: async () => ({
            content: "",
            finishReason: "tool_calls",
            usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 10 },
            toolCalls: [
              {
                id: "tc_1",
                name: CALL,
                arguments: { connector: "demo", tool: "ping", args: {} },
              },
            ],
          }),
        }),
      } as unknown as Env["ASSISTANT_AGENT"];

      const origRuntimeFlags = flagsModule.runtimeFlags;
      let flagCalls = 0;
      let firstFlags: FlagsResult | undefined;
      vi.spyOn(flagsModule, "runtimeFlags").mockImplementation(
        async (...args) => {
          flagCalls += 1;
          // 1st call is pre-flight inside runHostedAiTurn; 2nd call is the connector flag recheck before first invoke.
          if (flagCalls === 2) {
            flagRecheckStarted.resolve();
            return flagRecheckGate.promise;
          }
          const res = await origRuntimeFlags(...args);
          firstFlags = res;
          return res;
        },
      );

      const controller = new AbortController();
      const e = envWith(scriptedModel(["unused"]).AI, {
        FLAG_OVERRIDES: `${ON},${AI_CONNECTORS_FLAG}=true`,
        ASSISTANT_AGENT: connectorAgent,
      });
      const { mintHostedAiJobCaller } = await import(
        "../src/page-reads/index.js"
      );
      const auth = await mintHostedAiJobCaller(e, who.userId);
      if (!auth) throw new Error("expected auth");

      const turnPromise = runHostedAiTurn({
        env: e,
        user: auth.user,
        caller: auth.caller,
        prompt: "Ping demo connector",
        entryPoint: "library",
        signal: controller.signal,
        stepTimeoutMs: 60_000,
      }).catch((err) => err);

      await flagRecheckStarted.promise;
      controller.abort(new Error("stopped"));
      await turnPromise;

      // Release deferred connector flag check AFTER abort: first agent.invoke MUST NOT run!
      if (!firstFlags) throw new Error("expected firstFlags");
      flagRecheckGate.resolve(firstFlags);
      await Promise.resolve();
      await Promise.resolve();
      expect(invokeCalls).toBe(0);
    });

    it("releases hosted credit reservation when cancelled() triggers after a tool-only step with no mutations", async () => {
      if (HOSTED !== "1") return;
      const who = await person();
      const e = envWith(
        scriptedModel([
          [{ name: "search_artifacts", args: { q: "budget" } }],
          "Never reached",
        ]).AI,
      );
      const { mintHostedAiJobCaller } = await import(
        "../src/page-reads/index.js"
      );
      const auth = await mintHostedAiJobCaller(e, who.userId);
      if (!auth) throw new Error("expected auth");

      let cancelChecks = 0;
      await runHostedAiTurn({
        env: e,
        user: auth.user,
        caller: auth.caller,
        prompt: "Find budget notes",
        entryPoint: "library",
        cancelled: async () => {
          cancelChecks += 1;
          // 1st check before step 1 -> false; 2nd check after tool-only model step -> true!
          return cancelChecks >= 2;
        },
      });

      expect(cancelChecks).toBe(2);
      expect(releasedTurns).toHaveLength(1);
      expect(releasedTurns[0].reason).toBe("cancelled_empty_reply");
      expect(settledTurns).toHaveLength(0);
    });

    it("keeps KV recovery marker intact when watchdogLibraryTurn D1 batch settlement fails", async () => {
      const who = await person();
      const stub = assistant(env as Env, who.userId);
      await db.ensureThread(env as Env, who.userId);
      await db.appendEntry(env as Env, who.userId, {
        id: newId(),
        author: "user",
        body: "Working with failing watchdog D1",
        status: "queued",
      });
      const runId = newId();
      expect(await db.claimRun(env as Env, who.userId, runId)).toBe(true);
      expect(await db.startRun(env as Env, who.userId, runId)).not.toBeNull();

      await runInDurableObject(stub, (instance, state) => {
        const realDb = (instance as unknown as { env: Env }).env.DB;
        const failingDb = new Proxy(realDb, {
          get(target, prop, receiver) {
            if (prop === "batch") {
              return async () => {
                throw new Error("simulated D1 batch failure");
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }) as D1Database;
        configureDo(instance, {
          FLAG_OVERRIDES: ON,
          PLAN: "paid",
          FEATURES: "spaces",
          HOSTED,
          TIER: "team",
          DB: failingDb,
        });
        state.storage.kv.put("assistant:name", `assistant:${who.userId}`);
        state.storage.kv.put(`library:run:${runId}`, {
          startedAt: Date.now(),
        });
        state.storage.kv.put(`library:watchdog:${runId}`, "watchdog-sched-err");
      });

      // Watchdog fails due to D1 batch error -> row stays `working` AND marker stays intact!
      const errMsg = await runInDurableObject(stub, async (instance) => {
        try {
          await (
            instance as unknown as {
              watchdogLibraryTurn(arg: {
                userId: string;
                runId: string;
              }): Promise<void>;
            }
          ).watchdogLibraryTurn({ userId: who.userId, runId });
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      });
      expect(errMsg).toContain("simulated D1 batch failure");

      expect((await db.entryBySeq(env as Env, who.userId, 1))?.status).toBe(
        "working",
      );
      expect(await stub.checkLibraryTurn(who.userId, runId)).toBe("crashed");
      const markerState = await runInDurableObject(
        stub,
        (_instance, state) => ({
          marker: state.storage.kv.get(`library:run:${runId}`),
          watchdog: state.storage.kv.get(`library:watchdog:${runId}`),
        }),
      );
      expect(markerState.marker).toBeTruthy();
      expect(markerState.watchdog).toBe("watchdog-sched-err");
    });

    it("does not extend updated_at when startRun is redelivered on an already-working run past stale threshold", async () => {
      const who = await person();
      let clock = 3_000_000;
      const e = envWith(scriptedModel(["ok"]).AI);
      await db.ensureThread(e, who.userId);
      await db.appendEntry(e, who.userId, {
        id: newId(),
        author: "user",
        body: "Redelivered working run",
        status: "queued",
      });
      const runId = newId();
      expect(await db.claimRun(e, who.userId, runId, clock)).toBe(true);
      expect(await db.startRun(e, who.userId, runId, clock)).not.toBeNull();
      const startedUpdatedAt = (
        await e.DB.prepare(
          "select updated_at from assistant_threads where user_id = ?",
        )
          .bind(who.userId)
          .first<{ updated_at: number }>()
      )?.updated_at;
      expect(startedUpdatedAt).toBe(clock);

      // Redeliver startRun 151s into the working run: must return null AND NOT extend updated_at!
      clock += 151_000;
      expect(await db.startRun(e, who.userId, runId, clock)).toBeNull();
      const afterRedeliveryUpdatedAt = (
        await e.DB.prepare(
          "select updated_at from assistant_threads where user_id = ?",
        )
          .bind(who.userId)
          .first<{ updated_at: number }>()
      )?.updated_at;
      expect(afterRedeliveryUpdatedAt).toBe(startedUpdatedAt);

      // Atomic expireStaleRun at 150s threshold still succeeds immediately!
      expect(
        await db.expireStaleRun(e, who.userId, {
          now: clock,
          deliveredStaleMs: 30_000,
          runStaleMs: 150_000,
        }),
      ).toBe(true);
      expect((await db.entryBySeq(e, who.userId, 1))?.status).toBe("failed");
      expect((await db.threadRow(e, who.userId))?.run_id).toBeNull();
    });

    it("exits promptly with a single settleTurn when settleTurn stalls and signal aborts with TurnTimeoutError", async () => {
      if (HOSTED !== "1") return;
      const who = await person();
      const e = envWith(scriptedModel(["Here is the completed answer."]).AI);
      const { mintHostedAiJobCaller } = await import(
        "../src/page-reads/index.js"
      );
      const auth = await mintHostedAiJobCaller(e, who.userId);
      if (!auth) throw new Error("expected auth");

      const settleStarted = deferred<void>();
      const stalledSettle = deferred<typeof NO_CHARGE>();
      let settleCalls = 0;
      let releaseCalls = 0;
      const customMeter: HostedAiMeter = {
        reserveTurn: async () => ({
          allowed: true,
          reservationId: newId(),
          reservedMicroUsd: 100,
        }),
        settleTurn: async () => {
          settleCalls += 1;
          settleStarted.resolve();
          return stalledSettle.promise;
        },
        releaseTurn: async () => {
          releaseCalls += 1;
        },
      };

      vi.useFakeTimers();
      const controller = new AbortController();
      const turnPromise = runHostedAiTurn({
        env: e,
        user: auth.user,
        caller: auth.caller,
        prompt: "Answer then stall settlement",
        entryPoint: "library",
        meter: customMeter,
        signal: controller.signal,
      }).catch((err) => err);

      await settleStarted.promise;
      expect(settleCalls).toBe(1);

      controller.abort(new TurnTimeoutError());
      const outcome = await turnPromise;

      expect(outcome).toBeInstanceOf(TurnTimeoutError);
      expect(settleCalls).toBe(1);
      expect(releaseCalls).toBe(0);
    });

    it("exits promptly with a single releaseTurn when cancelled before inference and releaseTurn stalls while signal aborts", async () => {
      if (HOSTED !== "1") return;
      const who = await person();
      const e = envWith(scriptedModel(["Never called"]).AI);
      const { mintHostedAiJobCaller } = await import(
        "../src/page-reads/index.js"
      );
      const auth = await mintHostedAiJobCaller(e, who.userId);
      if (!auth) throw new Error("expected auth");

      const releaseStarted = deferred<void>();
      const stalledRelease = deferred<void>();
      let settleCalls = 0;
      let releaseCalls = 0;
      const customMeter: HostedAiMeter = {
        reserveTurn: async () => ({
          allowed: true,
          reservationId: newId(),
          reservedMicroUsd: 100,
        }),
        settleTurn: async () => {
          settleCalls += 1;
          return NO_CHARGE;
        },
        releaseTurn: async () => {
          releaseCalls += 1;
          releaseStarted.resolve();
          return stalledRelease.promise;
        },
      };

      vi.useFakeTimers();
      const controller = new AbortController();
      const turnPromise = runHostedAiTurn({
        env: e,
        user: auth.user,
        caller: auth.caller,
        prompt: "Cancel before inference then stall release",
        entryPoint: "library",
        meter: customMeter,
        signal: controller.signal,
        cancelled: async () => true,
      }).catch((err) => err);

      await releaseStarted.promise;
      expect(releaseCalls).toBe(1);

      controller.abort(new TurnTimeoutError());
      const outcome = await turnPromise;

      expect(outcome).toBeInstanceOf(TurnTimeoutError);
      expect(releaseCalls).toBe(1);
      expect(settleCalls).toBe(0);
    });

    it("releases late-resolving BYOK admission via endTurn after turn deadline abort", async () => {
      const who = await person();
      const e = envWith(scriptedModel(["Never reached"]).AI);
      const { mintHostedAiJobCaller } = await import(
        "../src/page-reads/index.js"
      );
      const auth = await mintHostedAiJobCaller(e, who.userId);
      if (!auth) throw new Error("expected auth");

      const admitStarted = deferred<void>();
      const lateAdmit = deferred<admissionModule.TurnAdmission>();
      const leakedAdmissionId = newId();
      const endedIds: string[] = [];

      vi.spyOn(byokModule, "resolveByokRoute").mockResolvedValue({
        payer: "byok",
        provider: "openai",
        endpoint: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        revision: 1,
        fallbackToOaCredits: false,
      });
      vi.spyOn(byokModule, "admitByokTurn").mockImplementation(() => {
        admitStarted.resolve();
        return lateAdmit.promise;
      });
      vi.spyOn(admissionModule, "endTurn").mockImplementation(
        async (_env, id) => {
          endedIds.push(id);
        },
      );

      vi.useFakeTimers();
      const controller = new AbortController();
      const turnPromise = runHostedAiTurn({
        env: e,
        user: auth.user,
        caller: auth.caller,
        prompt: "Hung in admitByokTurn",
        entryPoint: "library",
        signal: controller.signal,
      }).catch((err) => err);

      await admitStarted.promise;
      controller.abort(new TurnTimeoutError());
      const outcome = await turnPromise;

      expect(outcome).toBeInstanceOf(TurnTimeoutError);
      expect(endedIds).toEqual([]);

      // Late resolution from admitByokTurn MUST immediately release the BYOK slot via endTurn!
      lateAdmit.resolve({
        id: leakedAdmissionId,
        expiresAt: Date.now() + 60_000,
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(endedIds).toEqual([leakedAdmissionId]);
    });

    it("waits for a slow 2.5s settleTurn within a 10s turn deadline and confirms settlement without returning early", async () => {
      if (HOSTED !== "1") return;
      const who = await person();
      const e = envWith(scriptedModel(["Confirmed reply after slow meter"]).AI);
      const { mintHostedAiJobCaller } = await import(
        "../src/page-reads/index.js"
      );
      const auth = await mintHostedAiJobCaller(e, who.userId);
      if (!auth) throw new Error("expected auth");

      const settleStarted = deferred<void>();
      const slowSettle = deferred<typeof NO_CHARGE>();
      let settleCalls = 0;
      let releaseCalls = 0;
      const confirmedSettlement = {
        ...NO_CHARGE,
        chargedMicroUsd: 42,
      };
      const customMeter: HostedAiMeter = {
        reserveTurn: async () => ({
          allowed: true,
          reservationId: newId(),
          reservedMicroUsd: 100,
        }),
        settleTurn: async () => {
          settleCalls += 1;
          settleStarted.resolve();
          return slowSettle.promise;
        },
        releaseTurn: async () => {
          releaseCalls += 1;
        },
      };

      vi.useFakeTimers();
      const deadline = createStepSignal(undefined, 10_000);
      try {
        let completed = false;
        const turnPromise = runHostedAiTurn({
          env: e,
          user: auth.user,
          caller: auth.caller,
          prompt: "Slow meter confirmation",
          entryPoint: "library",
          meter: customMeter,
          signal: deadline.signal,
        }).then((res) => {
          completed = true;
          return res;
        });

        await settleStarted.promise;
        expect(settleCalls).toBe(1);

        // Advancing 2,500ms (past CLEANUP_TIMEOUT_MS=2,000ms) MUST NOT return completed early!
        await vi.advanceTimersByTimeAsync(2_500);
        expect(completed).toBe(false);

        slowSettle.resolve(confirmedSettlement);
        const result = await turnPromise;

        expect(completed).toBe(true);
        expect(result.stoppedReason).toBe("completed");
        expect(result.reply).toBe("Confirmed reply after slow meter");
        expect(result.settlement).toEqual(confirmedSettlement);
        expect(settleCalls).toBe(1);
        expect(releaseCalls).toBe(0);
      } finally {
        deadline.cleanup();
      }
    });

    it("rejects with TurnTimeoutError when settleTurn stalls past the real turn deadline timer", async () => {
      if (HOSTED !== "1") return;
      const who = await person();
      const e = envWith(scriptedModel(["Reply whose settleTurn hangs"]).AI);
      const { mintHostedAiJobCaller } = await import(
        "../src/page-reads/index.js"
      );
      const auth = await mintHostedAiJobCaller(e, who.userId);
      if (!auth) throw new Error("expected auth");

      const settleStarted = deferred<void>();
      const stalledSettle = deferred<typeof NO_CHARGE>();
      let settleCalls = 0;
      let releaseCalls = 0;
      const customMeter: HostedAiMeter = {
        reserveTurn: async () => ({
          allowed: true,
          reservationId: newId(),
          reservedMicroUsd: 100,
        }),
        settleTurn: async () => {
          settleCalls += 1;
          settleStarted.resolve();
          return stalledSettle.promise;
        },
        releaseTurn: async () => {
          releaseCalls += 1;
        },
      };

      vi.useFakeTimers();
      const deadline = createStepSignal(undefined, 5_000);
      try {
        let settledEarly = false;
        const turnPromise = runHostedAiTurn({
          env: e,
          user: auth.user,
          caller: auth.caller,
          prompt: "Stalled settlement past deadline",
          entryPoint: "library",
          meter: customMeter,
          signal: deadline.signal,
        })
          .then((res) => {
            settledEarly = true;
            return res;
          })
          .catch((err) => err);

        await settleStarted.promise;
        expect(settleCalls).toBe(1);

        // At 2,500ms still waiting for settleTurn (not silently returning completed)
        await vi.advanceTimersByTimeAsync(2_500);
        expect(settledEarly).toBe(false);

        // Advancing past the 5,000ms turn deadline timer fires TurnTimeoutError cleanly
        await vi.advanceTimersByTimeAsync(2_600);
        const outcome = await turnPromise;

        expect(settledEarly).toBe(false);
        expect(outcome).toBeInstanceOf(TurnTimeoutError);
        expect(settleCalls).toBe(1);
        expect(releaseCalls).toBe(0);
      } finally {
        deadline.cleanup();
      }
    });

    it("advances a stranded queued entry when reading an older cursor page or beyond 50 entries", async () => {
      const who = await person();
      const e = envWith(scriptedModel(["Recovered queued reply"]).AI);
      await db.ensureThread(e, who.userId);
      // Seed an older answered entry + a stranded queued entry + >50 newer entries
      // so the queued entry is outside the latest 50 rows AND reading with `before`
      // does not include it either.
      await db.appendEntry(e, who.userId, {
        id: newId(),
        author: "user",
        body: "Old prompt",
        status: "answered",
      });
      const queuedSeq = await db.appendEntry(e, who.userId, {
        id: newId(),
        author: "user",
        body: "Stranded queued prompt",
        status: "queued",
      });
      for (let i = 0; i < 52; i++) {
        await db.appendEntry(e, who.userId, {
          id: newId(),
          author: "assistant",
          body: `History note ${i}`,
        });
      }

      // Read an older cursor page (`before=2`) while the thread is idle (`run_id IS NULL`):
      // db.hasQueuedEntry in the parallel read MUST still trigger recovery & advance!
      const olderPage = await json<LibraryThread>(
        await call(e, who, `${R.assistantThread}?before=${queuedSeq}`),
      );
      expect(olderPage.entries).toHaveLength(1);
      expect(olderPage.entries[0]?.body).toBe("Old prompt");

      await settle();

      const updatedQueued = await db.entryBySeq(e, who.userId, queuedSeq);
      expect(updatedQueued?.status).toBe("answered");
      const latest = await thread(e, who);
      expect(latest.entries.at(-1)).toMatchObject({
        role: "assistant",
        body: "Recovered queued reply",
      });
    });
  },
);
