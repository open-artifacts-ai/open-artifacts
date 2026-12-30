// #5711 Slice 2: direct provider transport, unified BYOK routing across all
// @Assistant surfaces, revision/membership rechecks, SSRF/redirect refusal,
// sanitized errors (no silent null), concurrency caps at 0 OA credits, and
// opt-in OA credit fallback on 429/5xx only. Zero real external calls, zero sleeps.
import { env } from "cloudflare:workers";
import {
  AI_ASK_RESUME_FLAG,
  AI_BYOK_FLAG,
  type BillingStatus,
  type BillingTier,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  newId,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endTurn } from "../src/ai/admission.js";
import { executeAnswer } from "../src/ai/answer.js";
import { AssistantAgent } from "../src/ai/assistant-agent.js";
import { busCaller } from "../src/ai/bus.js";
import { activeRoleSource, roleSource } from "../src/ai/bus-role-access.js";
import {
  assertByokRouteCurrent,
  byokModelLimits,
  resolveByokRoute,
} from "../src/ai/byok.js";
import {
  ByokTransportError,
  byokErrorCanFallback,
  byokErrorToApiError,
  createByokSdkFetch,
} from "../src/ai/byok-endpoint.js";
import { createHostedAiMeter } from "../src/ai/credits.js";
import {
  executeHostedAiCommentReplyJob,
  runHostedAiAsk,
  runHostedAiDraft,
} from "../src/ai/dispatch.js";
import { TurnImages } from "../src/ai/images.js";
import { libraryAvailability, runLibraryAsk } from "../src/ai/library.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import { distillMemoryProposals } from "../src/ai/memory-distill.js";
import type {
  HostedAiMeter,
  HostedAiMeterReserveInput,
  HostedAiMeterSettleInput,
} from "../src/ai/meter-types.js";
import { generateStep } from "../src/ai/provider.js";
import { callerOf } from "../src/auth/authz.js";
import { withBrokerProps } from "../src/auth/broker-transport.js";
import { storePlan } from "../src/billing/store.js";
import { stmt } from "../src/db/stmt.js";
import type { Env } from "../src/env.js";
import { ApiError } from "../src/http/errors.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { publish } from "../src/services/artifacts.js";
import { addThread, listThread } from "../src/services/comments.js";
import { clearBilling, fakeBilling } from "./billing-helpers.js";
import {
  byokEnv,
  clearByok,
  passkeyFor,
  person,
  remove,
  save,
} from "./byok-helpers.js";
import { NO_CHARGE } from "./helpers.js";

let NOW = Date.now();
const DAY = 86_400_000;
const SECRET_KEY = "sk-byok-slice2-super-secret-value-ZZZZ-9q8R";
void DAY;

const jsonRes = (body: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const anthropicText = (
  text: string,
  usage: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
  } = {},
) =>
  jsonRes({
    id: "msg_test_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-6",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: usage.input_tokens ?? 120,
      output_tokens: usage.output_tokens ?? 30,
      ...(usage.cache_read_input_tokens !== undefined
        ? { cache_read_input_tokens: usage.cache_read_input_tokens }
        : {}),
    },
  });

const openaiResponsesText = (
  text: string,
  usage: {
    input_tokens?: number;
    output_tokens?: number;
    cached_tokens?: number;
  } = {},
) =>
  jsonRes({
    id: "resp_test_1",
    object: "response",
    created_at: Math.floor(NOW / 1000),
    model: "gpt-6-luna",
    status: "completed",
    output: [
      {
        id: "msg_out_1",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    usage: {
      input_tokens: usage.input_tokens ?? 150,
      output_tokens: usage.output_tokens ?? 25,
      total_tokens: (usage.input_tokens ?? 150) + (usage.output_tokens ?? 25),
      ...(usage.cached_tokens !== undefined
        ? { input_tokens_details: { cached_tokens: usage.cached_tokens } }
        : {}),
    },
  });

const chatCompletionsText = (
  text: string,
  usage: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cached_tokens?: number;
  } = {},
  toolCalls?: Array<{ id: string; name: string; arguments: string }>,
) =>
  jsonRes({
    id: "chatcmpl_test_1",
    object: "chat.completion",
    created: Math.floor(NOW / 1000),
    model: "test-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: toolCalls ? null : text,
          ...(toolCalls
            ? {
                tool_calls: toolCalls.map((c) => ({
                  id: c.id,
                  type: "function",
                  function: { name: c.name, arguments: c.arguments },
                })),
              }
            : {}),
        },
        finish_reason: toolCalls ? "tool_calls" : "stop",
      },
    ],
    usage: {
      prompt_tokens: usage.prompt_tokens ?? 100,
      completion_tokens: usage.completion_tokens ?? 20,
      total_tokens:
        (usage.prompt_tokens ?? 100) + (usage.completion_tokens ?? 20),
      ...(usage.cached_tokens !== undefined
        ? { prompt_tokens_details: { cached_tokens: usage.cached_tokens } }
        : {}),
    },
  });

