import {
  AI_BYOK_FLAG,
  AnswerBodySchema,
  BYOK_CATALOG,
  type ByokChallengeInput,
  type ByokDeleteInput,
  type ByokFallbackReason,
  type ByokProvider,
  type ByokPublicSummary,
  type ByokPutInput,
  type ByokSettings,
  ByokSettingsSchema,
  type ByokTestInput,
  ByokTestResultSchema,
  PasskeyChallengeSchema,
  R,
} from "@oa/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { credentialToJSON, decodeRequestOptions } from "../auth/webauthn";
import { ApiClientError, api } from "./client";
import { normalizeAssertionForSchema } from "./systemAsks";
import { useFlag } from "./useFlag";

export const byokQk = {
  settings: (userId?: string) => ["ai", "byok", userId ?? ""] as const,
};

export const BYOK_TERMS_COPY =
  "Prompts, attachments and tool outputs go directly to the configured provider under your provider agreement. The Open Artifacts standard DPA does not cover that provider’s processing.";

/** Short display name for a provider ID (`custom` renders as `Custom` per DoR). */
export function byokProviderShortLabel(
  provider: ByokProvider,
  settings?: Pick<ByokSettings, "providers"> | null,
): string {
  if (provider === "custom") return "Custom";
  const fromCatalog =
    settings?.providers.find((p) => p.id === provider)?.label ??
    BYOK_CATALOG.find((p) => p.id === provider)?.label;
  if (fromCatalog) return fromCatalog;
  switch (provider) {
    case "anthropic":
      return "Anthropic";
    case "openai":
      return "OpenAI";
    case "openrouter":
      return "OpenRouter";
  }
}

/** Friendly model label from the provider catalog, else the raw model ID. */
export function byokModelDisplayLabel(
  provider: ByokProvider,
  modelId: string,
  settings?: Pick<ByokSettings, "providers"> | null,
): string {
  const list =
    settings?.providers.find((p) => p.id === provider)?.models ??
    BYOK_CATALOG.find((p) => p.id === provider)?.models ??
    [];
  return list.find((m) => m.id === modelId)?.label ?? modelId;
}

/** Compact composer payer cue text matching DoR (`Workspace Anthropic key · Claude Sonnet`). */
export function byokComposerCueText(
  summary: ByokPublicSummary,
  settings?: Pick<ByokSettings, "providers"> | null,
): string {
  const who = byokProviderShortLabel(summary.provider, settings);
  const model = byokModelDisplayLabel(
    summary.provider,
    summary.model,
    settings,
  );
  return `Workspace ${who} key · ${model}`;
}

/** Post-turn fallback notice text matching DoR (`Used Open Artifacts credits for this reply...`). */
export function byokFallbackNoticeText(
  reason?: ByokFallbackReason | null,
): string {
  return reason === "rate_limited"
    ? "Used Open Artifacts credits for this reply because the provider reached its rate limit."
    : "Used Open Artifacts credits for this reply because the provider was unavailable.";
}

/** Map API and network errors to sanitized user copy with zero vendor names or em dashes. */
export function byokErrorCopy(
  err: unknown,
  fallback = "Something went wrong. Check workspace settings and try again.",
): { message: string; isConflict: boolean; isUncertain: boolean } {
  if (err instanceof ApiClientError) {
    if (err.code === "no_passkey" || err.code === "passkey_cooling") {
      return {
        message:
          err.message ||
          "A registered passkey is required to change the workspace key.",
        isConflict: false,
        isUncertain: false,
      };
    }
    if (err.code === "passkey_required") {
      return {
        message: "Confirm this change with your passkey.",
        isConflict: false,
        isUncertain: false,
      };
    }
    if (err.code === "plan_required") {
      return {
        message:
          err.message ||
          "A workspace key is available on Solo, Team and Business.",
        isConflict: false,
        isUncertain: false,
      };
    }
    if (err.code === "plan_read_only") {
      return {
        message:
          err.message ||
          "Using your own model key is paused until the plan is paid.",
        isConflict: false,
        isUncertain: false,
      };
    }
    if (err.code === "conflict" || (err.status === 409 && !err.code)) {
      return {
        message: "Settings changed elsewhere. Reload before saving.",
        isConflict: true,
        isUncertain: false,
      };
    }
    if (err.code === "rate_limited" || err.status === 429) {
      return {
        message:
          err.message || "Too many connection tests. Wait a few minutes.",
        isConflict: false,
        isUncertain: false,
      };
    }
    if (err.status >= 500) {
      return {
        message: "The connection timed out. Check status before trying again.",
        isConflict: false,
        isUncertain: true,
      };
    }
    if (err.message) {
      return {
        message: err.message,
        isConflict: false,
        isUncertain: false,
      };
    }
    return { message: fallback, isConflict: false, isUncertain: false };
  }
  return {
    message: "The connection timed out. Check status before trying again.",
    isConflict: false,
    isUncertain: true,
  };
}

