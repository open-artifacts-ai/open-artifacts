import {
  type Me,
  MICRO_USD_PER_AI_CREDIT,
  PersonalAiCreditsSchema,
  R,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { isCreditsExhaustedError, useAiCredits } from "./ai";
import { ApiClientError, api } from "./client";
import { useFlag, useMePassiveQuery } from "./useFlag";

const display = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
export function creditAmount(microUsd: number) {
  return display.format(microUsd / MICRO_USD_PER_AI_CREDIT);
}

export function personalCreditScope(
  me: Me | null | undefined,
  enabled: boolean,
) {
  const tier = me?.instance.billing?.tier;
  return !!(
    enabled &&
    me?.instance.hosted &&
    (tier === "team" || tier === "business")
  );
}

// Keep the private allowance separate from the billing ledger, even for
// owners. A failed or disabled read must never fall back to another balance.
export function usePersonalCredits(me: Me | null | undefined, active = true) {
  const on = useFlag("ai.member_credits");
  const hostedAi = useFlag("agents.hosted_ai");
  const tier = me?.instance.billing?.tier;
  const scoped = personalCreditScope(me, hostedAi && on);
  const enabled =
    active &&
    scoped &&
    me?.instance.billing?.status !== "suspended" &&
    me?.instance.billing?.reason !== "suspended" &&
    me?.canConnect === true &&
    me.user.role !== "guest";
  const balance = useQuery({
    queryKey: [
      "ai",
      "personal-credits",
      me?.user.id,
      tier,
      me?.user.role,
      me?.instance.billing?.status,
      me?.instance.billing?.reason,
      me?.instance.billing?.readOnly,
      enabled,
    ],
    enabled,
    queryFn: ({ signal }) =>
      api.get(R.myAiCredits, PersonalAiCreditsSchema, signal),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data || query.state.error) return false;
      const untilReset = data.resetsAt - Date.now();
      // Include remote usage and settlements while visible. Use shorter
      // intervals while a reservation is outstanding and at UTC rollover.
      const interval = data.reservedMicroUsd > 0 ? 10000 : 60000;
      return untilReset > 0
        ? Math.min(interval, Math.max(1000, untilReset))
        : interval;
    },
  });
  // An authoritative refusal overrides stale /me eligibility and any
  // cached data. Keep the personal scope so the ledger stays disabled.
  const refused =
    balance.error instanceof ApiClientError &&
    [401, 403, 404].includes(balance.error.status);
  return { scoped, enabled: enabled && !refused, balance };
}

// A manager acting as a member must not see the billing ledger or a cached
// workspace balance in place of their own allowance. A disabled query can
// still return cached data, so filter the result as well as the request.
export function useTurnCredits(
  me: Me | null | undefined,
  canManageBilling: boolean,
  active = true,
) {
  const personal = usePersonalCredits(me, active);
  const sessionError = useMePassiveQuery().error;
  const signedOut =
    (sessionError instanceof ApiClientError && sessionError.status === 401) ||
    (personal.balance.error instanceof ApiClientError &&
      personal.balance.error.status === 401);
  const legacy = !signedOut && active && canManageBilling && !personal.scoped;
  const workspace = useAiCredits(legacy);
  const data = legacy ? workspace.data : undefined;
  const balance =
    personal.enabled && !personal.balance.isError
      ? personal.balance.data
      : undefined;
  // Ordinary Ask and Draft turns can reserve a fraction of a credit. The
  // model weight is the estimate, not the minimum admission requirement.
  const blocked =
    signedOut ||
    (personal.enabled && (!balance || balance.availableMicroUsd === 0));
  return { data, personal, blocked, active };
}
export type TurnCredits = ReturnType<typeof useTurnCredits>;

// Keep an immediate refusal visible if the server still reports a positive
// balance. Once a limit notice takes over, never resurrect the old refusal
// on recovery, another prompt, or a switch back from a different agent.
export function useTurnRefusal(
  credits: TurnCredits,
  {
    error,
    variables,
    reset,
  }: { error: unknown; variables?: { prompt: string }; reset: () => void },
  prompt: string,
) {
  const refused = isCreditsExhaustedError(error);
  // An in-flight refresh can temporarily leave no data after a 403/404.
  // Only a confirmed limit replaces the failed submission's error.
  const balance = credits.personal.balance;
  const limitShown =
    credits.personal.enabled &&
    balance.isSuccess &&
    balance.data.availableMicroUsd === 0;
  const current =
    credits.active &&
    credits.personal.scoped &&
    !limitShown &&
    variables?.prompt === prompt.trim();
  useEffect(() => {
    if (refused && !current) reset();
  }, [refused, current, reset]);
  return refused && current;
}

// This is a label, never a gate on sending an ordinary comment.
export function mentionCreditLabel({
  personal,
}: TurnCredits): string | null | undefined {
  if (!personal.scoped) return;
  const { enabled, balance } = personal;
  if (!enabled) return null;
  if (balance.isError) return "Credits unavailable";
  if (!balance.data) return "Checking your credits…";
  const { availableMicroUsd, reservedMicroUsd, workspaceLimited } =
    balance.data;
  const held = !availableMicroUsd && reservedMicroUsd > 0 && !workspaceLimited;
  return `Your credits · ${creditAmount(availableMicroUsd)} available${held ? " · Reserved" : ""}`;
}
