import { env } from "cloudflare:workers";
import {
  HOSTED_AI_DEFAULT_MODEL,
  type HostedAiModel,
  type Member,
  newId,
} from "@oa/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AssistantAgent } from "../src/ai/assistant-agent.js";
import { createHostedAiMeter } from "../src/ai/credits.js";
import { type HostedAiTurnOptions, runHostedAiTurn } from "../src/ai/loop.js";
import type {
  HostedAiMeter,
  HostedAiMeterSettleInput,
} from "../src/ai/meter-types.js";
import { generateStep } from "../src/ai/provider.js";
import type { WorkersAiChatInput } from "../src/ai/workers-ai.js";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

type Usage = Record<string, unknown> | undefined;
let user: Member;
beforeAll(async () => {
  const { userId } = await login(
    `acct-${newId().toLowerCase()}@x.com`,
    "owner",
  );
  user = (await getUser(env, userId)) as Member;
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Calls a read-only tool until its usage list runs out, then replies. */
function scripted(usages: Usage[], after: Usage = usages.at(-1)) {
  const inputs: { messages: unknown[]; tools?: unknown[] }[] = [];
  const AI = {
    async run(_model: string, input: { messages: unknown[] }) {
      const i = inputs.push(structuredClone(input)) - 1;
      const usage = i < usages.length ? usages[i] : after;
      return {
        choices: [
          i < usages.length
            ? {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: `call_${i}`,
                      type: "function",
                      function: { name: "list_artifacts", arguments: "{}" },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              }
            : { message: { content: "All done." }, finish_reason: "stop" },
        ],
        ...(usage ? { usage } : {}),
      };
    },
  } as unknown as Ai;
  return { AI, inputs };
}

function stubMeter(over: Partial<HostedAiMeter> = {}) {
  const settled: HostedAiMeterSettleInput[] = [];
  const releaseTurn = vi.fn(async () => {});
  const meter: HostedAiMeter = {
    reserveTurn: async () => ({
      allowed: true,
      reservationId: "hold",
      reservedMicroUsd: 5_000,
    }),
    settleTurn: async (input) => {
      settled.push(input);
      return { chargedMicroUsd: 7, shortfallMicroUsd: 0, duplicate: false };
    },
    releaseTurn,
    ...over,
  };
  return { meter, settled, releaseTurn };
}

type Path = "direct" | "sdk";
/** The sdk path crosses the real provider adapter, as in production. */
function turn(
  AI: Ai,
  opts: Partial<HostedAiTurnOptions> & {
    hosted?: boolean;
    path?: Path;
    AI_GATEWAY_ID?: string;
  } = {},
) {
  const { hosted = false, path = "direct", AI_GATEWAY_ID, ...rest } = opts;
  const local = {
    ...env,
    AI,
    AI_GATEWAY_ID,
    HOSTED: hosted ? "1" : undefined,
    FLAG_OVERRIDES: `agents.hosted_ai=true,ai.connectors=${path === "sdk"}`,
  } as Env;
  if (path === "sdk")
    vi.spyOn(AssistantAgent.prototype, "step").mockImplementation((input) =>
      generateStep(local, input),
    );
  return runHostedAiTurn({
    env: local,
    user,
    caller: mintRequestCaller(callerOf(user)),
    prompt: "Tidy my pages",
    entryPoint: "doc_ask",
    skipRateLimit: true,
    ...(hosted ? { meter: stubMeter().meter } : {}),
    ...rest,
  });
}

// The plan's example: 8 growing prompts, 252k input and 8k output in total.
const prompts = [14, 19, 24, 29, 34, 39, 44, 49].map((k) => k * 1_000);
const growing = (cache: "hot" | "cold" | "absent"): Usage[] =>
  prompts.map((prompt_tokens, i) => ({
    prompt_tokens,
    completion_tokens: 1_000,
    ...(cache === "absent"
      ? {}
      : {
          prompt_tokens_details: {
            cached_tokens: cache === "hot" ? (prompts[i - 1] ?? 0) : 0,
          },
        }),
  }));
const reply = {
  prompt_tokens: 50_000,
  completion_tokens: 100,
  prompt_tokens_details: { cached_tokens: 49_000 },
};

describe.each([
  { hosted: false, path: "direct" as const },
  { hosted: false, path: "sdk" as const },
  { hosted: true, path: "direct" as const },
  { hosted: true, path: "sdk" as const },
])("work budget with hosted=$hosted on the $path path", (mode) => {
  it("finishes a turn whose repeated prompt came from cache", async () => {
    const { AI, inputs } = scripted(growing("hot"), reply);
    const { meter, settled } = stubMeter();
    const res = await turn(AI, { ...mode, ...(mode.hosted ? { meter } : {}) });
    expect(res).toMatchObject({ stoppedReason: "completed", steps: 9 });
    expect(res.reply).toBe("All done.");
    // Raw counters stay whole. Only the confirmed reads leave the work total.
    const usage = {
      inputTokens: 302_000,
      cachedInputTokens: 252_000,
      outputTokens: 8_100,
    };
    expect(res.usage).toEqual(usage);
    expect(res.accounting).toEqual({
      workTokens: 58_100,
      estimatedTokens: 0,
      cacheReported: true,
    });
    expect(settled.map((s) => s.usage)).toEqual(mode.hosted ? [usage] : []);
    expect(res.settlement?.chargedMicroUsd).toBe(mode.hosted ? 7 : undefined);
    // Each request extends the one before it, so the cached prefix survives.
    for (let i = 1; i < inputs.length; i++)
      expect(
        inputs[i].messages.slice(0, inputs[i - 1].messages.length),
      ).toEqual(inputs[i - 1].messages);
  });

  it.each(["cold", "absent"] as const)(
    "stops the same turn when cache reads are %s",
    async (cache) => {
      const { AI, inputs } = scripted(growing(cache), reply);
      const res = await turn(AI, mode);
      expect(res.stoppedReason).toBe("token_budget");
      expect(inputs).toHaveLength(8);
      // The growing prompt looks like a hit, but nobody confirmed one.
      expect(res.accounting).toEqual({
        workTokens: 260_000,
        estimatedTokens: 0,
        cacheReported: cache === "cold",
      });
    },
  );

  it("bounds a provider that reports no usage and bills none of the estimate", async () => {
    const { AI, inputs } = scripted(Array(30).fill(undefined));
    const { meter, settled } = stubMeter();
    const res = await turn(AI, {
      ...mode,
      ...(mode.hosted ? { meter } : {}),
      tokenBudget: 60_000,
    });
    expect(res.stoppedReason).toBe("token_budget");
    expect(inputs.length).toBeLessThan(30);
    // The closing request is paid for out of the same budget, not on top.
    expect(inputs.at(-1)?.tools).toBeUndefined();
    expect(res.accounting.workTokens).toBeGreaterThan(40_000);
    expect(res.accounting.workTokens).toBeLessThanOrEqual(60_000);
    expect(res.accounting.estimatedTokens).toBe(res.accounting.workTokens);
    const none = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    expect(res.usage).toEqual(none);
    expect(settled.map((s) => s.usage)).toEqual(mode.hosted ? [none] : []);
  });
});

describe("single request size", () => {
  it("stops before a request that would not fit the window", async () => {
    const { AI, inputs } = scripted([
      {
        prompt_tokens: 930_000,
        completion_tokens: 10,
        cached_input_tokens: 929_000,
      },
    ]);
    // Too little work is left for a closing reply, so the server writes it.
    const res = await turn(AI, { tokenBudget: 1_500 });
    expect(res.stoppedReason).toBe("token_budget");
    expect(res.accounting.workTokens).toBe(1_010);
    expect(res.reply).toBe(
      "This request is too large to finish in one turn. Try a smaller part of it.",
    );
    expect(inputs).toHaveLength(1);
  });

  it("releases the hold when even the first request is too large", async () => {
    const { AI, inputs } = scripted([]);
    const { meter, settled, releaseTurn } = stubMeter();
    const res = await turn(AI, {
      hosted: true,
      meter,
      contextLines: ["x".repeat(3_000_000)],
    });
    expect(res.reply).toContain("too large");
    expect(res.settlement).toBeUndefined();
    expect(inputs).toHaveLength(0);
    expect(settled).toHaveLength(0);
    expect(releaseTurn).toHaveBeenCalledOnce();
  });

  it("shows the model its next request and its remaining work separately", async () => {
    const { AI, inputs } = scripted(
      [
        {
          prompt_tokens: 40_000,
          completion_tokens: 1_000,
          prompt_tokens_details: { cached_tokens: 30_000 },
        },
      ],
      reply,
    );
    await turn(AI, { path: "sdk" });
    const seen = JSON.stringify(inputs[1].messages);
    const [, next, room, left, budget] =
      seen.match(
        /next request ~(\d+)\/(\d+) tok \| work left (\d+)\/(\d+) tok/,
      ) ?? [];
    // The provider's own count covers schemas, which the old estimate left out.
    expect(Number(next)).toBeGreaterThan(40_000);
    expect(Number(next)).toBeLessThan(60_000);
    expect(Number(room)).toBe(1_048_576 - 128_000);
    expect([Number(left), Number(budget)]).toEqual([245_000, 256_000]);
  });
});

describe("funded credit", () => {
  // 20k uncached input and 1k output cost 7,200 micro-USD, over the 5,000 hold.
  const step = {
    prompt_tokens: 20_000,
    completion_tokens: 1_000,
    cached_input_tokens: 0,
  };

  it("lets a turn outgrow its hold while the balance covers it", async () => {
    const fundedMicroUsd = vi.fn(async () => 50_000);
    const { meter, settled } = stubMeter({ fundedMicroUsd });
    const { AI } = scripted([step, step]);
    const res = await turn(AI, { hosted: true, meter });
    expect(res.stoppedReason).toBe("completed");
    // Not asked before the first step, when the hold still covers the turn.
    expect(fundedMicroUsd).toHaveBeenCalledTimes(2);
    expect(settled).toHaveLength(1);
  });

  it("stops before another step once the balance is spent, and settles once", async () => {
    const { meter, settled, releaseTurn } = stubMeter({
      fundedMicroUsd: async () => 7_200,
    });
    const { AI, inputs } = scripted([step, step]);
    const res = await turn(AI, { hosted: true, meter });
    expect(res.stoppedReason).toBe("credit_exhausted");
    expect(res.reply).toBe(
      "AI credits ran out before I could finish this request.",
    );
    expect(inputs).toHaveLength(1);
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      stoppedReason: "credit_exhausted",
      steps: 1,
    });
    expect(releaseTurn).not.toHaveBeenCalled();
  });

  it("does not pay for a summary with credit that is gone", async () => {
    const { meter } = stubMeter({ fundedMicroUsd: async () => 0 });
    const { AI, inputs } = scripted([step, step]);
    const res = await turn(AI, { hosted: true, meter, maxSteps: 1 });
    expect(res.stoppedReason).toBe("max_steps");
    expect(inputs).toHaveLength(1);
  });

  it("stops when the balance cannot be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { meter, settled } = stubMeter({
      fundedMicroUsd: async () => {
        throw new Error("offline");
      },
    });
    const { AI, inputs } = scripted([step, step]);
    const res = await turn(AI, { hosted: true, meter });
    expect(res.stoppedReason).toBe("unavailable");
    expect(inputs).toHaveLength(1);
    expect(settled).toHaveLength(1);
  });

  it("never consults a meter on a self-hosted install", async () => {
    const fundedMicroUsd = vi.fn(async () => 0);
    const { meter, settled } = stubMeter({ fundedMicroUsd });
    const { AI } = scripted([step, step]);
    const res = await turn(AI, { meter });
    expect(res.stoppedReason).toBe("completed");
    expect(res.settlement).toBeUndefined();
    expect(fundedMicroUsd).not.toHaveBeenCalled();
    expect(settled).toHaveLength(0);
  });
});

