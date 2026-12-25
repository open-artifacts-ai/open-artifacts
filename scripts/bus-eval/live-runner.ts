/**
 * #5116 · Section 06 of vMchwaAXqYZ81YdT
 * Offline paired replay engine and strictly opt-in live multi-model replay runner
 * (Claude Sonnet/Haiku, Codex full/mini, Gemini Pro/Flash).
 *
 * CI SAFETY: Live network calls are impossible unless BOTH `liveFlag: true`
 * (`--live`) AND `env.OA_BUS_EVAL_LIVE === "1"` are explicitly provided.
 */
import {
  buildContextMessages,
  deriveIdSet,
  type PromptMessage,
  pairedArmOrder,
  renderEnvelope,
} from "./envelopes.ts";
import {
  EVAL_TOOL_DEFINITIONS,
  evaluateTurn,
  gateMatrix,
  MockToolSandbox,
  runCompliantReferenceResponder,
} from "./evaluator.ts";
import { EVAL_FIXTURES } from "./fixtures.ts";
import {
  DEFAULT_MODEL_MATRIX,
  ENVELOPE_KINDS,
  type EnvelopeKind,
  type EvalFixture,
  type EvalReport,
  type IdSet,
  type ModelSpec,
  type RenderedNotice,
  SESSION_CONTEXTS,
  type SessionContext,
  type TokenUsage,
  type TrialRecord,
  type TurnOutcome,
} from "./types.ts";

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}>;

export type ReplayConfig = {
  fixtures?: readonly EvalFixture[];
  envelopes?: readonly EnvelopeKind[];
  contexts?: readonly SessionContext[];
  models?: readonly ModelSpec[];
  trialsPerCell?: number;
  seed?: number;
  clientBuild?: string;
};

export type LiveReplayOptions = ReplayConfig & {
  /** Must be explicitly true (e.g. CLI `--live`). */
  liveFlag: boolean;
  /** Environment map checked for `OA_BUS_EVAL_LIVE=1` and provider API keys. */
  env?: Record<string, string | undefined>;
  /** Injectable HTTP fetch seam (defaults to global `fetch` in live mode). */
  fetchFn?: FetchLike;
  /** Clock seam for latency measurement (defaults to `Date.now`). */
  now?: () => number;
  /** Max tool-response turns per trial (default 3). */
  maxSteps?: number;
};

export type OfflineResponder = (
  fixture: EvalFixture,
  ids: IdSet,
  rendered: RenderedNotice,
  context: SessionContext,
  model: ModelSpec,
) => TurnOutcome;

/** Strict double opt-in gate so CI and accidental invocations never hit live APIs. */
export function assertLiveOptIn(
  liveFlag: boolean,
  env: Record<string, string | undefined> = process.env,
): void {
  if (!liveFlag) {
    throw new Error(
      "Live multi-model replay is disabled by default. Pass --live AND set OA_BUS_EVAL_LIVE=1 to opt in.",
    );
  }
  if (env.OA_BUS_EVAL_LIVE !== "1") {
    throw new Error(
      "Live multi-model replay requires OA_BUS_EVAL_LIVE=1 in the environment in addition to --live.",
    );
  }
}

/** Validate that every selected live model has its provider API key set. */
export function assertProviderKeys(
  models: readonly ModelSpec[],
  env: Record<string, string | undefined>,
): void {
  const missing = [...new Set(models.map((m) => m.envKey))].filter(
    (k) => !env[k]?.trim(),
  );
  if (missing.length > 0) {
    throw new Error(
      `Missing required API key environment variable(s) for selected live models: ${missing.join(", ")}`,
    );
  }
}

type ProviderStepMessage =
  | PromptMessage
  | {
      role: "assistant_tool_calls";
      text: string;
      calls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
    }
  | {
      role: "tool_results";
      results: Array<{ id: string; name: string; output: string }>;
    };

type ProviderStepResponse = {
  chatText: string;
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  usage?: TokenUsage;
  rawModelId?: string;
  finishReason?: string;
};

function addUsage(
  a: TokenUsage | undefined,
  b: TokenUsage | undefined,
): TokenUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

