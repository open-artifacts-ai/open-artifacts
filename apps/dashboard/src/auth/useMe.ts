import { type Me, R } from "@oa/shared";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import { ApiClientError, api } from "../api/client";
import {
  BreakGlassRequiredDetailsSchema,
  DashboardMeSchema,
} from "../api/contract";
import { qk } from "../api/queries";
import { isEmbed } from "../embed";
import {
  filterMeInbox,
  usePendingRoleProposals,
} from "../foryou/pendingRoleProposals";

export { DashboardMeSchema };

export type MeState =
  | { status: "loading" }
  | { status: "anonymous" }
  /** The org owner locked out by a directory customer_mismatch (401 break_glass_required). */
  | { status: "breakGlass"; fresh: boolean }
  | { status: "error"; error: unknown }
  | { status: "authed"; me: Me };

/**
 * Reads /me with the plan read fresh from billing (#5694; billing managers
 * only, at most every 2 s) and caches it. A plain /me already in flight is
 * cancelled, so its older plan can't land on top.
 */
export async function refreshMePlan(
  client: QueryClient,
  signal?: AbortSignal,
): Promise<Me> {
  await client.cancelQueries({ queryKey: qk.me });
  const me = await api.get(`${R.me}?refreshPlan=1`, DashboardMeSchema, signal);
  client.setQueryData(qk.me, me);
  return me;
}

/** A 401 means anonymous, even over stale data (expired session), except
    break_glass_required, the owner's way back in; other failures are `error`.
    Framed (embed mode), always anonymous and never fetched. */
export function useMe(): MeState {
  const embed = isEmbed();
  const pending = usePendingRoleProposals();
  const select = useCallback((me: Me) => filterMeInbox(me, pending), [pending]);
  const q = useQuery({
    queryKey: qk.me,
    queryFn: ({ signal }) => api.get(R.me, DashboardMeSchema, signal),
    select,
    staleTime: 60_000,
    enabled: !embed,
    // Mounting another useMe() consumer (e.g. NotFound's SignedInAs or
    // useDocumentTitle) must not retry an already-errored /me and flip
    // callers back to "loading" in an unmount/remount loop (#4189).
    retryOnMount: false,
  });
  if (embed) return { status: "anonymous" };
  if (q.error instanceof ApiClientError && q.error.status === 401) {
    const bg = BreakGlassRequiredDetailsSchema.safeParse(q.error.details);
    return q.error.code === "break_glass_required" && bg.success
      ? { status: "breakGlass", fresh: bg.data.fresh }
      : { status: "anonymous" };
  }
  if (q.data) return { status: "authed", me: q.data };
  if (q.error) return { status: "error", error: q.error };
  return { status: "loading" };
}
