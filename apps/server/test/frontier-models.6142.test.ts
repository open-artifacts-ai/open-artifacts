// #6142: Unlock hosted Assistant frontier models (gpt-6-luna, gpt-6.1-terra,
// claude-sonnet-5-5) behind Quonfig flag `ai.frontier_models`.
// Proves flag-off fail-closed + safe fallback, flag-on persistence + isolation,
// paid-plan gating, per-turn overrides, 1/1/4/8 credit weights, attribution,
// and BYOK precedence.
import { env } from "cloudflare:workers";
import {
  AI_BYOK_FLAG,
  AI_FRONTIER_MODELS_FLAG,
  AI_MODEL_CREDIT_WEIGHTS,
  type ArtifactAgent,
  type AssistantModelPref,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  type HostedAiModel,
  LIBRARY_THREAD_FLAG,
  type LibraryAskResult,
  type LibraryAvailability,
  type LibraryThread,
  MICRO_USD_PER_AI_CREDIT,
  newId,
  R,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantAgent } from "../src/ai/assistant-agent.js";
import { sealByokKey } from "../src/ai/byok-crypto.js";
import { calculateTurnCostMicroUsd, MODEL_TARIFFS } from "../src/ai/credits.js";
import { setHostedAiTaskObserver } from "../src/ai/dispatch.js";
import { hostedAiAttributionLabel } from "../src/ai/identity.js";
import {
  type HostedAiMeter,
  registerHostedAiMeter,
} from "../src/ai/meter-types.js";
import { app } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { stmt } from "../src/db/stmt.js";
import type { Env } from "../src/env.js";
import { publish } from "../src/services/artifacts.js";
import {
  getAssistantPrefs,
  putAssistantPrefs,
} from "../src/services/instance-config-apply.js";
import { getUser } from "../src/services/users.js";
import { api, login, NO_CHARGE } from "./helpers.js";

const tasks: Promise<unknown>[] = [];
const settle = async () => {
  for (let i = 0; i < tasks.length; i++) await tasks[i];
};

function stubMeter() {
  const reserved: { model: string; userId: string }[] = [];
  const settled: { model: string }[] = [];
  const meter: HostedAiMeter = {
    reserveTurn: async (args) => {
      reserved.push({ model: args.model, userId: args.userId });
      return { allowed: true, reservationId: newId() };
    },
    settleTurn: async (args) => {
      settled.push({ model: args.model });
      return NO_CHARGE;
    },
    releaseTurn: async () => {},
  };
  return { meter, reserved, settled };
}

beforeEach(() => {
  setHostedAiTaskObserver((task) => tasks.push(task));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await settle();
  tasks.length = 0;
  setHostedAiTaskObserver(null);
  registerHostedAiMeter(null);
});

const FLAGS_ON = [
  `${HOSTED_AI_FLAG}=true`,
  `${AI_FRONTIER_MODELS_FLAG}=true`,
  `${LIBRARY_THREAD_FLAG}=true`,
].join(",");

const FLAGS_OFF = [
  `${HOSTED_AI_FLAG}=true`,
  `${AI_FRONTIER_MODELS_FLAG}=false`,
  `${LIBRARY_THREAD_FLAG}=true`,
].join(",");

/** Fake AI binding supporting both native Workers AI (`run`) and AI Gateway (`gateway().run`). */
function fakeGatewayAi() {
  const seenModels: string[] = [];
  const AI = {
    async run(model: string) {
      seenModels.push(model);
      return {
        choices: [
          {
            message: { content: `Reply from ${model}` },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 40, completion_tokens: 10 },
      };
    },
    gateway() {
      return {
        async run(
          entries: {
            provider?: string;
            endpoint?: string;
            query: { model?: string };
          }[],
        ) {
          const entry = entries[0];
          const model = entry?.query?.model ?? "unknown";
          seenModels.push(model);
          if (entry?.provider === "anthropic" || model.startsWith("claude")) {
            return Response.json({
              id: `msg_${newId()}`,
              type: "message",
              role: "assistant",
              model,
              content: [{ type: "text", text: `Reply from ${model}` }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 40, output_tokens: 10 },
            });
          }
          return Response.json({
            id: `chatcmpl_${newId()}`,
            object: "chat.completion",
            created: 1_700_000_000,
            model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: `Reply from ${model}` },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 40,
              completion_tokens: 10,
              total_tokens: 50,
            },
          });
        },
      };
    },
  } as unknown as Ai;
  return { AI, seenModels };
}

