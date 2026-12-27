import {
  type ByokProvider,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_DEFAULT_REASONING_EFFORT,
  type HostedAiTokenUsage,
} from "@oa/shared";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logError } from "../log.js";
import { createStepSignal, isTurnAbortError, raceWithSignal } from "./abort.js";
import type { ByokErrorKind } from "./byok-endpoint.js";

export type AiRole = "system" | "user" | "assistant" | "tool";

export type AiToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
};

export type AiUserPart =
  | { type: "text"; text: string }
  | {
      type: "image";
      mediaType: "image/jpeg" | "image/png" | "image/webp" | "image/gif";
      image: string;
    };

export type AiMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | AiUserPart[] }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    }
  | {
      role: "tool";
      tool_call_id: string;
      name: string;
      content: string;
    };

export type AiToolDefinition = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export type ByokRouteMeta = {
  payer: "byok";
  provider: ByokProvider;
  endpoint: string;
  model: string;
  revision: number;
  fallbackToOaCredits: boolean;
};

export type WorkersAiChatInput = {
  messages: AiMessage[];
  tools?: AiToolDefinition[];
  model?: string;
  reasoningEffort?: "low" | "medium" | "high";
  maxTokens?: number;
  /** Opaque and the same for every step of a turn, so a provider can route the
   * turn to the replica that holds its prompt prefix. Never identifies anyone. */
  sessionAffinity?: string;
  /** Server-internal BYOK routing metadata (never contains the raw key). */
  byok?: ByokRouteMeta;
  /** Invoking user ID for live membership recheck immediately before a BYOK step. */
  userId?: string;
  /** Per-call wall-clock timeout in ms (serializable across DO RPC, #6029). */
  timeoutMs?: number;
  /** Optional library run ID so an in-flight DO step can be aborted on Stop (#6029). */
  runId?: string;
};

export type WorkersAiChatResult = {
  content: string;
  toolCalls: AiToolCall[];
  usage: HostedAiTokenUsage;
  /** The provider gave no cache counter. `cachedInputTokens` is 0 by default,
   * not because it confirmed a miss. */
  cacheUnreported?: true;
  finishReason: string | null;
  /** Preserve evidence of a call even when its payload cannot be forwarded. */
  rejectedToolCall?: true;
};

export type StepFailure = {
  ok: false;
  error: {
    kind: ByokErrorKind;
    status?: number;
    message: string;
    canFallback: boolean;
  };
};

export type StepOutcome = (WorkersAiChatResult & { ok?: true }) | StepFailure;

type WorkersAiRunner = {
  run(
    model: string,
    input: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
};

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    return 0;
  return Math.floor(value);
}

function cachedCounter(u: Record<string, unknown>): unknown {
  const details = (value: unknown) =>
    value && typeof value === "object"
      ? (value as Record<string, unknown>).cached_tokens
      : undefined;
  return (
    u.cached_input_tokens ??
    u.cachedInputTokens ??
    u.cached_tokens ??
    details(u.prompt_tokens_details) ??
    details(u.input_tokens_details)
  );
}

/** Tells a missing or unusable cache counter apart from a confirmed 0. */
export function cacheEvidence(
  raw: unknown,
): Pick<WorkersAiChatResult, "cacheUnreported"> {
  const counter =
    raw && typeof raw === "object"
      ? cachedCounter(raw as Record<string, unknown>)
      : undefined;
  return typeof counter === "number" && Number.isFinite(counter) && counter >= 0
    ? {}
    : { cacheUnreported: true };
}

/** Extracts normalized `(inputTokens, cachedInputTokens, outputTokens)` from OpenAI or Workers AI usage objects. */
export function extractTokenUsage(raw: unknown): HostedAiTokenUsage {
  if (!raw || typeof raw !== "object") {
    return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  }
  const u = raw as Record<string, unknown>;
  const inputTokens = nonNegInt(
    u.input_tokens ?? u.prompt_tokens ?? u.inputTokens,
  );
  const outputTokens = nonNegInt(
    u.output_tokens ?? u.completion_tokens ?? u.outputTokens,
  );
  const cachedInputTokens = Math.min(nonNegInt(cachedCounter(u)), inputTokens);
  return { inputTokens, cachedInputTokens, outputTokens };
}

function parseToolArgs(raw: unknown): {
  parsed: Record<string, unknown>;
  rawStr?: string;
} {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { parsed: raw as Record<string, unknown> };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { parsed: {}, rawStr: raw };
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return { parsed: value as Record<string, unknown>, rawStr: raw };
      }
      return { parsed: {}, rawStr: raw };
    } catch {
      return { parsed: {}, rawStr: raw };
    }
  }
  return { parsed: {} };
}