function fakeAiBinding(
  replyText = "OA fallback reply",
  usage = { in: 80, out: 15 },
) {
  const calls: Array<{ model: string; input: unknown }> = [];
  const AI = {
    async run(model: string, input: unknown) {
      calls.push({ model, input });
      return {
        choices: [
          {
            message: { role: "assistant", content: replyText },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: usage.in,
          completion_tokens: usage.out,
          prompt_tokens_details: { cached_tokens: 0 },
        },
      };
    },
  } as unknown as Ai;
  return { AI, calls };
}

function spyMeter(allow = true) {
  const reserves: HostedAiMeterReserveInput[] = [];
  const settles: HostedAiMeterSettleInput[] = [];
  const releases: string[] = [];
  const meter: HostedAiMeter = {
    async reserveTurn(input) {
      reserves.push(input);
      return allow
        ? {
            allowed: true,
            reservationId: `res_${newId()}`,
            reservedMicroUsd: 5_000,
          }
        : { allowed: false, reason: "insufficient_credits" };
    },
    async settleTurn(input) {
      settles.push(input);
      return { ...NO_CHARGE, chargedMicroUsd: 42 };
    },
    async releaseTurn(input) {
      releases.push(input.reason);
    },
  };
  return { meter, reserves, settles, releases };
}

const reqCaller = (user: Parameters<typeof callerOf>[0]) =>
  mintRequestCaller(callerOf(user));

let planVersion = 100;
let billingFake: ReturnType<typeof fakeBilling>;

async function setHostedPlan(
  tier: BillingTier,
  status: BillingStatus = "active",
  extra: Record<string, unknown> = {},
) {
  planVersion += 1;
  await storePlan(
    env as Env,
    {
      tier,
      status,
      trialEndsAt: null,
      graceUntil: null,
      version: planVersion,
      asOf: NOW,
      ...extra,
    },
    NOW,
  );
}

const withHostedBilling = <T>(fn: () => Promise<T>) =>
  withBrokerProps({ props: billingFake.props }, fn);

function hostedEnv(over: Partial<Env> = {}) {
  return byokEnv({
    HOSTED: "1",
    TIER: "team",
    FLAG_OVERRIDES:
      "agents.hosted_ai=true,ai.byok=true,memory.enabled=true,folders.enabled=true,onboarding.context_bootstrap=true",
    AI: undefined,
    AI_GATEWAY_ID: undefined,
    ...over,
  });
}

function selfHostedEnv(over: Partial<Env> = {}) {
  return byokEnv({
    HOSTED: undefined,
    TIER: undefined,
    FLAG_OVERRIDES:
      "agents.hosted_ai=true,ai.byok=true,memory.enabled=true,folders.enabled=true,onboarding.context_bootstrap=true",
    AI: undefined,
    AI_GATEWAY_ID: undefined,
    ...over,
  });
}

async function saveKey(
  e: Env,
  opts: {
    provider?: "anthropic" | "openai" | "openrouter" | "custom";
    endpoint?: string;
    model?: string;
    apiKey?: string;
    fallbackToOaCredits?: boolean;
    revision?: number;
  } = {},
) {
  const owner = await person("owner");
  const auth = await passkeyFor(owner);
  const res = await save(e, owner, auth, {
    provider: opts.provider ?? "anthropic",
    ...(opts.provider === "custom"
      ? { endpoint: opts.endpoint ?? "https://llm.example.com/v1" }
      : {}),
    model:
      opts.model ??
      (opts.provider === "openai"
        ? "gpt-6-luna"
        : opts.provider === "openrouter"
          ? "anthropic/claude-sonnet-5.6"
          : opts.provider === "custom"
            ? "llama-3.3-70b"
            : "claude-sonnet-5-6"),
    apiKey: opts.apiKey ?? SECRET_KEY,
    fallbackToOaCredits: opts.fallbackToOaCredits ?? false,
    revision: opts.revision ?? 0,
  });
  if (res.status !== 200)
    throw new Error(`saveKey failed: ${res.status} ${await res.text()}`);
  return { owner, auth };
}

beforeEach(async () => {
  NOW = Date.now();
  await clearByok();
  await clearBilling();
  billingFake = fakeBilling();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await clearBilling();
});

describe("flag-off fail closed (zero BYOK reads)", () => {
  it("returns null immediately without touching D1 when ai.byok is off", async () => {
    const e = selfHostedEnv();
    await saveKey(e);
    const offEnv = selfHostedEnv({
      FLAG_OVERRIDES: "agents.hosted_ai=true,ai.byok=false",
    });
    const prepareSpy = vi.spyOn(offEnv.DB, "prepare");
    const route = await resolveByokRoute(
      offEnv,
      { [AI_BYOK_FLAG]: false } as never,
      NOW,
    );
    expect(route).toBeNull();
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it("uses OA path and keeps env.AI gates when ai.byok is off", async () => {
    const e = selfHostedEnv();
    const { owner } = await saveKey(e);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const offEnv = selfHostedEnv({
      FLAG_OVERRIDES: "agents.hosted_ai=true,ai.byok=false",
    });
    const avail = await libraryAvailability({
      env: offEnv,
      user: owner.user,
      caller: reqCaller(owner.user),
    });
    expect(avail.available).toBe(false);
    expect(await busCaller(offEnv, owner.user.id)).toBeNull();
    expect(
      await activeRoleSource(offEnv, owner.user.id, roleSource(0, "p1", "ns")),
    ).toBe(false);
    await expect(
      runHostedAiTurn({
        env: offEnv,
        user: owner.user,
        caller: reqCaller(owner.user),
        prompt: "hi",
        entryPoint: "doc_ask",
        now: () => NOW,
      }),
    ).rejects.toMatchObject({ code: "ai_unavailable" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // With env.AI bound and ai.byok off, runs 100% on OA path.
    const { AI, calls } = fakeAiBinding("OA path reply");
    const withOa = selfHostedEnv({
      FLAG_OVERRIDES: "agents.hosted_ai=true,ai.byok=false",
      AI,
    });
    const turn = await runHostedAiTurn({
      env: withOa,
      user: owner.user,
      caller: reqCaller(owner.user),
      prompt: "hi",
      entryPoint: "doc_ask",
      now: () => NOW,
    });
    expect(turn.reply).toBe("OA path reply");
    expect(turn.payer).toBe("oa");
    expect(calls).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("direct provider transports & unified routing (no env.AI / AI_GATEWAY_ID)", () => {
  it("routes Anthropic directly with x-api-key and accurate cache accounting", async () => {
    const e = selfHostedEnv();
    const { owner } = await saveKey(e, {
      provider: "anthropic",
      model: "claude-sonnet-5-6",
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        expect(String(input)).toBe("https://api.anthropic.com/v1/messages");
        const h = new Headers(init?.headers);
        expect(h.get("x-api-key")).toBe(SECRET_KEY);
        expect(h.get("authorization")).toBeNull();
        expect(h.get("anthropic-version")).toBe("2023-06-01");
        expect(init?.redirect).toBe("manual");
        return anthropicText("Hello from Anthropic", {
          input_tokens: 200,
          output_tokens: 40,
          cache_read_input_tokens: 150,
        });
      });

    const turn = await runHostedAiTurn({
      env: e,
      user: owner.user,
      caller: reqCaller(owner.user),
      prompt: "say hi",
      entryPoint: "doc_ask",
      now: () => NOW,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(turn.reply).toBe("Hello from Anthropic");
    expect(turn.payer).toBe("byok");
    expect(turn.model).toBe("claude-sonnet-5-6");
    expect(turn.attribution).toBe("Workspace key · claude-sonnet-5-6");
    expect(turn.usage.inputTokens).toBeGreaterThanOrEqual(200);
    expect(turn.usage.outputTokens).toBe(40);
    expect(turn.accounting.cacheReported).toBe(true);
    // Admission slot released after turn.
    const active = await env.DB.prepare(
      "select count(*) as n from ai_turn_admissions where ended_at is null",
    ).first<{ n: number }>();
    expect(active?.n).toBe(0);
  });

  it("routes OpenAI directly to /responses with Bearer auth and cache details", async () => {
    const e = selfHostedEnv();
    const { owner } = await saveKey(e, {
      provider: "openai",
      model: "gpt-6-luna",
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        expect(String(input)).toBe("https://api.openai.com/v1/responses");
        const h = new Headers(init?.headers);
        expect(h.get("authorization")).toBe(`Bearer ${SECRET_KEY}`);
        expect(init?.redirect).toBe("manual");
        return openaiResponsesText("Hello from OpenAI", {
          input_tokens: 180,
          output_tokens: 22,
          cached_tokens: 100,
        });
      });

    const turn = await runHostedAiTurn({
      env: e,
      user: owner.user,
      caller: reqCaller(owner.user),
      prompt: "say hi",
      entryPoint: "doc_ask",
      now: () => NOW,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(turn.reply).toBe("Hello from OpenAI");
    expect(turn.payer).toBe("byok");
    expect(turn.usage).toEqual({
      inputTokens: 180,
      cachedInputTokens: 100,
      outputTokens: 22,
    });
    expect(turn.accounting.cacheReported).toBe(true);
  });

  it("routes OpenRouter directly to /chat/completions with Bearer auth", async () => {
    const e = selfHostedEnv();
    const { owner } = await saveKey(e, {
      provider: "openrouter",
      model: "anthropic/claude-sonnet-5.6",
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        expect(String(input)).toBe(
          "https://openrouter.ai/api/v1/chat/completions",
        );
        const h = new Headers(init?.headers);
        expect(h.get("authorization")).toBe(`Bearer ${SECRET_KEY}`);
        expect(init?.redirect).toBe("manual");
        return chatCompletionsText("Hello from OpenRouter", {
          prompt_tokens: 140,
          completion_tokens: 18,
          cached_tokens: 40,
        });
      });

    const turn = await runHostedAiTurn({
      env: e,
      user: owner.user,
      caller: reqCaller(owner.user),
      prompt: "say hi",
      entryPoint: "doc_ask",
      now: () => NOW,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(turn.reply).toBe("Hello from OpenRouter");
    expect(turn.usage).toEqual({
      inputTokens: 140,
      cachedInputTokens: 40,
      outputTokens: 18,
    });
    expect(turn.accounting.cacheReported).toBe(true);
  });

  it("routes custom OpenAI-compatible URL and repairs fenced tool JSON args", async () => {
    const e = selfHostedEnv();
    const { owner } = await saveKey(e, {
      provider: "custom",
      endpoint: "https://llm.example.com/v1",
      model: "llama-3.3-70b",
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        expect(String(input)).toBe(
          "https://llm.example.com/v1/chat/completions",
        );
        const h = new Headers(init?.headers);
        expect(h.get("authorization")).toBe(`Bearer ${SECRET_KEY}`);
        expect(init?.redirect).toBe("manual");
        return chatCompletionsText(
          "",
          { prompt_tokens: 90, completion_tokens: 15 },
          [
            {
              id: "call_1",
              name: "list_artifacts",
              arguments: '```json\n{"limit": 5}\n```',
            },
          ],
        );
      });

    const route = await resolveByokRoute(
      e,
      { [AI_BYOK_FLAG]: true } as never,
      NOW,
    );
    expect(route).not.toBeNull();
    const res = await generateStep(e, {
      model: route!.model,
      byok: route!,
      userId: owner.user.id,
      messages: [{ role: "user", content: "list pages" }],
      tools: [
        {
          type: "function",
          function: {
            name: "list_artifacts",
            description: "List pages",
            parameters: {
              type: "object",
              properties: { limit: { type: "number" } },
            },
          },
        },
      ],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(res.toolCalls).toEqual([
      { id: "call_1", name: "list_artifacts", arguments: { limit: 5 } },
    ]);
    expect(res.cacheUnreported).toBe(true);
  });

  it("runs hosted paid workspace BYOK at 0 OA credits without calling credit meter", async () => {
    const e = hostedEnv();
    await withHostedBilling(async () => {
      await setHostedPlan("team", "active");
      const { owner } = await saveKey(e, { provider: "openai" });
      const { meter, reserves, settles } = spyMeter(true);
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        openaiResponsesText("Paid BYOK reply"),
      );

      const turn = await runHostedAiTurn({
        env: e,
        user: owner.user,
        caller: reqCaller(owner.user),
        prompt: "hi",
        entryPoint: "doc_ask",
        meter,
        now: () => NOW,
      });
      expect(turn.reply).toBe("Paid BYOK reply");
      expect(turn.payer).toBe("byok");
      expect(reserves).toHaveLength(0);
      expect(settles).toHaveLength(0);
    });
  });

  it("lifts env.AI gate for libraryAvailability, busCaller, bus_peer, draft and memory-distill", async () => {
    const e = selfHostedEnv();
    const { owner } = await saveKey(e, {
      provider: "openrouter",
      model: "openai/gpt-6-luna",
    });

    // libraryAvailability
    const avail = await libraryAvailability({
      env: e,
      user: owner.user,
      caller: reqCaller(owner.user),
    });
    expect(avail.available).toBe(true);

    // memory-distill on BYOK with zero env.AI
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      chatCompletionsText(
        JSON.stringify({
          memories: [
            {
              title: "Use pnpm",
              summary: "Prefer pnpm over npm",
              body: "Always use pnpm in this repo.",
              scope: "global",
              cadence: "onDemand",
              signals: [1],
            },
          ],
        }),
      ),
    );
    const distilled = await distillMemoryProposals({
      env: e,
      user: owner.user,
      input: {
        version: 1,
        source: "paste",
        text: "Always use pnpm instead of npm in this repo.",
      },
      now: () => NOW,
    });
    expect(distilled.staged).toHaveLength(1);

    // bus_peer turn on BYOK with zero env.AI
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      chatCompletionsText("Peer summary ready"),
    );
    const peerTurn = await runHostedAiTurn({
      env: e,
      user: owner.user,
      caller: reqCaller(owner.user),
      prompt: "peer update",
      entryPoint: "bus_peer",
      maxSteps: 1,
      now: () => NOW,
    });
    expect(peerTurn.reply).toBe("Peer summary ready");
    expect(peerTurn.payer).toBe("byok");

    // draft on BYOK with zero env.AI
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      chatCompletionsText("# Drafted title\n\nBody text."),
    );
    const draft = await runHostedAiDraft({
      env: e,
      user: owner.user,
      caller: reqCaller(owner.user),
      input: { prompt: "Write a short note" },
      now: () => NOW,
    });
    expect(draft.artifact.id).toBeTruthy();
  });
});

describe("plan eligibility downgrade & suspension fail closed", () => {
  it("never executes BYOK for Free or Trial workspace with a stale BYOK row", async () => {
    const e = hostedEnv();
    await withHostedBilling(async () => {
      await setHostedPlan("team", "active");
      const { owner } = await saveKey(e, { provider: "openai" });
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      for (const tier of ["free", "trial"] as const) {
        await setHostedPlan(tier, "active");
        const route = await resolveByokRoute(
          e,
          { [AI_BYOK_FLAG]: true } as never,
          NOW,
        );
        expect(route).toBeNull();
        await expect(
          runHostedAiTurn({
            env: e,
            user: owner.user,
            caller: reqCaller(owner.user),
            prompt: "hi",
            entryPoint: "doc_ask",
            now: () => NOW,
          }),
        ).rejects.toMatchObject({ code: "ai_unavailable" });
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  it("refuses suspended, lapsed, and payment_failed workspaces with a live BYOK row even when env.AI is bound", async () => {
    const { AI, calls } = fakeAiBinding();
    const e = hostedEnv({
      AI,
      FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true,${AI_ASK_RESUME_FLAG}=true,${AI_BYOK_FLAG}=true,memory.enabled=true,folders.enabled=true,onboarding.context_bootstrap=true`,
    });
    await withHostedBilling(async () => {
      await setHostedPlan("team", "active");
      const { owner } = await saveKey(e, {
        provider: "openai",
        fallbackToOaCredits: false,
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const { meter, reserves } = spyMeter(true);

      const inactiveCases: Array<
        [string, BillingTier, BillingStatus, Record<string, unknown>]
      > = [
        ["lapsed", "team", "lapsed", {}],
        ["payment_failed", "team", "past_due", { graceUntil: NOW - 1 }],
        ["suspended", "team", "suspended", {}],
      ];
      for (const [label, tier, status, extra] of inactiveCases) {
        await setHostedPlan(tier, status, extra);
        await expect(
          resolveByokRoute(e, { [AI_BYOK_FLAG]: true } as never, NOW),
          label,
        ).rejects.toMatchObject({ code: "plan_read_only" });
        await expect(
          runHostedAiTurn({
            env: e,
            user: owner.user,
            caller: reqCaller(owner.user),
            prompt: "hi",
            entryPoint: "doc_ask",
            meter,
            now: () => NOW,
          }),
          label,
        ).rejects.toMatchObject({ code: "plan_read_only" });
        await expect(
          distillMemoryProposals({
            env: e,
            user: owner.user,
            input: { version: 1, source: "paste", text: "Always use pnpm." },
            meter,
            now: () => NOW,
          }),
          label,
        ).rejects.toMatchObject({ code: "plan_read_only" });
        const avail = await libraryAvailability({
          env: e,
          user: owner.user,
          caller: reqCaller(owner.user),
        });
        expect(avail.available, label).toBe(false);
        expect(await busCaller(e, owner.user.id), label).toBeNull();
        expect(
          await activeRoleSource(
            e,
            owner.user.id,
            roleSource(1, "page_1", "ns"),
          ),
          label,
        ).toBe(false);

        const page = await publish(
          e,
          owner.user,
          {
            title: `Inactive ${label}`,
            format: "html",
            content: "<p>Hello</p>",
            visibility: "private",
          },
          null,
        );
        const viewer = {
          userId: owner.user.id,
          short: null,
          caller: reqCaller(owner.user),
          moderator: true,
          guest: false,
          capped: false,
        };
        const thread = await addThread(
          e,
          {
            id: page.id,
            format: "html",
            currentVersion: page.version,
          },
          { kind: "user", id: owner.user.id, agent: null, typed: true },
          viewer,
          {
            anchor: { kind: "note" },
            body: "@Assistant help",
            notifyPageAgent: false,
          },
          { moderator: true },
        );
        const answered = await executeAnswer(
          e,
          page.id,
          {
            threadId: thread.id,
            requestId: thread.comments[0]!.id,
            userId: owner.user.id,
            commentId: thread.comments[0]!.id,
            model: "custom-model",
            expiresAt: NOW + 60_000,
            tokensLeft: 10_000,
            microUsdLeft: 0,
          },
          () => ({
            requestId: thread.comments[0]!.id,
            prompt: "help",
            question: "Which?",
            answer: {
              at: new Date(NOW).toISOString(),
              choice: "Yes",
              optionId: "yes",
            },
          }),
          undefined,
          () => NOW,
        );
        expect(answered, label).toBe(false);
        const after = await listThread(
          e,
          page.id,
          viewer,
          thread.id,
          undefined,
          { skipBus: true },
        );
        expect(after.threads[0]!.comments, label).toHaveLength(1);
      }

      // Free, Trial, and unpaid Solo return null (never execute BYOK) even with env.AI bound.
      const unpaidCases: Array<
        [string, BillingTier, BillingStatus, Record<string, unknown>]
      > = [
        ["free", "free", "active", {}],
        ["trial", "trial", "active", { trialEndsAt: NOW + 86_400_000 }],
        [
          "solo_unpaid",
          "solo",
          "active",
          {
            soloTrialEndsAt: NOW + 86_400_000,
            hasCustomer: false,
            soloCheckedOut: false,
          },
        ],
      ];
      for (const [label, tier, status, extra] of unpaidCases) {
        await setHostedPlan(tier, status, extra);
        expect(
          await resolveByokRoute(e, { [AI_BYOK_FLAG]: true } as never, NOW),
          label,
        ).toBeNull();
      }

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
      expect(reserves).toHaveLength(0);
    });
  });
});

describe("revision, tombstone and membership rechecks", () => {
  it("aborts cleanly if key was rotated or removed before provider call", async () => {
    const e = selfHostedEnv();
    const { owner, auth } = await saveKey(e, { provider: "anthropic" });
    const route = await resolveByokRoute(
      e,
      { [AI_BYOK_FLAG]: true } as never,
      NOW,
    );
    expect(route?.revision).toBe(1);

    // Rotate key -> revision becomes 2.
    await save(e, owner, auth, {
      provider: "anthropic",
      model: "claude-opus-5-6",
      apiKey: "sk-new-rotated-secret-value-0000-1111",
      revision: 1,
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(
      assertByokRouteCurrent(e, route!, owner.user.id, NOW),
    ).rejects.toMatchObject({ kind: "credential_changed" });
    await expect(
      generateStep(e, {
        model: route!.model,
        byok: route!,
        userId: owner.user.id,
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toMatchObject({ kind: "credential_changed" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Tombstone -> also refused.
    const route2 = await resolveByokRoute(
      e,
      { [AI_BYOK_FLAG]: true } as never,
      NOW,
    );
    await remove(e, owner, auth, 2);
    await expect(
      assertByokRouteCurrent(e, route2!, owner.user.id, NOW),
    ).rejects.toMatchObject({ kind: "credential_changed" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("aborts cleanly if member was suspended/removed before provider call", async () => {
    const e = selfHostedEnv();
    await saveKey(e, { provider: "anthropic" });
    const member = await person("member");
    const route = await resolveByokRoute(
      e,
      { [AI_BYOK_FLAG]: true } as never,
      NOW,
    );
    await stmt(env.DB, "update users set status = 'suspended' where id = ?1")
      .bind(member.user.id)
      .run();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(
      generateStep(e, {
        model: route!.model,
        byok: route!,
        userId: member.user.id,
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toMatchObject({ kind: "membership_revoked" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("SSRF, redirect blocking & raw key non-leakage", () => {
  it("blocks private/metadata URLs and unexpected paths/origins at request time", async () => {
    const e = selfHostedEnv();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const ssrfFetch = createByokSdkFetch(e, {
      provider: "custom",
      endpoint: "https://169.254.169.254/latest/meta-data",
      apiKey: SECRET_KEY,
    });
    await expect(
      ssrfFetch("https://169.254.169.254/latest/meta-data/chat/completions", {
        method: "POST",
        body: "{}",
      }),
    ).rejects.toMatchObject({ kind: "blocked" });

    const validFetch = createByokSdkFetch(e, {
      provider: "custom",
      endpoint: "https://llm.example.com/v1",
      apiKey: SECRET_KEY,
    });
    await expect(
      validFetch("https://evil.example.com/v1/chat/completions", {
        method: "POST",
        body: "{}",
      }),
    ).rejects.toMatchObject({ kind: "blocked" });
    await expect(
      validFetch("https://llm.example.com/v1/files", {
        method: "POST",
        body: "{}",
      }),
    ).rejects.toMatchObject({ kind: "blocked" });
    await expect(
      validFetch("https://llm.example.com/v1/chat/completions?leak=1", {
        method: "POST",
        body: "{}",
      }),
    ).rejects.toMatchObject({ kind: "blocked" });
    // Cross-provider paths must be blocked per provider.
    const anthropicFetch = createByokSdkFetch(e, {
      provider: "anthropic",
      endpoint: "https://api.anthropic.com/v1",
      apiKey: SECRET_KEY,
    });
    for (const bad of ["/responses", "/chat/completions"]) {
      await expect(
        anthropicFetch(`https://api.anthropic.com/v1${bad}`, {
          method: "POST",
          body: "{}",
        }),
      ).rejects.toMatchObject({ kind: "blocked" });
    }
    const openaiFetch = createByokSdkFetch(e, {
      provider: "openai",
      endpoint: "https://api.openai.com/v1",
      apiKey: SECRET_KEY,
    });
    for (const bad of ["/messages", "/chat/completions"]) {
      await expect(
        openaiFetch(`https://api.openai.com/v1${bad}`, {
          method: "POST",
          body: "{}",
        }),
      ).rejects.toMatchObject({ kind: "blocked" });
    }
    for (const bad of ["/messages", "/responses"]) {
      await expect(
        validFetch(`https://llm.example.com/v1${bad}`, {
          method: "POST",
          body: "{}",
        }),
      ).rejects.toMatchObject({ kind: "blocked" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses 3xx and opaqueredirect responses without following", async () => {
    const e = selfHostedEnv();
    const { owner } = await saveKey(e, {
      provider: "custom",
      endpoint: "https://llm.example.com/v1",
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "https://169.254.169.254/secret" },
      }),
    );
    await expect(
      runHostedAiTurn({
        env: e,
        user: owner.user,
        caller: reqCaller(owner.user),
        prompt: "hi",
        entryPoint: "doc_ask",
        now: () => NOW,
      }),
    ).rejects.toMatchObject({ code: "ssrf_blocked" });
  });

  it("never leaks raw API key or upstream error body on 401/403/429/500", async () => {
    const e = selfHostedEnv();
    const { owner } = await saveKey(e, { provider: "openai" });
    const route = await resolveByokRoute(
      e,
      { [AI_BYOK_FLAG]: true } as never,
      NOW,
    );
    const agent = Object.create(AssistantAgent.prototype) as AssistantAgent;
    Object.assign(agent, { env: e });

    const cases: Array<[number, string, RegExp]> = [
      [401, "invalid_key", /rejected.*admin.*replace/i],
      [403, "invalid_key", /rejected.*admin.*replace/i],
      [402, "payment_required", /out of credit/i],
      [404, "model_not_found", /model was not found/i],
      [429, "rate_limited", /rate limiting/i],
      [500, "provider_error", /had an error/i],
    ];
    for (const [status, expectedKind, expectedMsg] of cases) {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonRes(
          { error: { message: `Echoed key ${SECRET_KEY} from upstream` } },
          status,
        ),
      );
      const outcome = await agent.step({
        model: route!.model,
        byok: route!,
        userId: owner.user.id,
        messages: [{ role: "user", content: "hi" }],
      });
      // Must NOT return silent null!
      expect(outcome).not.toBeNull();
      expect(outcome.ok).toBe(false);
      if (outcome.ok === false) {
        expect(outcome.error.kind).toBe(expectedKind);
        expect(outcome.error.status).toBe(status);
        expect(outcome.error.message).toMatch(expectedMsg);
        expect(outcome.error.message).not.toContain(SECRET_KEY);
        expect(outcome.error.message).not.toContain("Echoed key");
        expect(outcome.error.message).not.toContain("—");
        expect(outcome.error.message).not.toMatch(
          /cloudflare|workers|d1|stripe|durable object/i,
        );
      }
    }
  });

  it("posts sanitized BYOK error message in comment reply job", async () => {
    const e = selfHostedEnv();
    const { owner } = await saveKey(e, { provider: "anthropic" });
    const pub = await publish(
      e,
      owner.user,
      {
        title: "BYOK Test Page",
        format: "markdown",
        content: "Hello",
        visibility: "private",
      },
      null,
    );
    const { addThread, listThread } = await import(
      "../src/services/comments.js"
    );
    const thread = await addThread(
      e,
      {
        id: pub.id,
        title: "BYOK Test Page",
        format: "markdown",
        comments: 1,
        currentVersion: pub.version,
      } as never,
      { kind: "user", id: owner.user.id, agent: null, typed: true },
      {
        userId: owner.user.id,
        short: null,
        guest: false,
        capped: false,
        moderator: true,
        caller: reqCaller(owner.user),
      },
      {
        anchor: { kind: "note" },
        body: "@Assistant hello",
        notifyPageAgent: false,
      },
      { moderator: true },
    );
    const askEnv = selfHostedEnv();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonRes({ error: { message: `bad ${SECRET_KEY}` } }, 401),
    );
    const askRes = await runHostedAiAsk({
      env: askEnv,
      user: owner.user,
      caller: reqCaller(owner.user),
      proof: {
        artifact: {
          id: pub.id,
          title: "BYOK Test Page",
          format: "markdown",
          comments: 1,
          currentVersion: pub.version,
        },
        level: "owner",
        sealed: false,
      } as never,
      input: { prompt: "hello", threadId: thread.id },
      now: () => NOW,
    }).catch((err: unknown) => err);
    expect(askRes).toBeInstanceOf(ApiError);
    expect((askRes as ApiError).message).not.toContain(SECRET_KEY);
    expect((askRes as ApiError).message).toMatch(/replace it in Settings/i);

    // Comment reply job posts sanitized message instead of generic unavailable text.
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonRes({ error: { message: `bad ${SECRET_KEY}` } }, 401),
    );
    const posted = await executeHostedAiCommentReplyJob({
      env: askEnv,
      artifactId: pub.id,
      threadId: thread.id,
      userId: owner.user.id,
      prompt: "@Assistant hello",
      now: () => NOW,
    });
    expect(posted).toBe(true);
    const after = await listThread(
      e,
      pub.id,
      {
        userId: owner.user.id,
        short: null,
        guest: false,
        capped: false,
        moderator: true,
        caller: reqCaller(owner.user),
      },
      thread.id,
      undefined,
      { skipBus: true },
    );
    const lastReply = after.threads[0]!.comments.at(-1)!.body;
    expect(lastReply).toMatch(/replace it in Settings/i);
    expect(lastReply).not.toContain(SECRET_KEY);
  });
});

describe("concurrency limits on BYOK turns at 0 OA credits", () => {
  it("enforces 3 concurrent turns per user across ai_turn_admissions", async () => {
    const e = selfHostedEnv();
    const { owner } = await saveKey(e, { provider: "openai" });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = `adm_fill_${newId()}`;
      ids.push(id);
      await env.DB.prepare(
        "insert into ai_turn_admissions (id, scope_id, user_id, created_at, expires_at) values (?1, 'workspace', ?2, ?3, ?4)",
      )
        .bind(id, owner.user.id, NOW, NOW + 60_000)
        .run();
    }
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(
      runHostedAiTurn({
        env: e,
        user: owner.user,
        caller: reqCaller(owner.user),
        prompt: "4th turn",
        entryPoint: "doc_ask",
        now: () => NOW,
      }),
    ).rejects.toMatchObject({ code: "rate_limited" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Freeing one slot allows the turn through.
    await endTurn(e, ids[0]!, NOW);
    fetchSpy.mockResolvedValueOnce(openaiResponsesText("Slot freed reply"));
    const turn = await runHostedAiTurn({
      env: e,
      user: owner.user,
      caller: reqCaller(owner.user),
      prompt: "retry turn",
      entryPoint: "doc_ask",
      now: () => NOW,
    });
    expect(turn.reply).toBe("Slot freed reply");
  });
});

describe("opt-in OA credit fallback (fallbackToOaCredits)", () => {
  it("fails closed on 429/500 when fallbackToOaCredits is false", async () => {
    const { AI, calls } = fakeAiBinding();
    const e = hostedEnv({ AI });
    await withHostedBilling(async () => {
      await setHostedPlan("team", "active");
      const { owner } = await saveKey(e, {
        provider: "anthropic",
        fallbackToOaCredits: false,
      });
      const { meter, reserves, settles } = spyMeter(true);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonRes({ error: "rate limited" }, 429),
      );
      await expect(
        runHostedAiTurn({
          env: e,
          user: owner.user,
          caller: reqCaller(owner.user),
          prompt: "hi",
          entryPoint: "doc_ask",
          meter,
          now: () => NOW,
        }),
      ).rejects.toMatchObject({ code: "rate_limited" });
      expect(calls).toHaveLength(0);
      expect(reserves).toHaveLength(0);
      expect(settles).toHaveLength(0);
    });
  });

  it("falls back to OA credits on 429 and 503 with payer attribution when opted in", async () => {
    const { AI, calls } = fakeAiBinding("Fallback worked", {
      in: 100,
      out: 20,
    });
    const e = hostedEnv({ AI });
    await withHostedBilling(async () => {
      await setHostedPlan("team", "active");
      const { owner } = await saveKey(e, {
        provider: "openai",
        fallbackToOaCredits: true,
      });
      const { meter, reserves, settles } = spyMeter(true);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonRes({ error: "too many requests" }, 429),
      );
      const turn = await runHostedAiTurn({
        env: e,
        user: owner.user,
        caller: reqCaller(owner.user),
        prompt: "hi",
        entryPoint: "doc_ask",
        meter,
        now: () => NOW,
      });
      expect(turn.reply).toBe("Fallback worked");
      expect(turn.payer).toBe("oa_fallback");
      expect(turn.model).toBe(HOSTED_AI_DEFAULT_MODEL);
      expect(calls).toHaveLength(1);
      expect(reserves).toHaveLength(1);
      expect(settles).toHaveLength(1);
      expect(settles[0]!.usage).toEqual({
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 20,
      });
      expect(settles[0]!.metadata).toMatchObject({
        payer: "oa_fallback",
        byokProvider: "openai",
        byokRevision: 1,
        byokErrorKind: "rate_limited",
        byokStatus: 429,
      });
      // BYOK admission slot released before OA reserve.
      const active = await env.DB.prepare(
        "select count(*) as n from ai_turn_admissions where ended_at is null",
      ).first<{ n: number }>();
      expect(active?.n).toBe(0);
    });
  });

  it("never charges OA credits for earlier BYOK steps on a mid-turn fallback", async () => {
    const { AI } = fakeAiBinding("Completed after fallback", {
      in: 75,
      out: 15,
    });
    const e = hostedEnv({ AI });
    await withHostedBilling(async () => {
      await setHostedPlan("team", "active");
      const { owner } = await saveKey(e, {
        provider: "openrouter",
        model: "openai/gpt-6-luna",
        fallbackToOaCredits: true,
      });
      const { meter, settles } = spyMeter(true);
      vi.spyOn(globalThis, "fetch")
        // Step 1 on BYOK: calls a tool, consumes 500 input / 40 output tokens.
        .mockResolvedValueOnce(
          chatCompletionsText(
            "",
            { prompt_tokens: 500, completion_tokens: 40 },
            [{ id: "c1", name: "list_artifacts", arguments: "{}" }],
          ),
        )
        // Step 2 on BYOK: 503 outage -> triggers OA fallback.
        .mockResolvedValueOnce(jsonRes({ error: "down" }, 503));

      const turn = await runHostedAiTurn({
        env: e,
        user: owner.user,
        caller: reqCaller(owner.user),
        prompt: "list my pages",
        entryPoint: "doc_ask",
        meter,
        now: () => NOW,
      });
      expect(turn.reply).toBe("Completed after fallback");
      expect(turn.payer).toBe("oa_fallback");
      // Total reported usage includes both BYOK + OA steps.
      expect(turn.usage).toEqual({
        inputTokens: 575,
        cachedInputTokens: 0,
        outputTokens: 55,
      });
      // OA settlement ONLY bills the OA fallback step (75/15), NEVER the 500/40 BYOK step!
      expect(settles[0]!.usage).toEqual({
        inputTokens: 75,
        cachedInputTokens: 0,
        outputTokens: 15,
      });
      expect(settles[0]!.metadata).toMatchObject({
        payer: "oa_fallback",
        byokProvider: "openrouter",
        byokErrorKind: "provider_error",
        byokStatus: 503,
      });
    });
  });

  it("NEVER falls back on 401/403 invalid key, 400 bad request, or 302 redirect even when opted in", async () => {
    const { AI, calls } = fakeAiBinding();
    const e = hostedEnv({ AI });
    await withHostedBilling(async () => {
      await setHostedPlan("team", "active");
      const { owner } = await saveKey(e, {
        provider: "anthropic",
        fallbackToOaCredits: true,
      });
      const { meter, reserves } = spyMeter(true);

      for (const res of [
        jsonRes({ error: "bad key" }, 401),
        jsonRes({ error: "forbidden" }, 403),
        jsonRes({ error: "bad request" }, 400),
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.com" },
        }),
      ]) {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(res);
        await expect(
          runHostedAiTurn({
            env: e,
            user: owner.user,
            caller: reqCaller(owner.user),
            prompt: "hi",
            entryPoint: "doc_ask",
            meter,
            now: () => NOW,
          }),
        ).rejects.toBeInstanceOf(ApiError);
      }
      expect(calls).toHaveLength(0);
      expect(reserves).toHaveLength(0);
    });
  });

  it("NEVER falls back on self-hosted without OA credits configured", async () => {
    const { AI, calls } = fakeAiBinding();
    const e = selfHostedEnv({ AI });
    const { owner } = await saveKey(e, {
      provider: "anthropic",
      fallbackToOaCredits: true,
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonRes({ error: "down" }, 503),
    );
    await expect(
      runHostedAiTurn({
        env: e,
        user: owner.user,
        caller: reqCaller(owner.user),
        prompt: "hi",
        entryPoint: "doc_ask",
        now: () => NOW,
      }),
    ).rejects.toMatchObject({ code: "ai_unavailable" });
    expect(calls).toHaveLength(0);
  });

  it("supports opt-in fallback in memory-distill", async () => {
    const { AI } = fakeAiBinding(
      JSON.stringify({
        memories: [
          {
            title: "Use pnpm",
            summary: "Prefer pnpm",
            body: "Use pnpm here.",
            scope: "global",
            cadence: "onDemand",
            signals: [1],
          },
        ],
      }),
    );
    const e = hostedEnv({ AI });
    await withHostedBilling(async () => {
      await setHostedPlan("team", "active");
      const { owner } = await saveKey(e, {
        provider: "openai",
        fallbackToOaCredits: true,
      });
      const { meter, reserves, settles } = spyMeter(true);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonRes({ error: "overloaded" }, 503),
      );
      const out = await distillMemoryProposals({
        env: e,
        user: owner.user,
        input: { version: 1, source: "paste", text: "Always use pnpm here." },
        meter,
        now: () => NOW,
      });
      expect(out.staged).toHaveLength(1);
      expect(reserves).toHaveLength(1);
      expect(settles).toHaveLength(1);
      expect(settles[0]!.metadata).toMatchObject({
        payer: "oa_fallback",
        byokProvider: "openai",
        byokErrorKind: "provider_error",
        byokStatus: 503,
      });
    });
  });
});

describe("vision capability & safe defaults", () => {
  it("gives conservative context/output budgets and disables vision on custom models", async () => {
    expect(
      byokModelLimits({ provider: "custom", model: "my-local-model" }),
    ).toEqual({
      vision: false,
      provider: "custom",
      contextTokens: 128_000,
      outputTokens: 16_384,
    });
    expect(
      byokModelLimits({ provider: "anthropic", model: "claude-opus-5-6" })
        .vision,
    ).toBe(true);
    expect(
      byokErrorCanFallback(new ByokTransportError("rate_limited", 429)),
    ).toBe(true);
    expect(
      byokErrorCanFallback(new ByokTransportError("provider_error", 503)),
    ).toBe(true);
    expect(byokErrorCanFallback(new ByokTransportError("timeout", 504))).toBe(
      true,
    );
    expect(
      byokErrorCanFallback(new ByokTransportError("invalid_key", 401)),
    ).toBe(false);
    expect(byokErrorCanFallback(new ByokTransportError("blocked"))).toBe(false);
    expect(
      byokErrorToApiError(new ByokTransportError("invalid_key", 401)).code,
    ).toBe("ai_unavailable");

    const images = new TurnImages("my-local-model", false);
    const skipped = await images.attach(
      "test",
      "image/png",
      4,
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array([1, 2, 3, 4]));
          c.close();
        },
      }),
      async () => {},
    );
    expect(skipped.attached).toBe(false);
    if (!skipped.attached) {
      expect(skipped.reason).toBe("This model cannot view images.");
    }
  });
});

describe("R1 coverage: self-hosted unconfigured, mid-turn revocation/rotation, attribution, executeAnswer", () => {
  it("fails closed on self-hosted with ai.byok ON when no BYOK key and no env.AI exist", async () => {
    const e = selfHostedEnv({ AI: undefined });
    const owner = await person("owner");
    const avail = await libraryAvailability({
      env: e,
      user: owner.user,
      caller: reqCaller(owner.user),
    });
    expect(avail.available).toBe(false);
    expect(await busCaller(e, owner.user.id)).toBeNull();
    await expect(
      runHostedAiTurn({
        env: e,
        user: owner.user,
        caller: reqCaller(owner.user),
        prompt: "hi",
        entryPoint: "doc_ask",
        now: () => NOW,
      }),
    ).rejects.toMatchObject({ code: "ai_unavailable" });
  });

  it("aborts multi-step BYOK turn on mid-turn key rotation or member revocation, releases admission slot, logs telemetry, and never falls back", async () => {
    for (const mode of ["rotation", "revocation"] as const) {
      await clearByok();
      await clearBilling();
      billingFake = fakeBilling();
      const { AI, calls } = fakeAiBinding();
      const e = hostedEnv({ AI });
      await withHostedBilling(async () => {
        await setHostedPlan("team", "active");
        const { owner } = await saveKey(e, {
          provider: "custom",
          endpoint: "https://llm.example.com/v1",
          model: "my-custom-model",
          fallbackToOaCredits: true,
        });
        const page = await publish(
          e,
          owner.user,
          {
            title: `Mid-turn ${mode}`,
            format: "html",
            content: "<p>Hello</p>",
            visibility: "private",
          },
          null,
        );
        const { meter, reserves } = spyMeter(true);
        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

        let stepNum = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
          stepNum += 1;
          if (stepNum === 1) {
            if (mode === "rotation") {
              await stmt(
                env.DB,
                "update ai_byok_credentials set revision = revision + 1 where scope_owner = 'workspace'",
              ).run();
            } else {
              await stmt(
                env.DB,
                "update users set status = 'suspended' where id = ?1",
              )
                .bind(owner.user.id)
                .run();
            }
            return chatCompletionsText(
              "",
              { prompt_tokens: 90, completion_tokens: 15, cached_tokens: 10 },
              [
                {
                  id: "tc_read_1",
                  name: "get_artifact",
                  arguments: JSON.stringify({ id: page.id }),
                },
              ],
            );
          }
          throw new Error("should not reach step 2 fetch");
        });

        const err = await runHostedAiTurn({
          env: e,
          user: owner.user,
          caller: reqCaller(owner.user),
          prompt: "Inspect the page",
          entryPoint: "doc_ask",
          artifactId: page.id,
          meter,
          now: () => NOW,
        }).catch((x: unknown) => x);

        expect(err, mode).toBeInstanceOf(ApiError);
        expect((err as ApiError).code, mode).toBe(
          mode === "rotation" ? "ai_unavailable" : "forbidden",
        );
        expect(calls, mode).toHaveLength(0);
        expect(reserves, mode).toHaveLength(0);

        const activeSlots = await stmt(
          env.DB,
          "select count(*) as n from ai_turn_admissions where ended_at is null",
        ).first<{ n: number }>();
        expect(activeSlots?.n ?? 0, mode).toBe(0);

        const usageLogs = logSpy.mock.calls
          .map((c) => String(c[0]))
          .filter((s) => s.includes("byok_turn_usage"));
        expect(usageLogs.length, mode).toBe(1);
        expect(usageLogs[0], mode).toContain('"inputTokens":90');
        expect(usageLogs[0], mode).toContain('"stoppedReason":"unavailable"');
        logSpy.mockRestore();
      });
    }
  });

  it("refreshes ctx.agent attribution on tool writes after mid-turn OA fallback", async () => {
    const { AI } = fakeAiBinding();
    const e = hostedEnv({ AI });
    await withHostedBilling(async () => {
      await setHostedPlan("team", "active");
      const { owner } = await saveKey(e, {
        provider: "custom",
        endpoint: "https://llm.example.com/v1",
        model: "my-custom-model",
        fallbackToOaCredits: true,
      });
      const page = await publish(
        e,
        owner.user,
        {
          title: "Attribution fallback",
          format: "html",
          content: "<p>Hello</p>",
          visibility: "private",
        },
        null,
      );
      const viewer = {
        userId: owner.user.id,
        short: null,
        caller: reqCaller(owner.user),
        moderator: true,
        guest: false,
        capped: false,
      };
      const thread = await addThread(
        e,
        { id: page.id, format: "html", currentVersion: page.version },
        { kind: "user", id: owner.user.id, agent: null, typed: true },
        viewer,
        {
          anchor: { kind: "note" },
          body: "@Assistant add a comment",
          notifyPageAgent: false,
        },
        { moderator: true },
      );
      let aiStep = 0;
      const fallbackAi = {
        async run() {
          aiStep += 1;
          if (aiStep === 1) {
            return {
              choices: [
                {
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "tc_comment",
                        type: "function",
                        function: {
                          name: "add_comment",
                          arguments: JSON.stringify({
                            id: page.id,
                            threadId: thread.id,
                            body: "Fallback reply",
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 40, completion_tokens: 10 },
            };
          }
          return {
            choices: [
              {
                message: { role: "assistant", content: "Done." },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 5 },
          };
        },
      } as unknown as Ai;
      const eWithAi = { ...e, AI: fallbackAi };
      const { meter } = spyMeter(true);
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonRes({ error: "overloaded" }, 503),
      );
      const turn = await runHostedAiTurn({
        env: eWithAi,
        user: owner.user,
        caller: reqCaller(owner.user),
        prompt: "add a comment",
        entryPoint: "doc_ask",
        artifactId: page.id,
        threadId: thread.id,
        meter,
        now: () => NOW,
      });
      expect(turn.payer).toBe("oa_fallback");
      expect(turn.model).toBe(HOSTED_AI_DEFAULT_MODEL);
      const after = await listThread(e, page.id, viewer, thread.id, undefined, {
        skipBus: true,
      });
      const reply = after.threads[0]!.comments[1]!;
      expect(reply.author.model).toBe(HOSTED_AI_DEFAULT_MODEL);
      expect(reply.author.hosted).toBe(true);
    });
  });

  it("executeAnswer supports non-catalog BYOK models, sanitizes errors, logs telemetry, supports opt-in OA fallback, and avoids duplicate post on ContinuationLimit", async () => {
    const e = hostedEnv({
      FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true,${AI_ASK_RESUME_FLAG}=true,${AI_BYOK_FLAG}=true,ai.connectors=false`,
    });
    await withHostedBilling(async () => {
      await setHostedPlan("team", "active");
      const { owner } = await saveKey(e, {
        provider: "custom",
        endpoint: "https://llm.example.com/v1",
        model: "my-non-catalog-model",
        fallbackToOaCredits: false,
      });
      const viewer = {
        userId: owner.user.id,
        short: null,
        caller: reqCaller(owner.user),
        moderator: true,
        guest: false,
        capped: false,
      };
      const makeThread = async (title: string) => {
        const page = await publish(
          e,
          owner.user,
          {
            title,
            format: "html",
            content: "<p>Hello</p>",
            visibility: "private",
          },
          null,
        );
        const thread = await addThread(
          e,
          { id: page.id, format: "html", currentVersion: page.version },
          { kind: "user", id: owner.user.id, agent: null, typed: true },
          viewer,
          {
            anchor: { kind: "note" },
            body: "Which option?",
            notifyPageAgent: false,
          },
          { moderator: true },
        );
        return { page, thread };
      };
      const liveFor = (requestId: string) => () => ({
        requestId,
        prompt: "Which option?",
        question: "Pick one",
        answer: {
          at: new Date(NOW).toISOString(),
          choice: "Option A",
          optionId: "a",
        },
      });
      const readComments = async (
        targetEnv: Env,
        pageId: string,
        tid: string,
      ) =>
        (
          await listThread(targetEnv, pageId, viewer, tid, undefined, {
            skipBus: true,
          })
        ).threads[0]!.comments;

      // 1) Happy path with non-catalog model + telemetry + activeModel stamp
      const t1 = await makeThread("Answer BYOK ok");
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        chatCompletionsText("Continuing with Option A.", {
          prompt_tokens: 77,
          completion_tokens: 12,
          cached_tokens: 7,
        }),
      );
      const ok1 = await executeAnswer(
        e,
        t1.page.id,
        {
          threadId: t1.thread.id,
          requestId: t1.thread.comments[0]!.id,
          userId: owner.user.id,
          commentId: t1.thread.comments[0]!.id,
          model: "my-non-catalog-model",
          expiresAt: NOW + 60_000,
          tokensLeft: 10_000,
          microUsdLeft: 0,
        },
        liveFor(t1.thread.comments[0]!.id),
        undefined,
        () => NOW,
      );
      expect(ok1).toBe(true);
      const c1 = (await readComments(e, t1.page.id, t1.thread.id))[1]!;
      expect(c1.body).toBe("Continuing with Option A.");
      expect(c1.author.model).toBe("my-non-catalog-model");
      const usageLogs = logSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((s) => s.includes("byok_turn_usage"));
      expect(usageLogs).toHaveLength(1);
      expect(usageLogs[0]).toContain('"entryPoint":"ask_answer"');
      expect(usageLogs[0]).toContain('"inputTokens":77');
      logSpy.mockRestore();

      // 2) Sanitized error (no raw upstream secret leaked)
      const t2 = await makeThread("Answer BYOK err");
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonRes({ error: `bad key ${SECRET_KEY} secret-upstream-detail` }, 401),
      );
      const ok2 = await executeAnswer(
        e,
        t2.page.id,
        {
          threadId: t2.thread.id,
          requestId: t2.thread.comments[0]!.id,
          userId: owner.user.id,
          commentId: t2.thread.comments[0]!.id,
          model: "my-non-catalog-model",
          expiresAt: NOW + 60_000,
          tokensLeft: 10_000,
          microUsdLeft: 0,
        },
        liveFor(t2.thread.comments[0]!.id),
        undefined,
        () => NOW,
      );
      expect(ok2).toBe(true);
      const c2 = (await readComments(e, t2.page.id, t2.thread.id))[1]!;
      expect(c2.body).not.toContain(SECRET_KEY);
      expect(c2.body).not.toContain("secret-upstream-detail");
      expect(c2.body).toContain("rejected");

      // 3) Opt-in OA fallback on transient 503 uses HOSTED_AI_DEFAULT_MODEL
      const { AI, calls } = fakeAiBinding("Recovered on OA fallback.");
      const eFb = hostedEnv({
        AI,
        FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true,${AI_ASK_RESUME_FLAG}=true,${AI_BYOK_FLAG}=true,ai.connectors=false`,
      });
      await clearByok();
      await saveKey(eFb, {
        provider: "custom",
        endpoint: "https://llm.example.com/v1",
        model: "my-non-catalog-model",
        fallbackToOaCredits: true,
      });
      const t3 = await makeThread("Answer BYOK fallback");
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonRes({ error: "overloaded" }, 503),
      );
      const ok3 = await executeAnswer(
        eFb,
        t3.page.id,
        {
          threadId: t3.thread.id,
          requestId: t3.thread.comments[0]!.id,
          userId: owner.user.id,
          commentId: t3.thread.comments[0]!.id,
          model: "my-non-catalog-model",
          expiresAt: NOW + 60_000,
          tokensLeft: 10_000,
          microUsdLeft: 500_000,
        },
        liveFor(t3.thread.comments[0]!.id),
        undefined,
        () => NOW,
      );
      expect(ok3).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.model).toBe(HOSTED_AI_DEFAULT_MODEL);
      const c3 = (await readComments(eFb, t3.page.id, t3.thread.id))[1]!;
      expect(c3.body).toBe("Recovered on OA fallback.");
      expect(c3.author.model).toBe(HOSTED_AI_DEFAULT_MODEL);

      // 4) ContinuationLimit during fallback returns true without posting duplicate expired reply
      const eLimit = hostedEnv({
        AI,
        FLAG_OVERRIDES: `${HOSTED_AI_FLAG}=true,${AI_ASK_RESUME_FLAG}=true,${AI_BYOK_FLAG}=true,ai.connectors=false,ai.member_credits=true`,
      });
      await env.DB.prepare("update users set last_seen_at=? where id=?")
        .bind(NOW, owner.user.id)
        .run();
      const realMeter = createHostedAiMeter(eLimit);
      const hold = await realMeter.reserveTurn({
        userId: owner.user.id,
        tierOverride: "team",
        seatCountOverride: 2,
        estimatedMicroUsd: 2_000_000,
        now: NOW,
      });
      const t4 = await makeThread("Answer BYOK continuation limit");
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonRes({ error: "overloaded" }, 503),
      );
      const ok4 = await executeAnswer(
        eLimit,
        t4.page.id,
        {
          threadId: t4.thread.id,
          requestId: t4.thread.comments[0]!.id,
          userId: owner.user.id,
          commentId: t4.thread.comments[0]!.id,
          model: "my-non-catalog-model",
          expiresAt: NOW + 60_000,
          tokensLeft: 10_000,
          microUsdLeft: 500_000,
        },
        liveFor(t4.thread.comments[0]!.id),
        undefined,
        () => NOW,
      );
      await realMeter.releaseTurn(hold.reservationId, NOW);
      expect(ok4).toBe(true);
      const t4Comments = await readComments(eLimit, t4.page.id, t4.thread.id);
      // Only the original root comment should exist — no duplicate "Answer saved..." post!
      expect(t4Comments).toHaveLength(1);
    });
  });

  describe("Option (B) public BYOK summary & turn payer/fallbackReason metadata (#5711)", () => {
    it("libraryAvailability omits byok with 0 DB reads when flag off, exposes strictly {provider,model} when active, and returns null/fails closed on tombstoned, ineligible, and plan_inactive", async () => {
      // 1) Active self-hosted BYOK -> strictly { provider, model } (no endpoint, keyLast4, or apiKey)
      const e = selfHostedEnv();
      const { owner, auth } = await saveKey(e, {
        provider: "custom",
        endpoint: "https://llm.example.com/v1",
        model: "my-non-catalog-model",
      });
      const activeAvail = await libraryAvailability({
        env: e,
        user: owner.user,
        caller: reqCaller(owner.user),
      });
      expect(activeAvail.available).toBe(true);
      expect(activeAvail.byok).toEqual({
        provider: "custom",
        model: "my-non-catalog-model",
      });
      expect(Object.keys(activeAvail.byok ?? {}).sort()).toEqual([
        "model",
        "provider",
      ]);

      // 2) Flag off -> byok key omitted completely + zero D1 reads to ai_byok_credentials
      const offEnv = selfHostedEnv({
        FLAG_OVERRIDES: "agents.hosted_ai=true,ai.byok=false",
      });
      const prepareSpy = vi.spyOn(offEnv.DB, "prepare");
      const offAvail = await libraryAvailability({
        env: offEnv,
        user: owner.user,
        caller: reqCaller(owner.user),
      });
      expect("byok" in offAvail).toBe(false);
      expect(
        prepareSpy.mock.calls.filter(([sql]) =>
          String(sql).includes("ai_byok_credentials"),
        ),
      ).toHaveLength(0);
      prepareSpy.mockRestore();

      // 3) Tombstoned (removed) key -> byok: null
      await remove(e, owner, auth, 1);
      const removedAvail = await libraryAvailability({
        env: e,
        user: owner.user,
        caller: reqCaller(owner.user),
      });
      expect(removedAvail.byok).toBeNull();

      // 4) Hosted ineligible (free plan, needs_paid_plan) -> byok: null
      await clearByok();
      await withHostedBilling(async () => {
        const hTeam = hostedEnv();
        const { owner: hOwner } = await saveKey(hTeam, {
          provider: "anthropic",
          model: "claude-sonnet-5-6",
        });
        await setHostedPlan("free", "active");
        const freeAvail = await libraryAvailability({
          env: hTeam,
          user: hOwner.user,
          caller: reqCaller(hOwner.user),
        });
        expect(freeAvail.byok).toBeNull();

        // 5) Hosted plan_inactive (suspended with live key) -> byok: null and available: false (fail closed)
        await setHostedPlan("team", "suspended");
        const inactiveAvail = await libraryAvailability({
          env: hTeam,
          user: hOwner.user,
          caller: reqCaller(hOwner.user),
        });
        expect(inactiveAvail.byok).toBeNull();
        expect(inactiveAvail.available).toBe(false);
      });
    });

    it("runLibraryAsk and runHostedAiAsk return payer and fallbackReason metadata", async () => {
      await withHostedBilling(async () => {
        await setHostedPlan("team", "active");
        const { AI } = fakeAiBinding("Fallback reply.");
        const e = hostedEnv({ AI });
        const { owner } = await saveKey(e, {
          provider: "anthropic",
          model: "claude-sonnet-5-6",
          fallbackToOaCredits: true,
        });
        const caller = reqCaller(owner.user);
        const pub = await publish(
          e,
          owner.user,
          {
            title: "Option B Test Page",
            format: "markdown",
            content: "# Hello\nBody text",
            visibility: "private",
          },
          null,
        );
        const proof = {
          artifact: {
            id: pub.id,
            title: "Option B Test Page",
            format: "markdown",
            comments: 1,
            currentVersion: pub.version,
          },
          level: "owner",
          sealed: false,
        } as never;

        // Direct BYOK turn -> payer: "byok", no fallbackReason
        const meterDirect = spyMeter(true);
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          anthropicText("Direct BYOK library reply."),
        );
        const libDirect = await runLibraryAsk({
          env: e,
          user: owner.user,
          caller,
          input: { prompt: "Summarize" },
          meter: meterDirect.meter,
          now: () => NOW,
        });
        expect(libDirect.payer).toBe("byok");
        expect(libDirect.fallbackReason).toBeUndefined();
        expect(meterDirect.reserves).toHaveLength(0);

        // Fallback on 429 -> payer: "oa_fallback", fallbackReason: "rate_limited"
        const meterLibFb = spyMeter(true);
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          jsonRes({ error: { message: "rate limit" } }, 429),
        );
        const libFb = await runLibraryAsk({
          env: e,
          user: owner.user,
          caller,
          input: { prompt: "Summarize again" },
          meter: meterLibFb.meter,
          now: () => NOW,
        });
        expect(libFb.payer).toBe("oa_fallback");
        expect(libFb.fallbackReason).toBe("rate_limited");
        expect(meterLibFb.reserves).toHaveLength(1);

        // runHostedAiAsk direct BYOK turn -> payer: "byok", no fallbackReason
        const meterAskDirect = spyMeter(true);
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          anthropicText("Direct BYOK ask reply."),
        );
        const askDirect = await runHostedAiAsk({
          env: e,
          user: owner.user,
          caller,
          proof,
          input: { prompt: "Hello" },
          meter: meterAskDirect.meter,
          now: () => NOW,
        });
        expect(askDirect.payer).toBe("byok");
        expect(askDirect.fallbackReason).toBeUndefined();

        // runHostedAiAsk fallback on 503 -> payer: "oa_fallback", fallbackReason: "provider_error"
        const meterAskFb = spyMeter(true);
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          jsonRes({ error: { message: "overloaded" } }, 503),
        );
        const askFb = await runHostedAiAsk({
          env: e,
          user: owner.user,
          caller,
          proof,
          input: { prompt: "Hello again" },
          meter: meterAskFb.meter,
          now: () => NOW,
        });
        expect(askFb.payer).toBe("oa_fallback");
        expect(askFb.fallbackReason).toBe("provider_error");
      });
    });
  });
});