function makeEnv(
  flags: string,
  ai: Ai,
  opts?: {
    hosted?: boolean;
    tier?: "free" | "trial" | "solo" | "team" | "business";
  },
): Env {
  const hosted = opts?.hosted ?? true;
  return {
    ...(env as Env),
    FLAG_OVERRIDES: flags,
    AI: ai,
    AI_GATEWAY_ID: "oa-test-gateway",
    HOSTED: hosted ? "1" : undefined,
    TIER: opts?.tier ?? "team",
  } as Env;
}

describe("Hosted Assistant frontier models (#6142)", () => {
  it("fails closed when ai.frontier_models is OFF and safely falls back for saved preferences", async () => {
    const { meter } = stubMeter();
    registerHostedAiMeter(meter);
    const { AI, seenModels } = fakeGatewayAi();
    const eOff = makeEnv(FLAGS_OFF, AI, { hosted: true, tier: "team" });
    const owner = await login(`fm-off-${newId()}@example.com`, "owner");
    const user = await getUser(eOff, owner.userId);
    if (!user) throw new Error("Missing user");
    const page = await publish(
      eOff,
      user,
      {
        title: "Off Test Doc",
        format: "markdown",
        content: "Hello world",
        visibility: "private",
      },
      null,
    );

    // 1. Model preference endpoints 404 when flag is OFF.
    expect(
      (await api(app as never, R.assistantModel, owner.cookie, {}, eOff))
        .status,
    ).toBe(404);
    expect(
      (
        await api(
          app as never,
          R.assistantModel,
          owner.cookie,
          { method: "PATCH", body: { model: "gpt-6-luna" } },
          eOff,
        )
      ).status,
    ).toBe(404);

    // 2. GET /api/v1/ai/library omits defaultModel when flag is OFF.
    const availRes = await api(
      app as never,
      R.aiLibrary,
      owner.cookie,
      {},
      eOff,
    );
    expect(availRes.status).toBe(200);
    const avail = (await availRes.json()) as LibraryAvailability;
    expect(avail.defaultModel).toBeUndefined();

    // 3. Explicit non-default hosted models fail closed (403) across all ask/library/thread routes.
    for (const model of [
      "gpt-6-luna",
      "gpt-6.1-terra",
      "claude-sonnet-5-5",
    ] as const) {
      const libRes = await api(
        app as never,
        R.aiLibrary,
        owner.cookie,
        { method: "POST", body: { prompt: "Summarize", model } },
        eOff,
      );
      expect(libRes.status).toBe(403);

      const askRes = await api(
        app as never,
        R.artifactAiAsk(page.id),
        owner.cookie,
        { method: "POST", body: { prompt: "Review this", model } },
        eOff,
      );
      expect(askRes.status).toBe(403);

      const threadRes = await api(
        app as never,
        R.assistantThreadMessages,
        owner.cookie,
        { method: "POST", body: { prompt: "Hello", model } },
        eOff,
      );
      expect(threadRes.status).toBe(403);
    }
    expect(seenModels).toHaveLength(0);

    // 4. Saved non-default model in assistant_prefs safely falls back to DeepSeek on rollback.
    await putAssistantPrefs(eOff, owner.userId, { model: "claude-sonnet-5-5" });
    const fallbackRes = await api(
      app as never,
      R.aiLibrary,
      owner.cookie,
      { method: "POST", body: { prompt: "Say hello" } },
      eOff,
    );
    expect(fallbackRes.status).toBe(200);
    const fallbackBody = (await fallbackRes.json()) as LibraryAskResult;
    expect(fallbackBody.model).toBe(HOSTED_AI_DEFAULT_MODEL);
    expect(seenModels).toEqual([HOSTED_AI_DEFAULT_MODEL]);

    // 5. Roster keeps DeepSeek when flag is OFF even with saved frontier pref.
    const agentsRes = await api(
      app as never,
      `/api/v1/artifacts/${page.id}/agents`,
      owner.cookie,
      {},
      eOff,
    );
    expect(agentsRes.status).toBe(200);
    const agentsData = (await agentsRes.json()) as ArtifactAgent[];
    const hostedAgent = agentsData.find((a) => a.hosted);
    expect(hostedAgent?.model).toBe(HOSTED_AI_DEFAULT_MODEL);
  });

  it("persists per-member default model with isolation, authz checks, and preserves custom instructions", async () => {
    const { meter } = stubMeter();
    registerHostedAiMeter(meter);
    const { AI } = fakeGatewayAi();
    const eOn = makeEnv(FLAGS_ON, AI, { hosted: true, tier: "team" });
    const leo = await login(`fm-leo-${newId()}@example.com`, "owner");
    const maya = await login(`fm-maya-${newId()}@example.com`, "member");
    const guest = await login(`fm-guest-${newId()}@example.com`, "guest");

    // Seed custom instructions before updating model.
    await putAssistantPrefs(eOn, leo.userId, {
      customInstructions: "Be concise.",
    });

    // Initial GET returns DeepSeek default.
    const initial = await api(
      app as never,
      R.assistantModel,
      leo.cookie,
      {},
      eOn,
    );
    expect(initial.status).toBe(200);
    expect((await initial.json()) as AssistantModelPref).toMatchObject({
      model: HOSTED_AI_DEFAULT_MODEL,
    });

    // PATCH updates to gpt-6.1-terra and preserves customInstructions.
    const patched = await api(
      app as never,
      R.assistantModel,
      leo.cookie,
      { method: "PATCH", body: { model: "gpt-6.1-terra" } },
      eOn,
    );
    expect(patched.status).toBe(200);
    const pref = (await patched.json()) as AssistantModelPref;
    expect(pref.model).toBe("gpt-6.1-terra");
    expect(pref.updatedAt).toBeTruthy();

    const fullPrefs = await getAssistantPrefs(eOn, leo.userId);
    expect(fullPrefs.model).toBe("gpt-6.1-terra");
    expect(fullPrefs.customInstructions).toBe("Be concise.");

    // Member isolation: Maya still has DeepSeek default.
    const mayaPref = await api(
      app as never,
      R.assistantModel,
      maya.cookie,
      {},
      eOn,
    );
    expect(mayaPref.status).toBe(200);
    expect(((await mayaPref.json()) as AssistantModelPref).model).toBe(
      HOSTED_AI_DEFAULT_MODEL,
    );

    // Library availability reflects Leo's saved defaultModel.
    const avail = (await (
      await api(app as never, R.aiLibrary, leo.cookie, {}, eOn)
    ).json()) as LibraryAvailability;
    expect(avail.defaultModel).toBe("gpt-6.1-terra");

    // Guest and PAT token callers are rejected cleanly.
    const guestRes = await api(
      app as never,
      R.assistantModel,
      guest.cookie,
      {},
      eOn,
    );
    expect([403, 404]).toContain(guestRes.status);

    const { token } = await createPat(eOn, leo.userId, "cli-test");
    const patRes = await app.request(
      `http://app.localhost${R.assistantModel}`,
      {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "gpt-6-luna" }),
      },
      eOn,
    );
    expect(patRes.status).toBe(403);
  });

  it("enforces paid-plan gating on free/trial hosted plans and falls back safely", async () => {
    const { meter } = stubMeter();
    registerHostedAiMeter(meter);
    const { AI, seenModels } = fakeGatewayAi();
    const eFree = makeEnv(FLAGS_ON, AI, { hosted: true, tier: "free" });
    const owner = await login(`fm-free-${newId()}@example.com`, "owner");

    // Saving a paid-only frontier model on Free tier returns 403 plan_required.
    const patchFrontier = await api(
      app as never,
      R.assistantModel,
      owner.cookie,
      { method: "PATCH", body: { model: "claude-sonnet-5-5" } },
      eFree,
    );
    expect(patchFrontier.status).toBe(403);
    expect(
      (await patchFrontier.json()) as { error: { code: string } },
    ).toMatchObject({
      error: { code: "plan_required" },
    });

    // Saving DeepSeek on Free tier succeeds.
    const patchDefault = await api(
      app as never,
      R.assistantModel,
      owner.cookie,
      { method: "PATCH", body: { model: HOSTED_AI_DEFAULT_MODEL } },
      eFree,
    );
    expect(patchDefault.status).toBe(200);

    // Explicit per-turn frontier model on Free tier fails closed with 403 plan_required.
    const askFrontier = await api(
      app as never,
      R.aiLibrary,
      owner.cookie,
      { method: "POST", body: { prompt: "Hi", model: "gpt-6.1-terra" } },
      eFree,
    );
    expect(askFrontier.status).toBe(403);
    expect(
      (await askFrontier.json()) as { error: { code: string } },
    ).toMatchObject({
      error: { code: "plan_required" },
    });

    // Saved frontier model from an earlier paid plan falls back safely to DeepSeek on Free tier.
    await putAssistantPrefs(eFree, owner.userId, { model: "gpt-6.1-terra" });
    const getPref = (await (
      await api(app as never, R.assistantModel, owner.cookie, {}, eFree)
    ).json()) as AssistantModelPref;
    expect(getPref.model).toBe(HOSTED_AI_DEFAULT_MODEL);

    const askDefault = await api(
      app as never,
      R.aiLibrary,
      owner.cookie,
      { method: "POST", body: { prompt: "Fallback turn" } },
      eFree,
    );
    expect(askDefault.status).toBe(200);
    expect(((await askDefault.json()) as LibraryAskResult).model).toBe(
      HOSTED_AI_DEFAULT_MODEL,
    );
    expect(seenModels).toEqual([HOSTED_AI_DEFAULT_MODEL]);
  });

  it("runs all 4 models when flag is ON, honors per-turn override over saved default, and applies 1/1/4/8 credit weights", async () => {
    // Verify canonical 1 / 1 / 4 / 8 credit weights & tariffs.
    const expectedWeights: [HostedAiModel, number][] = [
      [HOSTED_AI_DEFAULT_MODEL, AI_MODEL_CREDIT_WEIGHTS.deepseek],
      ["gpt-6-luna", AI_MODEL_CREDIT_WEIGHTS.luna],
      ["gpt-6.1-terra", AI_MODEL_CREDIT_WEIGHTS.terra],
      ["claude-sonnet-5-5", AI_MODEL_CREDIT_WEIGHTS.sonnet],
    ];
    expect(expectedWeights.map(([, w]) => w)).toEqual([1, 1, 4, 8]);
    for (const [model, weight] of expectedWeights) {
      expect(MODEL_TARIFFS[model].defaultReserveMicroUsd).toBe(
        MICRO_USD_PER_AI_CREDIT * weight,
      );
      const cost = calculateTurnCostMicroUsd(model, {
        inputTokens: 1_000_000,
        outputTokens: 0,
      });
      expect(cost.costMicroUsd).toBe(300_000 * weight);
    }

    const { meter, reserved, settled } = stubMeter();
    registerHostedAiMeter(meter);
    const { AI, seenModels } = fakeGatewayAi();
    const eOn = makeEnv(FLAGS_ON, AI, { hosted: true, tier: "team" });
    const owner = await login(`fm-paid-${newId()}@example.com`, "owner");
    const user = await getUser(eOn, owner.userId);
    if (!user) throw new Error("Missing user");
    const page = await publish(
      eOn,
      user,
      {
        title: "Frontier Models Doc",
        format: "markdown",
        content: "Draft content",
        visibility: "private",
      },
      null,
    );

    // Save default model = gpt-6.1-terra.
    const saved = await api(
      app as never,
      R.assistantModel,
      owner.cookie,
      { method: "PATCH", body: { model: "gpt-6.1-terra" } },
      eOn,
    );
    expect(saved.status).toBe(200);

    // Roster entry reflects saved default model & product label.
    const agentsRes = await api(
      app as never,
      `/api/v1/artifacts/${page.id}/agents`,
      owner.cookie,
      {},
      eOn,
    );
    expect(agentsRes.status).toBe(200);
    const hostedAgent = ((await agentsRes.json()) as ArtifactAgent[]).find(
      (a) => a.hosted,
    );
    expect(hostedAgent?.model).toBe("gpt-6.1-terra");
    expect(hostedAgent?.product).toBe(
      hostedAiAttributionLabel("gpt-6.1-terra", true),
    );

    // Default turn (no explicit model) uses saved default gpt-6.1-terra.
    const defaultTurn = await api(
      app as never,
      R.aiLibrary,
      owner.cookie,
      { method: "POST", body: { prompt: "Use default model" } },
      eOn,
    );
    expect(defaultTurn.status).toBe(200);
    expect(((await defaultTurn.json()) as LibraryAskResult).model).toBe(
      "gpt-6.1-terra",
    );

    // Per-turn override to claude-sonnet-5-5 overrides saved default.
    const overrideAsk = await api(
      app as never,
      R.artifactAiAsk(page.id),
      owner.cookie,
      {
        method: "POST",
        body: { prompt: "Review with Sonnet", model: "claude-sonnet-5-5" },
      },
      eOn,
    );
    expect(overrideAsk.status).toBe(200);
    const askBody = (await overrideAsk.json()) as {
      model: string;
      attribution: string;
    };
    expect(askBody.model).toBe("claude-sonnet-5-5");
    expect(askBody.attribution).toBe("Hosted · Sonnet 5.5");

    // Per-turn override to gpt-6-luna works too.
    const lunaAsk = await api(
      app as never,
      R.aiLibrary,
      owner.cookie,
      {
        method: "POST",
        body: { prompt: "Quick Luna check", model: "gpt-6-luna" },
      },
      eOn,
    );
    expect(lunaAsk.status).toBe(200);
    expect(((await lunaAsk.json()) as LibraryAskResult).model).toBe(
      "gpt-6-luna",
    );

    // Per-turn override back to DeepSeek works too.
    const deepseekAsk = await api(
      app as never,
      R.aiLibrary,
      owner.cookie,
      {
        method: "POST",
        body: {
          prompt: "Quick DeepSeek check",
          model: HOSTED_AI_DEFAULT_MODEL,
        },
      },
      eOn,
    );
    expect(deepseekAsk.status).toBe(200);
    expect(((await deepseekAsk.json()) as LibraryAskResult).model).toBe(
      HOSTED_AI_DEFAULT_MODEL,
    );

    expect(seenModels).toEqual([
      "gpt-6.1-terra",
      "claude-sonnet-5-5",
      "gpt-6-luna",
      HOSTED_AI_DEFAULT_MODEL,
    ]);
    expect(reserved.map((r) => r.model)).toEqual([
      "gpt-6.1-terra",
      "claude-sonnet-5-5",
      "gpt-6-luna",
      HOSTED_AI_DEFAULT_MODEL,
    ]);
    expect(settled.map((s) => s.model)).toEqual([
      "gpt-6.1-terra",
      "claude-sonnet-5-5",
      "gpt-6-luna",
      HOSTED_AI_DEFAULT_MODEL,
    ]);
  });

  it("preserves workspace BYOK precedence over saved default and per-turn frontier models", async () => {
    const { meter, reserved } = stubMeter();
    registerHostedAiMeter(meter);
    const { AI, seenModels } = fakeGatewayAi();
    const eByok = {
      ...makeEnv(`${FLAGS_ON},${AI_BYOK_FLAG}=true`, AI, {
        hosted: true,
        tier: "team",
      }),
      BYOK_ENCRYPTION_KEY: btoa("0123456789abcdef0123456789abcdef"),
    } as Env;
    const owner = await login(`fm-byok-${newId()}@example.com`, "owner");
    await putAssistantPrefs(eByok, owner.userId, {
      model: "claude-sonnet-5-5",
    });
    const endpoint = "https://api.openai.com/v1";
    const sealed = await sealByokKey(
      eByok,
      {
        scopeOwner: "workspace",
        provider: "openai",
        endpoint,
      },
      "sk-test-byok-key-1234567890",
    );
    const now = Date.now();
    await stmt(
      eByok.DB,
      `insert into ai_byok_credentials
        (scope_owner, provider, endpoint, model, key_ciphertext, key_version, key_last4,
         fallback_to_oa_credits, revision, tombstone, created_at, updated_at)
       values ('workspace', 'openai', ?1, 'gpt-6-luna', ?2, ?3, '7890', 0, 1, 0, ?4, ?4)
       on conflict (scope_owner) do update set
         provider = excluded.provider, endpoint = excluded.endpoint, model = excluded.model,
         key_ciphertext = excluded.key_ciphertext, key_version = excluded.key_version,
         key_last4 = excluded.key_last4, fallback_to_oa_credits = 0,
         revision = ai_byok_credentials.revision + 1, tombstone = 0, updated_at = excluded.updated_at`,
    )
      .bind(endpoint, sealed.ciphertext, sealed.version, now)
      .run();

    const stepSpy = vi
      .spyOn(AssistantAgent.prototype, "step")
      .mockResolvedValue({
        content: "BYOK reply",
        finishReason: "stop",
        toolCalls: [],
        usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 },
      });

    try {
      // Even when requesting claude-sonnet-5-5, BYOK takes priority with 0 OA credit reservations.
      const res = await api(
        app as never,
        R.aiLibrary,
        owner.cookie,
        {
          method: "POST",
          body: { prompt: "Use BYOK", model: "claude-sonnet-5-5" },
        },
        {
          ...eByok,
          FLAG_OVERRIDES: `${FLAGS_ON},${AI_BYOK_FLAG}=true,ai.connectors=true`,
        } as Env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as LibraryAskResult;
      expect(body.payer).toBe("byok");
      expect(body.model).toBe("gpt-6-luna");
      expect(reserved).toHaveLength(0);
      expect(seenModels).toHaveLength(0);
      expect(stepSpy).toHaveBeenCalledOnce();
    } finally {
      await stmt(eByok.DB, "delete from ai_byok_credentials").run();
    }
  });

  it("stores and exposes actual model used on Library thread assistant replies", async () => {
    const { meter } = stubMeter();
    registerHostedAiMeter(meter);
    const { AI } = fakeGatewayAi();
    const eOn = makeEnv(FLAGS_ON, AI, { hosted: true, tier: "team" });
    const owner = await login(`fm-thread-${newId()}@example.com`, "owner");

    // Disable ASSISTANT_AGENT DO so runLibraryTurn executes inline via waitUntil in test.
    const eInline = { ...eOn, ASSISTANT_AGENT: undefined } as unknown as Env;
    const sendRes = await api(
      app as never,
      R.assistantThreadMessages,
      owner.cookie,
      {
        method: "POST",
        body: { prompt: "Hello from thread", model: "claude-sonnet-5-5" },
      },
      eInline,
    );
    expect(sendRes.status).toBe(202);
    await settle();

    const threadRes = await api(
      app as never,
      R.assistantThread,
      owner.cookie,
      {},
      eInline,
    );
    expect(threadRes.status).toBe(200);
    const thread = (await threadRes.json()) as LibraryThread;
    const assistantEntry = thread.entries.find((e) => e.role === "assistant");
    expect(assistantEntry?.model).toBe("claude-sonnet-5-5");
  });
});