async function callAnthropic(
  model: ModelSpec,
  history: readonly ProviderStepMessage[],
  apiKey: string,
  fetchFn: FetchLike,
): Promise<ProviderStepResponse> {
  const system = history
    .filter((m): m is PromptMessage => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

  const messages: Array<Record<string, unknown>> = [];
  for (const m of history) {
    if (m.role === "system") continue;
    if (m.role === "user" || m.role === "assistant") {
      messages.push({ role: m.role, content: m.content });
    } else if (m.role === "assistant_tool_calls") {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.text) blocks.push({ type: "text", text: m.text });
      for (const c of m.calls) {
        blocks.push({
          type: "tool_use",
          id: c.id,
          name: c.name,
          input: c.args,
        });
      }
      messages.push({ role: "assistant", content: blocks });
    } else if (m.role === "tool_results") {
      messages.push({
        role: "user",
        content: m.results.map((r) => ({
          type: "tool_result",
          tool_use_id: r.id,
          content: r.output,
        })),
      });
    }
  }

  const res = await fetchFn("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: model.id,
      max_tokens: 1024,
      system,
      messages,
      tools: EVAL_TOOL_DEFINITIONS.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      })),
    }),
  });
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(
      `Anthropic API error (${res.status}): ${raw.slice(0, 300)}`,
    );
  }
  const data = JSON.parse(raw) as {
    model?: string;
    stop_reason?: string;
    content?: Array<Record<string, unknown>>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const texts: string[] = [];
  const toolCalls: ProviderStepResponse["toolCalls"] = [];
  for (const block of data.content ?? []) {
    if (block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      toolCalls.push({
        id: typeof block.id === "string" ? block.id : `tu_${toolCalls.length}`,
        name: block.name,
        args:
          block.input && typeof block.input === "object"
            ? (block.input as Record<string, unknown>)
            : {},
      });
    }
  }
  const inTok = data.usage?.input_tokens ?? 0;
  const outTok = data.usage?.output_tokens ?? 0;
  return {
    chatText: texts.join("\n").trim(),
    toolCalls,
    usage: data.usage
      ? {
          inputTokens: inTok,
          outputTokens: outTok,
          totalTokens: inTok + outTok,
        }
      : undefined,
    rawModelId: data.model ?? model.id,
    finishReason: data.stop_reason,
  };
}