describe("settlement", () => {
  const hosted = { ...env, HOSTED: "1", TIER: "free" } as Env;
  const scope = () => `acct_${newId()}`;

  it("reports the ceiling settlement charges to, the shortfall, and one charge", async () => {
    const meter = createHostedAiMeter(hosted);
    const { reservationId } = await meter.reserveTurn({
      userId: user.id,
      scopeId: scope(),
    });
    // The free allowance is 50,000 micro-USD. The hold is only 5,000 of it.
    expect(await meter.fundedMicroUsd(reservationId)).toBe(50_000);
    const settle = () =>
      meter.settleTurn({
        reservationId,
        model: HOSTED_AI_DEFAULT_MODEL,
        usage: {
          inputTokens: 300_000,
          cachedInputTokens: 100_000,
          outputTokens: 0,
        },
      });
    const first = await settle();
    expect(first).toMatchObject({
      costMicroUsd: 60_600,
      chargedMicroUsd: 50_000,
      shortfallMicroUsd: 10_600,
      duplicate: false,
    });
    expect(await settle()).toMatchObject({
      ledgerId: first.ledgerId,
      chargedMicroUsd: 50_000,
      shortfallMicroUsd: 10_600,
      duplicate: true,
    });
    expect(await meter.fundedMicroUsd(reservationId)).toBe(0);
  });

  it("funds only a hold that settlement would still charge", async () => {
    const meter = createHostedAiMeter(hosted);
    const reserve = async () => {
      const input = { userId: user.id, scopeId: scope() };
      const { reservationId } = await meter.reserveTurn(input);
      return reservationId;
    };
    const setState = (id: string | null, state: string) =>
      env.DB.prepare(
        "UPDATE ai_credit_reservations SET state = ?1 WHERE id = ?2",
      )
        .bind(state, id)
        .run();
    const held = await reserve();
    expect(await meter.fundedMicroUsd(held)).toBe(50_000);
    await setState(held, "expired");
    expect(await meter.fundedMicroUsd(held)).toBeGreaterThan(0);
    const released = await reserve();
    await meter.releaseTurn(released);
    expect(await meter.fundedMicroUsd(released)).toBe(0);
    const settled = await reserve();
    await setState(settled, "settled");
    expect(await meter.fundedMicroUsd(settled)).toBe(0);
  });

  it("has no funding limit without billing and none left for an unknown hold", async () => {
    const own = createHostedAiMeter({ ...env, HOSTED: undefined } as Env);
    expect(await own.fundedMicroUsd("any")).toBeNull();
    expect(await createHostedAiMeter(hosted).fundedMicroUsd("any")).toBe(0);
  });

  it("returns what the ledger charged from a whole hosted turn", async () => {
    const { AI } = scripted([growing("hot")[1]], reply);
    const res = await turn(AI, { hosted: true, meter: undefined });
    const row = await env.DB.prepare(
      "SELECT input_tokens, cached_input_tokens, output_tokens, amount_micro_usd FROM ai_credit_ledger WHERE user_id = ?1 AND scope_id = 'workspace' AND kind = 'turn_usage'",
    )
      .bind(user.id)
      .all();
    expect(row.results).toEqual([
      {
        input_tokens: 6_000,
        cached_input_tokens: 63_000,
        output_tokens: 1_100,
        amount_micro_usd: -3_498,
      },
    ]);
    // The guard's work total is the ledger's uncached input plus output.
    expect(res.accounting.workTokens).toBe(7_100);
    expect(res.settlement).toEqual({
      chargedMicroUsd: 3_498,
      shortfallMicroUsd: 0,
      duplicate: false,
    });
  });

  it("settles incurred usage once when a later step fails", async () => {
    const { meter, settled, releaseTurn } = stubMeter();
    let calls = 0;
    const { AI } = scripted([reply]);
    const failing = {
      run: async (...args: Parameters<Ai["run"]>) => {
        if (calls++) throw new Error("upstream");
        return AI.run(...args);
      },
    } as unknown as Ai;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(turn(failing, { hosted: true, meter })).rejects.toMatchObject({
      code: "ai_unavailable",
    });
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      stoppedReason: "unavailable",
      usage: { inputTokens: 50_000, cachedInputTokens: 49_000 },
    });
    expect(releaseTurn).not.toHaveBeenCalled();
  });
});