function normalizeToolCalls(
  rawCalls: unknown,
): Pick<WorkersAiChatResult, "toolCalls" | "rejectedToolCall"> {
  if (!Array.isArray(rawCalls))
    return rawCalls == null
      ? { toolCalls: [] }
      : { toolCalls: [], rejectedToolCall: true };
  const out: AiToolCall[] = [];
  for (let i = 0; i < rawCalls.length; i++) {
    const entry = rawCalls[i];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const fn =
      rec.function && typeof rec.function === "object"
        ? (rec.function as Record<string, unknown>)
        : undefined;
    const name =
      typeof fn?.name === "string"
        ? fn.name
        : typeof rec.name === "string"
          ? rec.name
          : "";
    if (!name) continue;
    const id =
      typeof rec.id === "string" && rec.id.trim() ? rec.id : `call_${i + 1}`;
    const { parsed, rawStr } = parseToolArgs(
      fn?.arguments ?? rec.arguments ?? {},
    );
    out.push({
      id,
      name,
      arguments: parsed,
      ...(rawStr !== undefined ? { rawArguments: rawStr } : {}),
    });
  }
  return out.length === rawCalls.length
    ? { toolCalls: out }
    : { toolCalls: out, rejectedToolCall: true };
}

/** Parses both OpenAI chat-completions and Workers AI native response envelopes. */
export function parseWorkersAiResponse(raw: unknown): WorkersAiChatResult {
  if (!raw || typeof raw !== "object") {
    return {
      content: "",
      toolCalls: [],
      usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      cacheUnreported: true,
      finishReason: null,
    };
  }
  const obj = raw as Record<string, unknown>;
  const usage = extractTokenUsage(obj.usage);
  const evidence = cacheEvidence(obj.usage);

  // OpenAI-compatible envelope: { choices: [{ message: { content, tool_calls }, finish_reason }], usage }
  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const first = obj.choices[0] as Record<string, unknown> | undefined;
    const msg =
      first?.message && typeof first.message === "object"
        ? (first.message as Record<string, unknown>)
        : undefined;
    const content = typeof msg?.content === "string" ? msg.content : "";
    const calls = normalizeToolCalls(msg?.tool_calls);
    const finishReason =
      typeof first?.finish_reason === "string" ? first.finish_reason : null;
    return { content, ...calls, usage, ...evidence, finishReason };
  }

  // Native Workers AI envelope: { response, tool_calls, usage }
  const content = typeof obj.response === "string" ? obj.response : "";
  const calls = normalizeToolCalls(obj.tool_calls);
  return {
    content,
    ...calls,
    usage,
    ...evidence,
    finishReason:
      typeof obj.finish_reason === "string"
        ? obj.finish_reason
        : calls.toolCalls.length > 0
          ? "tool_calls"
          : "stop",
  };
}

/** Invokes Workers AI (optionally routed via Cloudflare AI Gateway when AI_GATEWAY_ID is set). */
export async function invokeWorkersAiChat(
  env: Env,
  input: WorkersAiChatInput,
  signal?: AbortSignal,
): Promise<WorkersAiChatResult> {
  const ai = env.AI as unknown as WorkersAiRunner | undefined;
  if (!ai || typeof ai.run !== "function") {
    throw new ApiError(
      "ai_unavailable",
      "Hosted AI is currently unavailable on this instance.",
    );
  }
  const model = input.model ?? HOSTED_AI_DEFAULT_MODEL;
  const payload: Record<string, unknown> = {
    messages: input.messages.map((m) => {
      const { role, content } = m;
      return role === "user" && Array.isArray(content)
        ? {
            role,
            content: content.map((p) =>
              p.type === "text"
                ? p
                : {
                    type: "image_url",
                    image_url: { url: `data:${p.mediaType};base64,${p.image}` },
                  },
            ),
          }
        : m;
    }),
    reasoning_effort:
      input.reasoningEffort ?? HOSTED_AI_DEFAULT_REASONING_EFFORT,
    ...(input.maxTokens !== undefined ? { max_tokens: input.maxTokens } : {}),
    ...(input.tools && input.tools.length > 0
      ? { tools: input.tools, tool_choice: "auto" }
      : {}),
  };
  const gatewayId = env.AI_GATEWAY_ID?.trim();
  // The same options provider.ts sends: never replay a stored response.
  const options =
    gatewayId || input.sessionAffinity
      ? {
          ...(gatewayId ? { gateway: { id: gatewayId, skipCache: true } } : {}),
          ...(input.sessionAffinity
            ? { extraHeaders: { "x-session-affinity": input.sessionAffinity } }
            : {}),
        }
      : undefined;
  const bounded =
    signal || input.timeoutMs !== undefined
      ? createStepSignal(signal, input.timeoutMs)
      : null;
  let raw: unknown;
  try {
    const call = options
      ? ai.run(model, payload, options)
      : ai.run(model, payload);
    raw = await raceWithSignal(call, bounded?.signal);
  } catch (err) {
    if (isTurnAbortError(err)) throw err;
    logError("hosted_ai_run_failed", err, { model });
    throw new ApiError(
      "ai_unavailable",
      "Hosted AI is temporarily unavailable. Please try again.",
    );
  } finally {
    bounded?.cleanup();
  }
  return parseWorkersAiResponse(raw);
}
