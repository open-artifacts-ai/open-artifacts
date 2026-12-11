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
import { useMe } from "../auth/useMe";
import { api } from "./client";
import { DashboardMeSchema } from "./contract";
import { qk } from "./queries";

const EMPTY_CLIENT = new QueryClient();

function useMePassiveQuery() {
  const client = useContext(QueryClientContext) ?? EMPTY_CLIENT;
  return useQuery<Me>(
    {
      queryKey: qk.me,
      queryFn: ({ signal }) => api.get(R.me, DashboardMeSchema, signal),
      enabled: false,
    },
    client,
  );
}

/**
 * A runtime rollout flag, as /me reports it, falling back to the compiled
 * default (GA flags on, the rest off) before /me loads, on an older server, or when rendered
 * outside a QueryClientProvider (e.g. standalone component unit tests). A
 * passive observer: it reads whatever useMe fetched and never fetches itself,
 * so mounting it doesn't refetch a failed (anonymous) /me. PR #3947.
 */
export function useFlag(key: RuntimeFlagKey): boolean {
  const q = useMePassiveQuery();
  return q.data?.flags[key] ?? DEFAULT_RUNTIME_FLAGS[key];
}

/**
 * Forward-compatible optional runtime flag reader for flags not yet in
 * `RuntimeFlagKey` (e.g. `design.enabled` before its PR merges). Strictly
 * fails closed (`false`) when absent or non-true.
 */
export function useOptionalFlag(key: string): boolean {
  const q = useMePassiveQuery();
  const flags = q.data?.flags as
    | Record<string, boolean | undefined>
    | undefined;
  return flags?.[key] === true;
}

/**
 * Route-safe runtime rollout flag: returns `null` while `/me` is loading so
 * flag-gated routes do not flash `<NotFound />` or fire premature redirects
 * before `/me` resolves. Fails closed (`false`) on anonymous (401),
 * break-glass, error (including a settled refetch error over stale cached
 * `/me` data), embed mode, or missing/false flag. Calls `useMe()` directly so
 * even a standalone route triggers `/me` and never hangs at `null`. #4189.
 */
export function useFlagState(key: RuntimeFlagKey): boolean | null {
  const state = useMe();
  const q = useMePassiveQuery();
  if (state.status === "loading") return null;
  if (state.status !== "authed" || q.isError || q.error != null) return false;
  return state.me.flags[key] ?? DEFAULT_RUNTIME_FLAGS[key];
}