describe("provider prompt cache", () => {
  type Options = {
    gateway?: { id: string; skipCache?: boolean };
    extraHeaders?: Record<string, string>;
  };
  /** The run options of every step of one two-step turn. */
  async function optionsOf(path: Path, AI_GATEWAY_ID?: string) {
    const options: Options[] = [];
    const { AI } = scripted([reply]);
    const run = AI.run.bind(AI) as (...args: unknown[]) => Promise<unknown>;
    const spied = {
      run: (model: string, input: object, opts: Options) => {
        options.push(opts);
        return run(model, input);
      },
    } as unknown as Ai;
    await turn(spied, { path, AI_GATEWAY_ID });
    expect(options).toHaveLength(2);
    return options;
  }

  it.each(["direct", "sdk"] as const)(
    "keeps one opaque session per turn on the %s path and never a stored response",
    async (path) => {
      const [first, second] = await optionsOf(path, "gw");
      expect(first).toMatchObject({ gateway: { id: "gw", skipCache: true } });
      expect(second).toEqual(first);
      const session = first.extraHeaders?.["x-session-affinity"];
      expect(session).toMatch(/^[A-Za-z0-9]{16}$/);
      expect(user.id).not.toBe(session);
      const [other] = await optionsOf(path, "gw");
      expect(other.extraHeaders?.["x-session-affinity"]).not.toBe(session);
    },
  );

  it("sends the same options on both paths, with and without a gateway", async () => {
    for (const gateway of ["gw", undefined]) {
      const [direct] = await optionsOf("direct", gateway);
      const [sdk] = await optionsOf("sdk", gateway);
      const session = { "x-session-affinity": expect.any(String) };
      expect(sdk).toEqual({ ...direct, extraHeaders: session });
      expect(direct.extraHeaders).toEqual(session);
      expect(direct.gateway?.id).toBe(gateway);
    }
  });
});

