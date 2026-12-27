import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { type ByokProvider, HOSTED_AI_DEFAULT_MODEL } from "@oa/shared";
import {
  generateText,
  jsonSchema,
  type LanguageModel,
  type ModelMessage,
  tool,
} from "ai";
import { createGatewayFetch, createWorkersAI } from "workers-ai-provider";
import type { Env } from "../env.js";
import { logWarn } from "../log.js";
import {
  createStepSignal,
  raceWithSignal,
  TurnCancelledError,
  TurnTimeoutError,
} from "./abort.js";
import { byokModelLimits, loadByokCredentialForRoute } from "./byok.js";
import {
  ByokTransportError,
  createByokSdkFetch,
  unwrapByokError,
} from "./byok-endpoint.js";
import { isModel, models } from "./models.js";
import {
  type AiMessage,
  cacheEvidence,
  extractTokenUsage,
  type WorkersAiChatInput,
  type WorkersAiChatResult,
} from "./workers-ai.js";

function modelFor(env: Env, id: string, sessionAffinity?: string) {
  const binding = env.AI;
  if (!binding || !isModel(id)) throw new Error("Model unavailable");
  const gateway = env.AI_GATEWAY_ID?.trim();
  if (models[id].provider === "native") {
    return createWorkersAI({
      binding,
      ...(gateway ? { gateway: { id: gateway, skipCache: true } } : {}),
    })(id, { sessionAffinity });
  }
  if (!gateway) throw new Error("Model unavailable");
  const transport = {
    apiKey: "unified",
    fetch: createGatewayFetch({ binding, gateway, skipCache: true }),
  };
  return models[id].provider === "anthropic"
    ? createAnthropic(transport)(id)
    : createOpenAI(transport).chat(id);
}

function byokModelFor(
  env: Env,
  cred: {
    provider: ByokProvider;
    endpoint: string;
    model: string;
    apiKey: string;
  },
  onError: (err: ByokTransportError) => void,
) {
  const fetchFn = createByokSdkFetch(env, cred, { onError });
  if (cred.provider === "anthropic") {
    return createAnthropic({
      apiKey: "byok",
      baseURL: cred.endpoint,
      fetch: fetchFn,
    })(cred.model);
  }
  const openai = createOpenAI({
    apiKey: "byok",
    baseURL: cred.endpoint,
    fetch: fetchFn,
  });
  // OpenAI reasoning models work on Responses API (/responses); OpenRouter and
  // custom OpenAI-compatible servers speak Chat Completions (/chat/completions).
  return cred.provider === "openai"
    ? openai(cred.model)
    : openai.chat(cred.model);
}

// Preserve the call ID for the subsequent result without replaying malformed JSON.
function historyInput(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function message(m: AiMessage): ModelMessage {
  const { role } = m;
  if (role === "tool")
    return {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: m.tool_call_id,
          toolName: m.name,
          output: { type: "text", value: m.content },
        },
      ],
    };
  if (role === "assistant")
    return {
      role: m.role,
      content: [
        ...(m.content ? [{ type: "text" as const, text: m.content }] : []),
        ...(m.tool_calls ?? []).map((c) => ({
          type: "tool-call" as const,
          toolCallId: c.id,
          toolName: c.function.name,
          input: historyInput(c.function.arguments),
        })),
      ],
    };
  // User image parts use the SDK shape with inline base64 data.
  return m;
}

// @harness-crutch Fast models sometimes fence or double-encode a JSON object.
// Never infer missing arguments or change the requested tool.
export function repairInput(input: string): string | null {
  try {
    const raw = JSON.parse(
      input
        .trim()
        .replace(/^\x60{3}(?:json)?\s*/i, "")
        .replace(/\s*\x60{3}$/, ""),
    );
    const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
    return obj && typeof obj === "object" && !Array.isArray(obj)
      ? JSON.stringify(obj)
      : null;
  } catch {
    return null;
  }
}

// Adapters turn a missing cache counter into 0. Their raw usage still shows
// whether the provider sent one (including OpenAI Responses API details).
function reportedCacheReads(
  providerKind: string,
  reads: number | undefined,
  raw: unknown,
): number | undefined {
  if (providerKind === "native") return reads;
  const usage = raw as
    | {
        cache_read_input_tokens?: unknown;
        prompt_tokens_details?: { cached_tokens?: unknown } | null;
        input_tokens_details?: { cached_tokens?: unknown } | null;
      }
    | undefined;
  const sent =
    providerKind === "anthropic"
      ? usage?.cache_read_input_tokens
      : (usage?.input_tokens_details?.cached_tokens ??
        usage?.prompt_tokens_details?.cached_tokens);
  return sent == null ? undefined : reads;
}

