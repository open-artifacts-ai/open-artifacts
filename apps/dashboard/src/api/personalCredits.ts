import {
  type Me,
  MICRO_USD_PER_AI_CREDIT,
  PersonalAiCreditsSchema,
  R,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { ApiClientError, api } from "./client";
import { useFlag } from "./useFlag";

const display = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
export function creditAmount(microUsd: number) {
  return display.format(microUsd / MICRO_USD_PER_AI_CREDIT);
}

// Keep the private allowance separate from the billing ledger, even for
// owners. A failed or disabled read must never fall back to another balance.
export function usePersonalCredits(me: Me | null | undefined) {
  const on = useFlag("ai.member_credits");
  const hostedAi = useFlag("agents.hosted_ai");
  const tier = me?.instance.billing?.tier;
  const scoped = !!(
    hostedAi &&
    on &&
    me?.instance.hosted &&
    (tier === "team" || tier === "business")
  );
  const enabled =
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
