// #5725 Slice 2: personal inbound email capture address API hooks.
// Gated strictly behind Quonfig flag `capture.email` (default false).
// Never call these hooks unless `useFlag(CAPTURE_EMAIL_FLAG)` is true and the
// caller is an uncapped interactive member.

import {
  type EmailCaptureConfig,
  EmailCaptureConfigSchema,
  type EmailCapturePutInput,
  R,
} from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./client";
import { useOptimisticMutation } from "./optimistic";

export const EMAIL_CAPTURE_KEY = ["capture", "email"] as const;

export function useEmailCapture(enabled: boolean) {
  return useQuery({
    queryKey: EMAIL_CAPTURE_KEY,
    queryFn: ({ signal }) =>
      api.get(R.captureEmail, EmailCaptureConfigSchema, signal),
    enabled,
    // 404 (flag off) and 403 (guest/capped) will not recover on retry.
    retry: false,
  });
}

/**
 * Optimistically toggles `enabled` and/or `senderPolicy`.
 * Never spoofs server-generated `address` or `rotatedAt`; the server response
 * replaces the cached entry in full on success, and failures roll back cleanly.
 */
export function useUpdateEmailCapture() {
  return useOptimisticMutation<EmailCapturePutInput, EmailCaptureConfig>({
    scope: "capture-email",
    mutationFn: (input) =>
      api.send("PUT", R.captureEmail, input, EmailCaptureConfigSchema),
    edit: (edit, input) => {
      edit<EmailCaptureConfig>(EMAIL_CAPTURE_KEY, (data, result) => {
        if (result) return result;
        return {
          ...data,
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.senderPolicy !== undefined
            ? { senderPolicy: input.senderPolicy }
            : {}),
        };
      });
    },
  });
}

/**
 * Rotates the personal capture email token.
 * Deliberately NOT optimistic: never spoof a server-generated address before
 * confirmation from `POST /api/v1/capture/email/rotate`.
 */
export function useRotateEmailCapture() {
  const qc = useQueryClient();
  return useMutation({
    scope: { id: "capture-email" },
    mutationFn: () =>
      api.send(
        "POST",
        R.captureEmailRotate,
        undefined,
        EmailCaptureConfigSchema,
      ),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: EMAIL_CAPTURE_KEY, exact: true });
    },
    onSuccess: (config) => {
      qc.setQueryData(EMAIL_CAPTURE_KEY, config);
    },
  });
}
