import {
  R,
  SUPPORT_ACCESS_GRANT_TTL_MS,
  SupportAccessExitResponseSchema,
  type SupportAccessStatus,
  SupportAccessStatusSchema,
} from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./client";

export const qkSupportAccess = ["me-support-access"] as const;

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Formats an ISO timestamp as "26 Dec, 14:00 UTC" (matching DoR J9yzBFEWY1qt38YW v1 verbatim). */
export function formatSupportAccessUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;
}

/** Formats remaining milliseconds as "MM:SS" (clamped >= 00:00). */
export function formatCountdownMmSs(
  expiresAtIso: string,
  nowMs: number,
): string {
  const target = Date.parse(expiresAtIso);
  if (Number.isNaN(target)) return "00:00";
  const remainingSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${pad2(mins)}:${pad2(secs)}`;
}

export function useSupportAccessStatus(enabled: boolean) {
  return useQuery({
    queryKey: qkSupportAccess,
    queryFn: ({ signal }) =>
      api.get(R.meSupportAccess, SupportAccessStatusSchema, signal),
    enabled,
    staleTime: 15_000,
  });
}

const OFF_STATUS: SupportAccessStatus = {
  state: "off",
  grantId: null,
  expiresAt: null,
  impersonationExpiresAt: null,
  lastViewedAt: null,
  lastDurationMinutes: null,
};

export function useAllowSupportAccess() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.send("POST", R.meSupportAccess, undefined, SupportAccessStatusSchema),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: qkSupportAccess });
      const previous = qc.getQueryData<SupportAccessStatus>(qkSupportAccess);
      const optimistic: SupportAccessStatus = {
        state: "granted",
        grantId: previous?.grantId ?? null,
        expiresAt: new Date(
          Date.now() + SUPPORT_ACCESS_GRANT_TTL_MS,
        ).toISOString(),
        impersonationExpiresAt: null,
        lastViewedAt: null,
        lastDurationMinutes: null,
      };
      qc.setQueryData(qkSupportAccess, optimistic);
      return { previous };
    },
    onSuccess: (data) => {
      qc.setQueryData(qkSupportAccess, data);
    },
    onError: (_err, _vars, ctx) => {
      qc.setQueryData(qkSupportAccess, ctx?.previous ?? OFF_STATUS);
      void qc.invalidateQueries({ queryKey: qkSupportAccess });
    },
  });
}

export function useRevokeSupportAccess() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.send(
        "DELETE",
        R.meSupportAccess,
        undefined,
        SupportAccessStatusSchema,
      ),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: qkSupportAccess });
      const previous = qc.getQueryData<SupportAccessStatus>(qkSupportAccess);
      const wasLive = previous?.state === "live";
      const optimistic: SupportAccessStatus = wasLive
        ? {
            state: "used",
            grantId: previous?.grantId ?? null,
            expiresAt: null,
            impersonationExpiresAt: null,
            lastViewedAt: new Date().toISOString(),
            lastDurationMinutes: 1,
          }
        : OFF_STATUS;
      qc.setQueryData(qkSupportAccess, optimistic);
      return { previous };
    },
    onSuccess: (data) => {
      qc.setQueryData(qkSupportAccess, data);
    },
    onError: (_err, _vars, ctx) => {
      qc.setQueryData(qkSupportAccess, ctx?.previous ?? OFF_STATUS);
      void qc.invalidateQueries({ queryKey: qkSupportAccess });
    },
  });
}

export function useExitImpersonation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.send(
        "POST",
        R.supportAccessExit,
        undefined,
        SupportAccessExitResponseSchema,
      ),
    onSuccess: () => {
      qc.clear();
    },
  });
}
