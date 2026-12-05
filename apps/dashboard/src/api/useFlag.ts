import {
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  MeSchema,
  R,
  type RuntimeFlagKey,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { api } from "./client";
import { qk } from "./queries";

/**
 * A runtime rollout flag, as /me reports it, falling back to the compiled
 * default (all off) before /me loads or on an older server. A passive
 * observer: it reads whatever useMe fetched and never fetches itself, so
 * mounting it doesn't refetch a failed (anonymous) /me. PR #3947.
 */
export function useFlag(key: RuntimeFlagKey): boolean {
  const q = useQuery<Me>({
    queryKey: qk.me,
    queryFn: ({ signal }) => api.get(R.me, MeSchema, signal),
    enabled: false,
  });
  return q.data?.flags[key] ?? DEFAULT_RUNTIME_FLAGS[key];
}
