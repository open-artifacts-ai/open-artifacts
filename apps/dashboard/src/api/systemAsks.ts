import {
  AnswerBodySchema,
  R,
  type SystemAsk,
  type SystemAskAnswerBody,
  SystemAskSchema,
} from "@oa/shared";
import { z } from "zod";
import { credentialToJSON, decodeRequestOptions } from "../auth/webauthn";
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
): Promise<SystemAskChallengeResponse> {
  return api.send(
    "POST",
    R.systemAskChallenge(id),
    { optionId },
    SystemAskChallengeResponseSchema,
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
 * Result of executing the real browser WebAuthn assertion ceremony against
 * `POST /api/v1/me/system-asks/:id/challenge`. Never spoofs an assertion.
 */
export type PasskeyPromptResult =
  | { ok: true; assertion: SystemAskAssertion }
  | {
      ok: false;
      reason: "cancelled" | "missing" | "cooling" | "unsupported" | "error";
      message: string;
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
    challenge = await requestSystemAskChallenge(id, optionId);
  } catch (err) {
    if (err instanceof ApiClientError) {
      if (err.code === "no_passkey") {
        return {
          ok: false,
          reason: "missing",
          message:
            "A registered passkey is required. This request is still pending.",
        };
      }
      if (err.code === "passkey_cooling") {
        return {
          ok: false,
          reason: "cooling",
          message:
            err.message ||
            "A registered passkey is required. This request is still pending.",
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
    const parsed = AnswerBodySchema.shape.assertion.safeParse(
      credentialToJSON(cred as PublicKeyCredential),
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
