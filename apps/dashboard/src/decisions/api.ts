import { type DecisionsList, DecisionsListSchema, R } from "@oa/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { overlayPendingAsksOnDecisions } from "../api/askOptimistic";
import { api } from "../api/client";

export const decisionsKey = ["decisions"] as const;

export function useDecisions(enabled: boolean) {
  const qc = useQueryClient();
  return useQuery<DecisionsList>({
    queryKey: decisionsKey,
    enabled,
    queryFn: async ({ signal }) =>
      overlayPendingAsksOnDecisions(
        qc,
        await api.get(R.meDecisions, DecisionsListSchema, signal),
      ),
  });
}
