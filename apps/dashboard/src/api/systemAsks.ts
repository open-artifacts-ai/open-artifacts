import {
  AnswerBodySchema,
  R,
  type SystemAsk,
  type SystemAskAnswerBody,
  SystemAskSchema,
} from "@oa/shared";
import { z } from "zod";
import {
  credentialToJSON,
  decodeRequestOptions,
  sameOriginUrl,
} from "../auth/webauthn";
import { ApiClientError, api } from "./client";

export const SystemAskChallengeResponseSchema = z.object({
  options: z.record(z.string(), z.unknown()),
  expiresAt: z.string(),
});
export type SystemAskChallengeResponse = z.infer<
  typeof SystemAskChallengeResponseSchema
>;

export const SystemAskAnswerResponseSchema = z.object({
  systemAsk: SystemAskSchema,
  result: z.record(z.string(), z.unknown()),
});
export type SystemAskAnswerResponse = z.infer<
  typeof SystemAskAnswerResponseSchema
>;

export async function fetchSystemAsk(
  id: string,
  signal?: AbortSignal,
): Promise<SystemAsk> {
  return api.get(R.systemAsk(id), SystemAskSchema, signal);
}

export async function requestSystemAskChallenge(
  id: string,
  optionId: string,
  signal?: AbortSignal,
): Promise<SystemAskChallengeResponse> {
  return api.send(
    "POST",
    R.systemAskChallenge(id),
    { optionId },
    SystemAskChallengeResponseSchema,
    signal,
  );
}

export async function submitSystemAskAnswer(
  id: string,
  body: SystemAskAnswerBody,
): Promise<SystemAskAnswerResponse> {
  return api.send(
    "POST",
    R.systemAskAnswer(id),
    body,
    SystemAskAnswerResponseSchema,
  );
}

export type SystemAskAssertion = NonNullable<SystemAskAnswerBody["assertion"]>;

/**
 * Normalize PublicKeyCredential.toJSON() output to the exact strict
 * PasskeyAssertionSchema shape, omitting empty-string userHandle ("") and any
 * unknown WebAuthn L3 fields before validation.
 */
export function normalizeAssertionForSchema(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: raw.id,
    rawId: raw.rawId,
    type: raw.type,
  };
  if (
    raw.authenticatorAttachment === "platform" ||
    raw.authenticatorAttachment === "cross-platform" ||
    raw.authenticatorAttachment === null
  ) {
    out.authenticatorAttachment = raw.authenticatorAttachment;
  }
  if (
    raw.clientExtensionResults &&
    typeof raw.clientExtensionResults === "object" &&
    !Array.isArray(raw.clientExtensionResults)
  ) {
    out.clientExtensionResults = raw.clientExtensionResults;
  }
  if (raw.response && typeof raw.response === "object") {
    const resp = raw.response as Record<string, unknown>;
    const normalizedResp: Record<string, unknown> = {
      clientDataJSON: resp.clientDataJSON,
      authenticatorData: resp.authenticatorData,
      signature: resp.signature,
    };
    if (typeof resp.userHandle === "string" && resp.userHandle.length > 0) {
      normalizedResp.userHandle = resp.userHandle;
    } else if (resp.userHandle === null) {
      normalizedResp.userHandle = null;
    }
    out.response = normalizedResp;
  }
  return out;
}

/** This site's login step from a `reauth_required` refusal, else null. */
export function reauthUrlOf(err: unknown): string | null {
  if (!(err instanceof ApiClientError) || err.code !== "reauth_required")
    return null;
  return sameOriginUrl(
    (err.details as { reauthUrl?: unknown } | undefined)?.reauthUrl,
  );
}

/**
 * Result of executing the real browser WebAuthn assertion ceremony against
 * `POST /api/v1/me/system-asks/:id/challenge`. Never spoofs an assertion.
 */
export type PasskeyPromptResult =
  | { ok: true; assertion: SystemAskAssertion }
  | {
      ok: false;
      reason: "cancelled" | "missing" | "cooling" | "unsupported" | "error";
      message: string;
      code?: string;
      status?: number;
      /** The forced login a sign-in change needs before its passkey. */
      reauthUrl?: string;
    };

export async function obtainSystemAskPasskeyAssertion(
  id: string,
  optionId: string,
  signal?: AbortSignal,
  onPromptReady?: () => void,
): Promise<PasskeyPromptResult> {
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
  let challenge: SystemAskChallengeResponse;
  try {
    challenge = await requestSystemAskChallenge(id, optionId, signal);
  } catch (err) {
    const errName = err instanceof Error ? err.name : "";
    if (signal?.aborted || errName === "AbortError") {
      return {
        ok: false,
        reason: "cancelled",
        message: "Verification cancelled. No change was made.",
      };
    }
    if (err instanceof ApiClientError) {
      if (err.code === "no_passkey") {
        return {
          ok: false,
          reason: "missing",
          message:
            "A registered passkey is required. This request is still pending.",
          code: err.code,
          status: err.status,
        };
      }
      if (err.code === "passkey_cooling") {
        return {
          ok: false,
          reason: "cooling",
          message:
            err.message ||
            "A registered passkey is required. This request is still pending.",
          code: err.code,
          status: err.status,
        };
      }
      const reauthUrl = reauthUrlOf(err);
      return {
        ok: false,
        reason: "error",
        message: err.message || "Could not start passkey verification.",
        code: err.code,
        status: err.status,
        ...(reauthUrl ? { reauthUrl } : {}),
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
      message: "Verification cancelled. No change was made.",
    };
  }
  onPromptReady?.();
  try {
    const publicKey = decodeRequestOptions(challenge.options);
    const cred = await navigator.credentials.get({
      publicKey,
      ...(signal ? { signal } : {}),
    });
    if (!cred) {
      return {
        ok: false,
        reason: "cancelled",
        message: "Verification cancelled. No change was made.",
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
        message: "The passkey response was invalid. No change was made.",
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
        message: "Verification cancelled. No change was made.",
      };
    }
    return {
      ok: false,
      reason: "error",
      message: "The passkey prompt failed. No change was made.",
    };
  }
}
