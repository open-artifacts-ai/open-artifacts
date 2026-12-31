import {
  AI_FRONTIER_MODELS_FLAG,
  AI_MODEL_CREDIT_WEIGHTS,
  type AiCreditsAutoReloadPatch,
  AiCreditsAutoReloadViewSchema,
  type AiCreditsCheckoutInput,
  AiCreditsCheckoutResponseSchema,
  AiCreditsSyncResponseSchema,
  type AiCreditsView,
  AiCreditsViewSchema,
  type AiModelCreditFamily,
  type ArtifactAgent,
  type AssistantModelPref,
  AssistantModelPrefSchema,
  type CommentAuthor,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  type HostedAiAskInput,
  HostedAiAskResultSchema,
  type HostedAiCreditsExhaustedDetails,
  HostedAiCreditsExhaustedDetailsSchema,
  type HostedAiModel,
  type HostedAiStatusPhase,
  hostedAiModelFamilyOf,
  type LibraryAvailability,
  R,
} from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { isEmbed } from "../embed";
import { ApiClientError, api } from "./client";
import { commentsKey } from "./comments";
import { activityKey } from "./connectors";
import {
  libraryAssistantQk,
  useLibraryAvailabilityQuery,
} from "./libraryAssistant";
import { useFlag, useMePassiveQuery } from "./useFlag";

export const aiQk = {
  credits: ["billing", "ai-credits"] as const,
  assistantModel: (userId?: string) =>
    ["ai", "assistant-model", userId ?? ""] as const,
};

export type AiStatusFrame = {
  agentKey: string;
  threadId?: string;
  phase: HostedAiStatusPhase | string;
  label: string;
  model?: string;
  active: boolean;
};

/** Model metadata ordered for picker surfaces; credit weights come from shared/server constants. */
export interface HostedAiModelOption {
  key: AiModelCreditFamily;
  name: string;
  shortName: string;
  description: string;
  paidOnly: boolean;
  /** Phase 1 runs DeepSeek v4.1 Flash only; frontier options display the locked rate ladder as Coming soon. */
  comingSoon?: boolean;
}

export const HOSTED_AI_MODEL_OPTIONS: readonly HostedAiModelOption[] = [
  {
    key: "deepseek",
    name: "DeepSeek v4.1 Flash",
    shortName: "DeepSeek v4.1 Flash",
    description: "Default workhorse · High reasoning effort",
    paidOnly: false,
  },
  {
    key: "luna",
    name: "Luna",
    shortName: "Luna",
    description: "Fast multimodal reasoning and design feedback",
    paidOnly: true,
    comingSoon: true,
  },
  {
    key: "terra",
    name: "GPT Terra",
    shortName: "GPT Terra",
    description: "Deep planning, structured analysis, and reviews",
    paidOnly: true,
    comingSoon: true,
  },
  {
    key: "sonnet",
    name: "Sonnet 5.5",
    shortName: "Sonnet 5.5",
    description: "Frontier writing, synthesis, and coding",
    paidOnly: true,
    comingSoon: true,
  },
] as const;

export function getHostedAiModelOption(
  key: AiModelCreditFamily = "deepseek",
): HostedAiModelOption {
  return (
    HOSTED_AI_MODEL_OPTIONS.find((m) => m.key === key) ??
    HOSTED_AI_MODEL_OPTIONS[0]
  );
}

/** Resolve a server model ID or family key into a product-native display name. */
export function resolveHostedAiModelName(model?: string | null): string {
  if (!model) return HOSTED_AI_MODEL_OPTIONS[0].name;
  const lower = model.toLowerCase();
  if (lower.includes("deepseek")) return "DeepSeek v4.1 Flash";
  if (lower.includes("sonnet")) return "Sonnet 5.5";
  if (lower.includes("terra")) return "GPT Terra";
  if (lower.includes("luna")) return "Luna";
  const last = model.split("/").pop() || model;
  return last;
}

export function formatModelBadge(
  hosted: boolean,
  model?: string | null,
): string {
  const prefix = hosted ? "Hosted" : "Self-hosted";
  return `${prefix} · ${resolveHostedAiModelName(model)}`;
}

export function formatCreditCount(credits: number): string {
  const safe = Math.max(0, Math.floor(credits));
  return `${safe.toLocaleString("en-US")} ${safe === 1 ? "credit" : "credits"}`;
}

