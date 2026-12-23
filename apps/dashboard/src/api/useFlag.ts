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
import { isEmbed } from "../embed";
import { ApiClientError, api } from "./client";
import { DashboardMeSchema } from "./contract";
import { qk } from "./queries";

const EMPTY_CLIENT = new QueryClient();

export function useMePassiveQuery() {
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
 * default (GA flags on, the rest off) before /me loads, on an older server, or
 * when rendered outside a QueryClientProvider (e.g. standalone component unit
 * tests). A passive observer: it reads whatever useMe fetched and never
 * fetches itself, so mounting it doesn't refetch a failed (anonymous) /me.
 * PR #3947.
 *
 * Fails closed (`false`) for viewers /me never describes: signed out (401,
 * even over stale data, as useMe reads it), embed mode, or a failed /me with
 * no data. The server's flags, and so a GA flag's Quonfig kill-switch, reach
 * the dashboard only through /me, so the compiled GA default must not turn a
 * killed feature back on for those viewers. A refetch error over loaded data
 * keeps that data. #4323.
 */
export function useFlag(key: RuntimeFlagKey): boolean {
  const q = useMePassiveQuery();
  if (isEmbed()) return false;
  if (q.error instanceof ApiClientError && q.error.status === 401) return false;
  if (q.data) return q.data.flags[key] ?? DEFAULT_RUNTIME_FLAGS[key];
  if (q.error) return false;
  return DEFAULT_RUNTIME_FLAGS[key];
}

/**
 * A viewer /me describes: what a retired flag's `useFlag` read still decided
 * (#5334). False for signed out (401), embed mode and before /me loads, so
 * the viewer keeps showing them what it did while the flag existed.
 */
export function useKnownViewer(): boolean {
  const q = useMePassiveQuery();
  if (isEmbed()) return false;
  if (q.error instanceof ApiClientError && q.error.status === 401) return false;
  return !!q.data;
}

/** `useKnownViewer` for a route: null while /me loads, so nothing flashes. */
export function useKnownViewerState(): boolean | null {
  const state = useMe();
  const q = useMePassiveQuery();
  if (state.status === "loading") return null;
  return state.status === "authed" && !q.isError && q.error == null;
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