/**
 * Owner/admin read of `GET /api/v1/ai/byok`. Never runs when `ai.byok` is off.
 * `gcTime: 0` avoids retaining key metadata across identity switches.
 */
export function useByokSettings(enabled: boolean, userId?: string) {
  const flagOn = useFlag(AI_BYOK_FLAG);
  return useQuery({
    queryKey: byokQk.settings(userId),
    enabled: flagOn && enabled,
    retry: false,
    gcTime: 0,
    staleTime: 30_000,
    queryFn: ({ signal }) => api.get(R.aiByok, ByokSettingsSchema, signal),
  });
}

export function useByokTest() {
  return useMutation({
    mutationFn: (input: ByokTestInput) =>
      api.send("POST", R.aiByokTest, input, ByokTestResultSchema),
    retry: false,
    gcTime: 0,
  });
}

export async function saveByokSettings(
  input: ByokPutInput,
): Promise<ByokSettings> {
  return api.send("PUT", R.aiByok, input, ByokSettingsSchema);
}

export async function removeByokSettings(
  input: ByokDeleteInput,
): Promise<ByokSettings> {
  return api.send("DELETE", R.aiByok, input, ByokSettingsSchema);
}

export type ByokPasskeyResult =
  | { ok: true; assertion: unknown }
  | {
      ok: false;
      reason:
        | "cancelled"
        | "missing"
        | "cooling"
        | "unsupported"
        | "conflict"
        | "error";
      message: string;
    };

/**
 * Runs the real browser WebAuthn assertion ceremony against
 * `POST /api/v1/ai/byok/challenge`. Never spoofs an assertion.
 */
export async function obtainByokPasskeyAssertion(
  input: ByokChallengeInput,
  signal?: AbortSignal,
  onPromptReady?: () => void,
): Promise<ByokPasskeyResult> {
  if (
    typeof navigator === "undefined" ||
    !navigator.credentials ||
    typeof navigator.credentials.get !== "function"
  ) {
    return {
      ok: false,
      reason: "unsupported",
      message: "This browser does not support passkey verification.",
    };
  }
  let challengeOptions: Record<string, unknown>;
  try {
    const res = await api.send(
      "POST",
      R.aiByokChallenge,
      input,
      PasskeyChallengeSchema,
      signal,
    );
    challengeOptions = res.options;
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (signal?.aborted || name === "AbortError") {
      return {
        ok: false,
        reason: "cancelled",
        message: "Verification cancelled. Settings are unchanged.",
      };
    }
    if (err instanceof ApiClientError) {
      if (err.code === "no_passkey") {
        return {
          ok: false,
          reason: "missing",
          message:
            err.message ||
            "A registered passkey is required to change the workspace key.",
        };
      }
      if (err.code === "passkey_cooling") {
        return {
          ok: false,
          reason: "cooling",
          message:
            err.message ||
            "A registered passkey is required to change the workspace key.",
        };
      }
      if (err.code === "conflict" || (err.status === 409 && !err.code)) {
        return {
          ok: false,
          reason: "conflict",
          message: "Settings changed elsewhere. Reload before saving.",
        };
      }
      return {
        ok: false,
        reason: "error",
        message: err.message || "Could not start passkey verification.",
      };
    }
    return {
      ok: false,
      reason: "error",
      message: "Could not start passkey verification.",
    };
  }
  if (signal?.aborted) {
    return {
      ok: false,
      reason: "cancelled",
      message: "Verification cancelled. Settings are unchanged.",
    };
  }
  onPromptReady?.();
  try {
    const publicKey = decodeRequestOptions(challengeOptions);
    const cred = await navigator.credentials.get({
      publicKey,
      ...(signal ? { signal } : {}),
    });
    if (!cred) {
      return {
        ok: false,
        reason: "cancelled",
        message: "Verification cancelled. Settings are unchanged.",
      };
    }
    const rawJson = credentialToJSON(cred as PublicKeyCredential);
    const parsed = AnswerBodySchema.shape.assertion.safeParse(
      normalizeAssertionForSchema(rawJson),
    );
    if (!parsed.success || !parsed.data) {
      return {
        ok: false,
        reason: "error",
        message: "The passkey response was invalid. Settings are unchanged.",
      };
    }
    return { ok: true, assertion: parsed.data };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (
      signal?.aborted ||
      name === "AbortError" ||
      name === "NotAllowedError"
    ) {
      return {
        ok: false,
        reason: "cancelled",
        message: "Verification cancelled. Settings are unchanged.",
      };
    }
    return {
      ok: false,
      reason: "error",
      message: "The passkey prompt failed. Settings are unchanged.",
    };
  }
}