export function modelWeightOf(
  key: AiModelCreditFamily,
  weights?: Partial<Record<AiModelCreditFamily, number>>,
): number {
  const fromServer = weights?.[key];
  if (
    typeof fromServer === "number" &&
    Number.isFinite(fromServer) &&
    fromServer > 0
  ) {
    return Math.floor(fromServer);
  }
  return AI_MODEL_CREDIT_WEIGHTS[key];
}

export function isHostedAiAgent(
  a: Pick<ArtifactAgent, "key" | "hosted"> | null | undefined,
): boolean {
  if (!a) return false;
  return a.hosted === true || a.key === HOSTED_AI_AGENT_KEY;
}

export function isHostedAiAuthor(
  a: Pick<CommentAuthor, "kind" | "hosted"> | null | undefined,
): boolean {
  if (!a) return false;
  return a.kind === "agent" && a.hosted === true;
}

export function parseCreditsExhaustedError(
  err: unknown,
): HostedAiCreditsExhaustedDetails | null {
  if (!(err instanceof ApiClientError)) return null;
  if (err.code !== "hosted_ai_credits_exhausted" && err.status !== 402) {
    return null;
  }
  const parsed = HostedAiCreditsExhaustedDetailsSchema.safeParse(err.details);
  return parsed.success ? parsed.data : null;
}

export function isCreditsExhaustedError(err: unknown): boolean {
  if (!(err instanceof ApiClientError)) return false;
  return (
    err.code === "hosted_ai_credits_exhausted" ||
    err.code === "insufficient_credits" ||
    err.status === 402
  );
}

/** True when the error indicates a self-hosted AI quota/rate/availability refusal. */
export function isSelfHostedAiLimitError(err: unknown): boolean {
  if (!(err instanceof ApiClientError)) return false;
  return (
    err.code === "ai_unavailable" ||
    err.code === "rate_limited" ||
    err.status === 429 ||
    err.status === 503
  );
}

/** Fetch the workspace's hosted AI credit balance, allowance, auto-reload config, and ledger. */
export function useAiCredits(enabled: boolean, limit = 20) {
  return useQuery({
    queryKey: aiQk.credits,
    enabled,
    staleTime: 30_000,
    queryFn: () => {
      const qs = limit ? `?limit=${encodeURIComponent(String(limit))}` : "";
      return api.get(`/api/v1/billing/ai-credits${qs}`, AiCreditsViewSchema);
    },
  });
}

/** Create a Stripe Checkout session for a prepaid AI credit pack ($10 or $24). */
export function useAiCreditsCheckout() {
  return useMutation({
    mutationFn: (input: AiCreditsCheckoutInput) =>
      api.send(
        "POST",
        "/api/v1/billing/ai-credits/checkout",
        input,
        AiCreditsCheckoutResponseSchema,
      ),
  });
}

/** Explicitly sync confirmed prepaid credit grants after Stripe Checkout return. */
export function useAiCreditsSync() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.send(
        "POST",
        "/api/v1/billing/ai-credits/sync",
        {},
        AiCreditsSyncResponseSchema,
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: aiQk.credits });
    },
  });
}

/** Update auto-reload settings optimistically, reconcile from response, and roll back on error. */
export function useAiCreditsAutoReload() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: AiCreditsAutoReloadPatch) =>
      api.send(
        "PATCH",
        "/api/v1/billing/ai-credits/auto-reload",
        patch,
        AiCreditsAutoReloadViewSchema,
      ),
    onMutate: async (patch) => {
      await qc.cancelQueries({ queryKey: aiQk.credits });
      const prev = qc.getQueryData<AiCreditsView>(aiQk.credits);
      if (prev) {
        qc.setQueryData<AiCreditsView>(aiQk.credits, {
          ...prev,
          autoReload: {
            ...prev.autoReload,
            enabled: patch.enabled,
            ...(patch.thresholdMicroUsd !== undefined
              ? { thresholdMicroUsd: patch.thresholdMicroUsd }
              : {}),
            ...(patch.packUsd !== undefined ? { packUsd: patch.packUsd } : {}),
            ...(patch.monthlyCapMicroUsd !== undefined
              ? { monthlyCapMicroUsd: patch.monthlyCapMicroUsd }
              : {}),
          },
        });
      }
      return { prev };
    },
    onError: (_err, _patch, ctx) => {
      if (ctx?.prev) {
        qc.setQueryData(aiQk.credits, ctx.prev);
      }
    },
    onSuccess: (nextAutoReload) => {
      qc.setQueryData<AiCreditsView | undefined>(aiQk.credits, (cur) =>
        cur ? { ...cur, autoReload: nextAutoReload } : cur,
      );
    },
  });
}