/** One model step. The caller owns authorization, tool dispatch, limits and settlement. */
export async function generateStep(
  env: Env,
  input: WorkersAiChatInput,
  signal?: AbortSignal,
): Promise<WorkersAiChatResult> {
  const tools = Object.fromEntries(
    (input.tools ?? []).map(({ function: f }) => [
      f.name,
      tool({
        description: f.description,
        inputSchema: jsonSchema<Record<string, unknown>>(f.parameters),
      }),
    ]),
  );
  // Only the loop's leading system message is trusted. The SDK rejects
  // system entries in history. Never promote a later message to instructions.
  const first = input.messages[0];
  const role = first?.role;
  const instructions = role === "system" ? first.content : undefined;
  const history =
    instructions === undefined ? input.messages : input.messages.slice(1);
  if (history.some(({ role }) => role === "system"))
    throw new Error("Unexpected system message");

  const byok = input.byok;
  let byokTransportErr: ByokTransportError | null = null;
  let languageModel: LanguageModel;
  let providerKind: string;
  let maxOutputTokens = input.maxTokens;
  let providerOptions:
    | {
        "workers-ai"?: { reasoning_effort: "low" | "medium" | "high" };
        openai?: { promptCacheKey: string };
      }
    | undefined;

  const bounded =
    signal || input.timeoutMs !== undefined
      ? createStepSignal(signal, input.timeoutMs)
      : null;

  try {
    if (byok) {
      if (!input.userId) {
        throw new ByokTransportError("membership_revoked");
      }
      // Decrypt strictly inside the transport right before calling the provider.
      const cred = await raceWithSignal(
        loadByokCredentialForRoute(env, byok, input.userId),
        bounded?.signal,
      );
      const limits = byokModelLimits(byok);
      languageModel = byokModelFor(env, cred, (err) => {
        byokTransportErr = err;
      });
      providerKind = cred.provider;
      maxOutputTokens =
        input.maxTokens !== undefined
          ? Math.min(input.maxTokens, limits.outputTokens)
          : limits.outputTokens;
      providerOptions =
        cred.provider === "openai" && input.sessionAffinity
          ? { openai: { promptCacheKey: input.sessionAffinity } }
          : undefined;
    } else {
      const model = input.model ?? HOSTED_AI_DEFAULT_MODEL;
      languageModel = modelFor(env, model, input.sessionAffinity);
      providerKind = isModel(model) ? models[model].provider : "native";
      providerOptions = {
        "workers-ai": { reasoning_effort: input.reasoningEffort ?? "high" },
        ...(input.sessionAffinity
          ? { openai: { promptCacheKey: input.sessionAffinity } }
          : {}),
      };
    }

    const run = () =>
      generateText({
        model: languageModel,
        instructions,
        messages: history.map(message),
        tools,
        maxRetries: 0,
        ...(bounded ? { abortSignal: bounded.signal } : {}),
        ...(providerOptions ? { providerOptions } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        repairToolCall: async ({ toolCall }) => {
          const repaired = repairInput(toolCall.input);
          return repaired ? { ...toolCall, input: repaired } : null;
        },
      });
    const result = await raceWithSignal(run(), bounded?.signal);
    if (byokTransportErr) throw byokTransportErr;
    const toolCalls = result.toolCalls.flatMap((c) =>
      c.invalid ||
      !Object.hasOwn(tools, c.toolName) ||
      !c.input ||
      typeof c.input !== "object" ||
      Array.isArray(c.input)
        ? []
        : [
            {
              id: c.toolCallId,
              name: c.toolName,
              arguments: c.input as Record<string, unknown>,
            },
          ],
    );
    const { inputTokens, outputTokens, inputTokenDetails } = result.totalUsage;
    const usage = {
      inputTokens,
      outputTokens,
      cachedInputTokens: reportedCacheReads(
        providerKind,
        inputTokenDetails.cacheReadTokens,
        result.usage.raw,
      ),
    };
    return {
      content: result.text,
      finishReason: result.finishReason,
      usage: extractTokenUsage(usage),
      ...cacheEvidence(usage),
      toolCalls,
      ...(toolCalls.length !== result.toolCalls.length
        ? { rejectedToolCall: true as const }
        : {}),
    };
  } catch (err) {
    if (bounded?.signal.aborted) {
      if (bounded.signal.reason instanceof TurnCancelledError) {
        throw bounded.signal.reason;
      }
      if (bounded.signal.reason instanceof TurnTimeoutError) {
        if (byok) throw new ByokTransportError("timeout");
        throw bounded.signal.reason;
      }
    }
    if (byokTransportErr) throw byokTransportErr;
    if (!byok) throw err;
    const mapped = unwrapByokError(err);
    if (mapped) throw mapped;
    logWarn("byok_sdk_step_failed", undefined, {
      provider: byok.provider,
      errorName: err instanceof Error ? err.name : "unknown",
    });
    throw new ByokTransportError("provider_error");
  } finally {
    bounded?.cleanup();
  }
}
