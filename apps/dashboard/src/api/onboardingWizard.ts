import {
  getOnboardingStartersForRole,
  type Me,
  ONBOARDING_WIZARD_V1_FLAG,
  type OnboardingStarterCreate,
  type OnboardingStarterResponse,
  OnboardingStarterResponseSchema,
  type OnboardingWizardPatch,
  type OnboardingWizardState,
  OnboardingWizardStateSchema,
  type OnboardingWizardStep,
  onboardingHandleSuggestionsForRole,
  R,
  toStarterSummary,
} from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isEmbed } from "../embed";
import { ApiClientError, api } from "./client";
import { qk } from "./queries";
import { useFlag, useMePassiveQuery } from "./useFlag";

export const onboardingWizardQk = {
  state: (userId?: string) => ["onboarding", "wizard", userId ?? ""] as const,
};

/** True when `onboarding.wizard_v1` is enabled for the active session. */
export function useOnboardingWizardFlag(): boolean {
  return useFlag(ONBOARDING_WIZARD_V1_FLAG);
}

/**
 * Reads the caller's persisted 5-screen onboarding wizard state
 * (`GET /api/v1/onboarding/wizard`). Fires zero requests when
 * `onboarding.wizard_v1` is OFF or for guests/embeds/signed-out viewers.
 */
export function useOnboardingWizard(active = true) {
  const flagOn = useOnboardingWizardFlag();
  const meQ = useMePassiveQuery();
  const me401 = meQ.error instanceof ApiClientError && meQ.error.status === 401;
  const me = me401 ? undefined : meQ.data;
  const eligible =
    active && flagOn && !isEmbed() && Boolean(me) && me?.user.role !== "guest";
  const query = useQuery<OnboardingWizardState>({
    queryKey: onboardingWizardQk.state(me?.user.id),
    enabled: eligible,
    retry: false,
    // Mounting a second consumer (e.g. FinishSetupBanner in Library after
    // AppLayout fails open on error) must not retry an already-errored query
    // and bounce AppLayout back into its loading gate in a loop (#6165).
    retryOnMount: false,
    staleTime: 30_000,
    queryFn: ({ signal }) =>
      api.get(R.onboardingWizard, OnboardingWizardStateSchema, signal),
  });
  return { eligible, flagOn, me, query };
}

function normalizeSteps(
  steps: readonly OnboardingWizardStep[],
): OnboardingWizardStep[] {
  return [...new Set(steps)].sort((a, b) => a - b);
}

function applyOptimisticWizardPatch(
  prev: OnboardingWizardState,
  patch: OnboardingWizardPatch,
): OnboardingWizardState {
  const nextRole = patch.role !== undefined ? patch.role : prev.role;
  const nextUseCase =
    patch.useCase !== undefined ? patch.useCase : prev.useCase;
  const nextCompanySize =
    nextUseCase !== "team_docs"
      ? null
      : patch.companySize !== undefined
        ? patch.companySize
        : prev.companySize;
  const nowIso = new Date().toISOString();
  const nextCompletedAt =
    patch.completed === true
      ? (prev.completedAt ?? nowIso)
      : patch.completed === false
        ? null
        : prev.completedAt;
  const nextDismissedAt =
    patch.dismissed === true
      ? (prev.dismissedAt ?? nowIso)
      : patch.dismissed === false
        ? null
        : prev.dismissedAt;
  const nextStatus = nextCompletedAt
    ? "completed"
    : nextDismissedAt
      ? "dismissed"
      : "in_progress";
  const nextShouldShow = nextStatus === "in_progress";

  return {
    ...prev,
    status: nextStatus,
    shouldShow: nextShouldShow,
    orgName: patch.orgName !== undefined ? patch.orgName.trim() : prev.orgName,
    displayName:
      patch.displayName !== undefined
        ? patch.displayName.trim()
        : prev.displayName,
    role: nextRole,
    useCase: nextUseCase,
    companySize: nextCompanySize,
    currentStep: patch.currentStep ?? prev.currentStep,
    completedSteps: patch.completedSteps
      ? normalizeSteps(patch.completedSteps)
      : prev.completedSteps,
    bgMemoryOptIn: patch.bgMemoryOptIn ?? prev.bgMemoryOptIn,
    completedAt: nextCompletedAt,
    dismissedAt: nextDismissedAt,
    updatedAt: nowIso,
    handleSuggestions:
      patch.role !== undefined
        ? [...onboardingHandleSuggestionsForRole(nextRole)]
        : prev.handleSuggestions,
    recommendedStarters:
      patch.role !== undefined
        ? getOnboardingStartersForRole(nextRole).map(toStarterSummary)
        : prev.recommendedStarters,
  };
}