/** True when a comment text clearly indicates a hosted AI credit exhaustion reply. */
export function isCreditsExhaustedMessage(
  body: string | null | undefined,
): boolean {
  if (!body) return false;
  return /(?:hosted )?ai credits.*exhausted|out of (?:hosted )?ai credits|insufficient (?:ai )?credits|hosted_ai_credits_exhausted|credit balance.*(?:0|exhausted|empty)/i.test(
    body,
  );
}

/** Invoke the built-in assistant on an existing artifact or Live Doc (supports real AbortSignal cancellation). */
export function useHostedAiAsk(artifactId: string) {
  const me = useMePassiveQuery().data;
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      signal,
      ...input
    }: HostedAiAskInput & { signal?: AbortSignal }) =>
      api.send(
        "POST",
        `/api/v1/artifacts/${encodeURIComponent(artifactId)}/ai/ask`,
        input,
        HostedAiAskResultSchema,
        signal,
      ),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["ai", "personal-credits"] });
    },
    onSuccess: ({ commentId, connectorTrace, connectorPrompt }) => {
      if (
        me?.flags["ai.connectors"] &&
        commentId &&
        (connectorTrace || connectorPrompt)
      ) {
        qc.setQueryData(activityKey(me.user.id, artifactId, commentId), {
          connectorTrace,
          connectorPrompt,
        });
      }
      void qc.invalidateQueries({ queryKey: commentsKey(artifactId) });
      void qc.invalidateQueries({ queryKey: aiQk.credits });
    },
  });
}

/** True when both `agents.hosted_ai` and `ai.frontier_models` are ON (#6142). */
export function useAssistantFrontierModelsOn(): boolean {
  const hostedAiOn = useFlag(HOSTED_AI_FLAG);
  const frontierOn = useFlag(AI_FRONTIER_MODELS_FLAG);
  return hostedAiOn && frontierOn;
}

/**
 * Reads the signed-in member's default hosted Assistant model preference (#6142).
 * Makes zero network requests when `ai.frontier_models` is OFF, self-hosted,
 * embedded, or ineligible, and safely clamps paid-only models to `"deepseek"`
 * when on a free/trial tier.
 */
export function useAssistantDefaultModel(active = true) {
  const frontierOn = useAssistantFrontierModelsOn();
  const meQuery = useMePassiveQuery();
  const me401 =
    meQuery.error instanceof ApiClientError && meQuery.error.status === 401;
  const me = me401 ? undefined : meQuery.data;
  const hosted = me?.instance.hosted === true;
  const planTier = me?.instance.billing?.tier ?? "free";
  const isPaidPlan =
    planTier === "solo" || planTier === "team" || planTier === "business";
  const eligible =
    active &&
    frontierOn &&
    hosted &&
    !isEmbed() &&
    me?.canConnect === true &&
    me.user.role !== "guest";
  const query = useQuery<AssistantModelPref>({
    queryKey: aiQk.assistantModel(me?.user.id),
    enabled: eligible,
    retry: false,
    staleTime: 60_000,
    queryFn: ({ signal }) =>
      api.get(R.assistantModel, AssistantModelPrefSchema, signal),
  });
  const libAvail = useLibraryAvailabilityQuery(
    eligible && !query.data && !query.isError,
  );
  const rawModel: HostedAiModel = !frontierOn
    ? HOSTED_AI_DEFAULT_MODEL
    : (query.data?.model ??
      libAvail.query.data?.defaultModel ??
      HOSTED_AI_DEFAULT_MODEL);
  const rawFamily = hostedAiModelFamilyOf(rawModel);
  const clamped =
    !frontierOn || (!isPaidPlan && getHostedAiModelOption(rawFamily).paidOnly);
  const family: AiModelCreditFamily = clamped ? "deepseek" : rawFamily;
  const model: HostedAiModel = clamped ? HOSTED_AI_DEFAULT_MODEL : rawModel;
  return {
    model,
    family,
    frontierOn,
    isPaidPlan,
    eligible,
    query,
  };
}

/**
 * Optimistically persists the member's default hosted Assistant model in
 * `assistant_prefs.model`, reconciles from the server response, and rolls back
 * cleanly on error (#6142). Uses a monotonic request sequence so stale
 * responses or late failures from superseded clicks never overwrite newer
 * selections or clobber unrelated Library availability fields.
 */
