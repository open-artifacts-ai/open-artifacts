import { type DecisionsList, DecisionsListSchema, R } from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";

export const decisionsKey = ["decisions"] as const;

export function useDecisions(enabled: boolean) {
  return useQuery<DecisionsList>({
    queryKey: decisionsKey,
    enabled,
    queryFn: ({ signal }) =>
      api.get(R.meDecisions, DecisionsListSchema, signal),
  });
}
