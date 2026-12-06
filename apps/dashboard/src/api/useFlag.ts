import {
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  R,
  type RuntimeFlagKey,
} from "@oa/shared";
import {
  QueryClient,
  QueryClientContext,
  useQuery,
} from "@tanstack/react-query";
import { useContext } from "react";
import { api } from "./client";
import { DashboardMeSchema } from "./contract";
import { qk } from "./queries";

const EMPTY_CLIENT = new QueryClient();

/**
 * A runtime rollout flag, as /me reports it, falling back to the compiled
 * default (all off) before /me loads, on an older server, or when rendered
 * outside a QueryClientProvider (e.g. standalone component unit tests). A
 * passive observer: it reads whatever useMe fetched and never fetches itself,
 * so mounting it doesn't refetch a failed (anonymous) /me. PR #3947.
 */
export function useFlag(key: RuntimeFlagKey): boolean {
  const client = useContext(QueryClientContext) ?? EMPTY_CLIENT;
  const q = useQuery<Me>(
    {
      queryKey: qk.me,
      queryFn: ({ signal }) => api.get(R.me, DashboardMeSchema, signal),
      enabled: false,
    },
    client,
  );
  return q.data?.flags[key] ?? DEFAULT_RUNTIME_FLAGS[key];
}