export function useUpdateAssistantDefaultModel(
  userId?: string,
  opts?: { onRollbackError?: (err: unknown) => void },
) {
  const qc = useQueryClient();
  const lastUserIdRef = useRef(userId);
  const seqRef = useRef(0);
  const highestResolvedSeqRef = useRef(0);
  const inFlightRef = useRef(0);
  const confirmedRef = useRef<AssistantModelPref | null>(null);
  const onRollbackErrorRef = useRef(opts?.onRollbackError);
  onRollbackErrorRef.current = opts?.onRollbackError;

  if (lastUserIdRef.current !== userId) {
    lastUserIdRef.current = userId;
    seqRef.current = 0;
    highestResolvedSeqRef.current = 0;
    inFlightRef.current = 0;
    confirmedRef.current = null;
  }

  return useMutation({
    mutationFn: (model: HostedAiModel) =>
      api.send("PATCH", R.assistantModel, { model }, AssistantModelPrefSchema),
    onMutate: async (model) => {
      const targetUserId = userId;
      const seq = ++seqRef.current;
      const modelKey = aiQk.assistantModel(targetUserId);
      const libKey = [
        ...libraryAssistantQk,
        "availability",
        targetUserId,
      ] as const;
      if (inFlightRef.current === 0) {
        const currentPref = qc.getQueryData<AssistantModelPref>(modelKey);
        const currentLib = qc.getQueryData<LibraryAvailability>(libKey);
        confirmedRef.current =
          currentPref ??
          (currentLib?.defaultModel
            ? { model: currentLib.defaultModel, updatedAt: null }
            : { model: HOSTED_AI_DEFAULT_MODEL, updatedAt: null });
      }
      inFlightRef.current += 1;
      await qc.cancelQueries({ queryKey: modelKey });
      // Only apply optimistic update if this is still the latest selection for the active user.
      if (lastUserIdRef.current === targetUserId && seq === seqRef.current) {
        const prev = qc.getQueryData<AssistantModelPref>(modelKey);
        qc.setQueryData<AssistantModelPref>(modelKey, {
          model,
          updatedAt: prev?.updatedAt ?? null,
        });
        qc.setQueryData<LibraryAvailability | undefined>(libKey, (cur) =>
          cur ? { ...cur, defaultModel: model } : cur,
        );
      }
      return { seq, targetUserId };
    },
    onError: (err, _model, ctx) => {
      if (!ctx || ctx.targetUserId !== lastUserIdRef.current) return;
      inFlightRef.current = Math.max(0, inFlightRef.current - 1);
      if (ctx.seq !== seqRef.current) {
        // Stale failure from a superseded click: never overwrite newer state.
        return;
      }
      const modelKey = aiQk.assistantModel(ctx.targetUserId);
      const libKey = [
        ...libraryAssistantQk,
        "availability",
        ctx.targetUserId,
      ] as const;
      const rollback = confirmedRef.current;
      if (rollback) {
        qc.setQueryData<AssistantModelPref>(modelKey, rollback);
        qc.setQueryData<LibraryAvailability | undefined>(libKey, (cur) =>
          cur ? { ...cur, defaultModel: rollback.model } : cur,
        );
      } else {
        qc.removeQueries({ queryKey: modelKey, exact: true });
      }
      void qc.invalidateQueries({ queryKey: modelKey });
      onRollbackErrorRef.current?.(err);
    },
    onSuccess: (next, _model, ctx) => {
      if (!ctx || ctx.targetUserId !== lastUserIdRef.current) return;
      inFlightRef.current = Math.max(0, inFlightRef.current - 1);
      if (ctx.seq > highestResolvedSeqRef.current) {
        highestResolvedSeqRef.current = ctx.seq;
        confirmedRef.current = next;
      }
      const modelKey = aiQk.assistantModel(ctx.targetUserId);
      if (ctx.seq !== seqRef.current) {
        // Stale confirmation from a superseded click: never overwrite newer selection,
        // but once all overlapping writes settle, reconcile against true server state.
        if (inFlightRef.current === 0) {
          void qc.invalidateQueries({ queryKey: modelKey });
        }
        return;
      }
      const libKey = [
        ...libraryAssistantQk,
        "availability",
        ctx.targetUserId,
      ] as const;
      qc.setQueryData<AssistantModelPref>(modelKey, next);
      qc.setQueryData<LibraryAvailability | undefined>(libKey, (cur) =>
        cur ? { ...cur, defaultModel: next.model } : cur,
      );
      void qc.invalidateQueries({ queryKey: ["comment-agents"] });
    },
  });
}