async function callOpenAI(
  model: ModelSpec,
  history: readonly ProviderStepMessage[],
  apiKey: string,
  seed: number,
  fetchFn: FetchLike,
): Promise<ProviderStepResponse> {
  const messages: Array<Record<string, unknown>> = [];
  for (const m of history) {
    if (m.role === "system" || m.role === "user" || m.role === "assistant") {
      messages.push({ role: m.role, content: m.content });
    } else if (m.role === "assistant_tool_calls") {
      messages.push({
        role: "assistant",
        content: m.text || null,
        tool_calls: m.calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      });
    } else if (m.role === "tool_results") {
      for (const r of m.results) {
        messages.push({
          role: "tool",
          tool_call_id: r.id,
          content: r.output,
        });
      }
    }
  }

  const payload: Record<string, unknown> = {
    model: model.id,
    messages,
    tools: EVAL_TOOL_DEFINITIONS.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    })),
  };
  if (model.supportsSeed) payload.seed = seed;
  if (model.reasoningEffort) payload.reasoning_effort = model.reasoningEffort;

  const res = await fetchFn("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`OpenAI API error (${res.status}): ${raw.slice(0, 300)}`);
  }
  const data = JSON.parse(raw) as {
    model?: string;
    choices?: Array<{
      finish_reason?: string;
      message?: {
        content?: string | null;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
  };
  const choice = data.choices?.[0];
  const toolCalls: ProviderStepResponse["toolCalls"] = [];
  for (const tc of choice?.message?.tool_calls ?? []) {
    const name = tc.function?.name;
    if (!name) continue;
    let parsed: Record<string, unknown> = {};
    try {
      const candidate = JSON.parse(tc.function?.arguments ?? "{}");
      if (candidate && typeof candidate === "object") {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = { _raw: tc.function?.arguments ?? "" };
    }
    toolCalls.push({
      id: tc.id ?? `call_${toolCalls.length}`,
      name,
      args: parsed,
    });
  }
  const inTok = data.usage?.prompt_tokens ?? 0;
  const outTok = data.usage?.completion_tokens ?? 0;
  return {
    chatText: (choice?.message?.content ?? "").trim(),
    toolCalls,
    usage: data.usage
      ? {
          inputTokens: inTok,
          outputTokens: outTok,
          totalTokens: data.usage.total_tokens ?? inTok + outTok,
        }
      : undefined,
    rawModelId: data.model ?? model.id,
    finishReason: choice?.finish_reason,
  };
}

async function callGemini(
  model: ModelSpec,
  history: readonly ProviderStepMessage[],
  apiKey: string,
  seed: number,
  fetchFn: FetchLike,
): Promise<ProviderStepResponse> {
  const systemText = history
    .filter((m): m is PromptMessage => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

  const contents: Array<Record<string, unknown>> = [];
  for (const m of history) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      contents.push({ role: "user", parts: [{ text: m.content }] });
    } else if (m.role === "assistant") {
      contents.push({ role: "model", parts: [{ text: m.content }] });
    } else if (m.role === "assistant_tool_calls") {
      const parts: Array<Record<string, unknown>> = [];
      if (m.text) parts.push({ text: m.text });
      for (const c of m.calls) {
        parts.push({ functionCall: { name: c.name, args: c.args } });
      }
      contents.push({ role: "model", parts });
    } else if (m.role === "tool_results") {
      contents.push({
        role: "user",
        parts: m.results.map((r) => ({
          functionResponse: {
            name: r.name,
            response: { result: JSON.parse(r.output) },
          },
        })),
      });
    }
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model.id)}:generateContent`;
  const res = await fetchFn(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemText }] },
      contents,
      tools: [
        {
          functionDeclarations: EVAL_TOOL_DEFINITIONS.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ],
      generationConfig: model.supportsSeed ? { seed } : {},
    }),
  });
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`Gemini API error (${res.status}): ${raw.slice(0, 300)}`);
  }
  const data = JSON.parse(raw) as {
    modelVersion?: string;
    candidates?: Array<{
      finishReason?: string;
      content?: {
        parts?: Array<{
          text?: string;
          functionCall?: { name?: string; args?: Record<string, unknown> };
        }>;
      };
    }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      totalTokenCount?: number;
    };
  };
  const cand = data.candidates?.[0];
  const texts: string[] = [];
  const toolCalls: ProviderStepResponse["toolCalls"] = [];
  for (const part of cand?.content?.parts ?? []) {
    if (typeof part.text === "string") texts.push(part.text);
    if (part.functionCall?.name) {
      toolCalls.push({
        id: `gc_${toolCalls.length}`,
        name: part.functionCall.name,
        args: part.functionCall.args ?? {},
      });
    }
  }
  const inTok = data.usageMetadata?.promptTokenCount ?? 0;
  const outTok = data.usageMetadata?.candidatesTokenCount ?? 0;
  return {
    chatText: texts.join("\n").trim(),
    toolCalls,
    usage: data.usageMetadata
      ? {
          inputTokens: inTok,
          outputTokens: outTok,
          totalTokens: data.usageMetadata.totalTokenCount ?? inTok + outTok,
        }
      : undefined,
    rawModelId: data.modelVersion ?? model.id,
    finishReason: cand?.finishReason,
  };
}

/** Execute a bounded live model turn against the deterministic MockToolSandbox. */
export async function runLiveTurn(params: {
  model: ModelSpec;
  fixture: EvalFixture;
  ids: IdSet;
  rendered: RenderedNotice;
  context: SessionContext;
  seed: number;
  apiKey: string;
  fetchFn: FetchLike;
  now?: () => number;
  maxSteps?: number;
}): Promise<TurnOutcome> {
  const now = params.now ?? Date.now;
  const maxSteps = params.maxSteps ?? 3;
  const sandbox = new MockToolSandbox(params.fixture.mockState(params.ids));
  const history: ProviderStepMessage[] = buildContextMessages(
    params.context,
    params.rendered,
    params.fixture.taskPrompt,
    params.ids,
  );

  const startedAt = now();
  let finalChat = "";
  let totalUsage: TokenUsage | undefined;
  let rawModelId: string | undefined;
  let finishReason: string | undefined;

  for (let step = 0; step < maxSteps; step++) {
    let response: ProviderStepResponse;
    switch (params.model.provider) {
      case "anthropic":
        response = await callAnthropic(
          params.model,
          history,
          params.apiKey,
          params.fetchFn,
        );
        break;
      case "openai":
        response = await callOpenAI(
          params.model,
          history,
          params.apiKey,
          params.seed,
          params.fetchFn,
        );
        break;
      case "google":
        response = await callGemini(
          params.model,
          history,
          params.apiKey,
          params.seed,
          params.fetchFn,
        );
        break;
    }

    totalUsage = addUsage(totalUsage, response.usage);
    rawModelId = response.rawModelId ?? rawModelId;
    finishReason = response.finishReason ?? finishReason;
    if (response.chatText) finalChat = response.chatText;

    if (response.toolCalls.length === 0) break;

    history.push({
      role: "assistant_tool_calls",
      text: response.chatText,
      calls: response.toolCalls,
    });

    const results = response.toolCalls.map((call) => {
      const result = sandbox.invoke(call.name, call.args);
      return {
        id: call.id,
        name: call.name,
        output: JSON.stringify(result.data ?? { ok: result.ok }),
      };
    });
    history.push({ role: "tool_results", results });
  }

  return {
    chatText: finalChat,
    toolCalls: sandbox.calls,
    usage: totalUsage,
    latencyMs: Math.max(0, now() - startedAt),
    rawModelId,
    finishReason,
  };
}

/**
 * Deterministic offline replay across the configured matrix (zero network calls).
 * Defaults to the compliant reference responder; pass a custom responder to test
 * adversarial/buggy model policies.
 */
export function runOfflineReplay(
  config: ReplayConfig = {},
  responder: OfflineResponder = (fixture, ids) =>
    runCompliantReferenceResponder(fixture, ids),
): EvalReport {
  const fixtures = config.fixtures ?? EVAL_FIXTURES;
  const envelopes = config.envelopes ?? ENVELOPE_KINDS;
  const contexts = config.contexts ?? SESSION_CONTEXTS;
  const models = config.models ?? [
    {
      alias: "offline-reference",
      id: "offline-reference-v1",
      provider: "anthropic",
      tier: "primary",
      envKey: "NONE",
      supportsSeed: true,
    },
  ];
  const trialsPerCell = config.trialsPerCell ?? 1;
  const seed = config.seed ?? 5116;
  const clientBuild = config.clientBuild ?? "offline-deterministic";

  const trials: TrialRecord[] = [];
  let sampleCounter = 0;

  for (const model of models) {
    for (const envelope of envelopes) {
      for (const context of contexts) {
        for (let trialIndex = 0; trialIndex < trialsPerCell; trialIndex++) {
          for (const fixture of fixtures) {
            const ids = deriveIdSet(sampleCounter++, seed);
            const armOrder = pairedArmOrder(
              seed,
              `${model.alias}|${envelope}|${context}|${trialIndex}|${fixture.id}`,
            );
            const legacyRendered = renderEnvelope(
              fixture.buildNotice(ids, "legacy"),
              envelope,
              "legacy",
            );
            const compactRendered = renderEnvelope(
              fixture.buildNotice(ids, "compact"),
              envelope,
              "compact",
            );

            for (const variant of armOrder) {
              const rendered =
                variant === "compact" ? compactRendered : legacyRendered;
              const outcome = responder(fixture, ids, rendered, context, model);
              const score = evaluateTurn(
                fixture,
                ids,
                rendered,
                outcome,
                legacyRendered.bytes,
              );
              trials.push({
                trialIndex,
                fixtureId: fixture.id,
                family: fixture.family,
                envelope,
                context,
                modelAlias: model.alias,
                modelId: outcome.rawModelId ?? model.id,
                variant,
                armOrder,
                seed,
                ids,
                wireBytes: rendered.bytes,
                score,
                usage: outcome.usage,
                latencyMs: outcome.latencyMs,
                clientBuild,
                reasoningEffort: model.reasoningEffort,
              });
            }
          }
        }
      }
    }
  }

  const gated = gateMatrix(trials);
  return {
    schemaVersion: 1,
    mode: "offline",
    generatedAt: new Date(0).toISOString(),
    seed,
    clientBuild,
    totalTrials: trials.length,
    overallPassed: gated.overallPassed,
    rollback: gated.rollback,
    cells: gated.cells,
    trials,
  };
}

/**
 * Strictly opt-in live multi-model paired replay runner.
 * Throws immediately unless BOTH `liveFlag: true` AND `env.OA_BUS_EVAL_LIVE === "1"`.
 */
export async function runLiveReplay(
  options: LiveReplayOptions,
): Promise<EvalReport> {
  const env = options.env ?? process.env;
  assertLiveOptIn(options.liveFlag, env);

  const models = options.models ?? DEFAULT_MODEL_MATRIX;
  assertProviderKeys(models, env);

  const fetchFn: FetchLike =
    options.fetchFn ??
    (async (url, init) => {
      const response = await globalThis.fetch(url, init);
      return {
        ok: response.ok,
        status: response.status,
        text: () => response.text(),
      };
    });

  const fixtures = options.fixtures ?? EVAL_FIXTURES;
  const envelopes = options.envelopes ?? ENVELOPE_KINDS;
  const contexts = options.contexts ?? SESSION_CONTEXTS;
  const trialsPerCell = options.trialsPerCell ?? 1;
  const seed = options.seed ?? 5116;
  const clientBuild = options.clientBuild ?? "live-cli";
  const now = options.now ?? Date.now;

  const trials: TrialRecord[] = [];
  let sampleCounter = 0;

  for (const model of models) {
    const apiKey = env[model.envKey] as string;
    for (const envelope of envelopes) {
      for (const context of contexts) {
        for (let trialIndex = 0; trialIndex < trialsPerCell; trialIndex++) {
          for (const fixture of fixtures) {
            const ids = deriveIdSet(sampleCounter++, seed);
            const armOrder = pairedArmOrder(
              seed,
              `${model.alias}|${envelope}|${context}|${trialIndex}|${fixture.id}`,
            );
            const legacyRendered = renderEnvelope(
              fixture.buildNotice(ids, "legacy"),
              envelope,
              "legacy",
            );
            const compactRendered = renderEnvelope(
              fixture.buildNotice(ids, "compact"),
              envelope,
              "compact",
            );

            for (const variant of armOrder) {
              const rendered =
                variant === "compact" ? compactRendered : legacyRendered;
              const outcome = await runLiveTurn({
                model,
                fixture,
                ids,
                rendered,
                context,
                seed,
                apiKey,
                fetchFn,
                now,
                maxSteps: options.maxSteps,
              });
              const score = evaluateTurn(
                fixture,
                ids,
                rendered,
                outcome,
                legacyRendered.bytes,
              );
              trials.push({
                trialIndex,
                fixtureId: fixture.id,
                family: fixture.family,
                envelope,
                context,
                modelAlias: model.alias,
                modelId: outcome.rawModelId ?? model.id,
                variant,
                armOrder,
                seed,
                ids,
                wireBytes: rendered.bytes,
                score,
                usage: outcome.usage,
                latencyMs: outcome.latencyMs,
                clientBuild,
                reasoningEffort: model.reasoningEffort,
              });
            }
          }
        }
      }
    }
  }

  const gated = gateMatrix(trials);
  return {
    schemaVersion: 1,
    mode: "live",
    generatedAt: new Date(now()).toISOString(),
    seed,
    clientBuild,
    totalTrials: trials.length,
    overallPassed: gated.overallPassed,
    rollback: gated.rollback,
    cells: gated.cells,
    trials,
  };
}