describe("provider adapters", () => {
  const input = (model: HostedAiModel): WorkersAiChatInput => ({
    model,
    messages: [{ role: "user", content: "Hello" }],
  });
  const openai = (details?: object) => ({
    id: "t",
    object: "chat.completion",
    created: 1,
    model: "gpt-6-luna",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "Ready" },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: 120,
      completion_tokens: 10,
      total_tokens: 130,
      ...(details ? { prompt_tokens_details: details } : {}),
    },
  });
  const anthropic = (reads?: number) => ({
    id: "t",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content: [{ type: "text", text: "Ready" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: 120 - (reads ?? 0),
      output_tokens: 10,
      ...(reads === undefined ? {} : { cache_read_input_tokens: reads }),
    },
  });

  it.each([
    ["gpt-6-luna", openai(), 0, true],
    ["gpt-6-luna", openai({ cached_tokens: 0 }), 0, undefined],
    ["gpt-6-luna", openai({ cached_tokens: 100 }), 100, undefined],
    ["claude-sonnet-5-5", anthropic(), 0, true],
    ["claude-sonnet-5-5", anthropic(0), 0, undefined],
    ["claude-sonnet-5-5", anthropic(100), 100, undefined],
  ] as const)(
    "keeps the %s cache evidence of %o",
    async (model, body, cachedInputTokens, cacheUnreported) => {
      const gateway = () => ({ run: async () => Response.json(body) });
      const res = await generateStep(
        { ...env, AI: { gateway }, AI_GATEWAY_ID: "test" } as unknown as Env,
        input(model),
      );
      expect(res.usage).toEqual({
        inputTokens: 120,
        cachedInputTokens,
        outputTokens: 10,
      });
      expect(res.cacheUnreported).toBe(cacheUnreported);
    },
  );

  it("names the turn's session to a provider that takes one", async () => {
    const sent: { body: string; headers: Record<string, string> }[] = [];
    const gateway = () => ({
      run: async (entries: { query: unknown; headers: object }[]) => {
        for (const { query, headers } of entries)
          sent.push({ body: JSON.stringify(query), headers: { ...headers } });
        return Response.json(openai());
      },
    });
    await generateStep(
      { ...env, AI: { gateway }, AI_GATEWAY_ID: "test" } as unknown as Env,
      { ...input("gpt-6-luna"), sessionAffinity: "turn-session" },
    );
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0].body).prompt_cache_key).toBe("turn-session");
    expect(sent[0].headers["cf-aig-skip-cache"]).toBe("true");
  });
});