/**
 * Optimistically patches `PATCH /api/v1/onboarding` (#6109), reconciles directly
 * from the server response in `onSuccess`, and rolls back cleanly on refusal/error.
 */
export function usePatchOnboardingWizard(userId?: string) {
  const qc = useQueryClient();
  const key = onboardingWizardQk.state(userId);
  return useMutation({
    mutationFn: (patch: OnboardingWizardPatch) =>
      api.send("PATCH", R.onboarding, patch, OnboardingWizardStateSchema),
    onMutate: async (patch) => {
      await qc.cancelQueries({ queryKey: key });
      const prev = qc.getQueryData<OnboardingWizardState>(key);
      if (prev) {
        qc.setQueryData<OnboardingWizardState>(
          key,
          applyOptimisticWizardPatch(prev, patch),
        );
      }
      return { prev };
    },
    onError: (_err, _patch, ctx) => {
      if (ctx?.prev !== undefined) {
        qc.setQueryData(key, ctx.prev);
      }
    },
    onSuccess: (next, patch) => {
      qc.setQueryData<OnboardingWizardState>(key, next);
      if (patch.orgName !== undefined || patch.displayName !== undefined) {
        qc.setQueryData<Me | undefined>(qk.me, (cur) => {
          if (!cur) return cur;
          return {
            ...cur,
            needsDisplayName:
              patch.displayName !== undefined ? false : cur.needsDisplayName,
            user:
              patch.displayName !== undefined
                ? { ...cur.user, name: next.displayName }
                : cur.user,
            instance:
              patch.orgName !== undefined
                ? { ...cur.instance, name: next.orgName }
                : cur.instance,
          };
        });
      }
    },
  });
}

/**
 * Publishes the chosen role-matched starter artifact (`POST /api/v1/onboarding/starter`),
 * updates the onboarding wizard cache with the completed state, and invalidates Library lists.
 */
export function useCreateOnboardingStarter(userId?: string) {
  const qc = useQueryClient();
  const key = onboardingWizardQk.state(userId);
  return useMutation({
    mutationFn: (input: OnboardingStarterCreate) =>
      api.send(
        "POST",
        R.onboardingStarter,
        input,
        OnboardingStarterResponseSchema,
      ),
    onSuccess: (res: OnboardingStarterResponse) => {
      qc.setQueryData<OnboardingWizardState>(key, res.onboarding);
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void qc.invalidateQueries({ queryKey: qk.onboarding });
    },
  });
}

/** Clean user-facing error copy for onboarding wizard mutations (zero vendor names or em dashes). */
export function onboardingWizardErrorCopy(
  err: unknown,
  fallback = "Something went wrong saving your progress. Please try again.",
): string {
  if (err instanceof ApiClientError) {
    if (err.status === 409) {
      return (
        err.message ||
        "Starter artifact creation is already in progress. Try again in a moment."
      );
    }
    if (err.status === 503) {
      return (
        err.message ||
        "Couldn't publish your starter artifact right now. Please try again in a moment."
      );
    }
    if (err.status === 403) {
      return err.message || "Only the workspace owner can update that setting.";
    }
    if (err.message) return err.message;
  }
  return fallback;
}
