import type { Me } from "@oa/shared";
import { useSidebar } from "@oa/ui/shadcn";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ApiClientError } from "../api/client";
import { useFlag } from "../api/useFlag";
import { inbox, inboxKey, uniqueShares } from "./api";

// Keep a single active observer per viewport. On desktop the sidebar owns
// the request, so mounting the shared tab never retries a failed load.
export function useIncoming(me: Me | null, surface: "sidebar" | "library") {
  const { isMobile } = useSidebar();
  const fetchHere = isMobile ? surface === "library" : surface === "sidebar";
  const enabled = useFlag("sharing.cross_instance");
  const uid =
    enabled &&
    me &&
    me.user.role !== "guest" &&
    me.instance.outsideSharing !== false
      ? me.user.id
      : undefined;
  const query = useInfiniteQuery({
    queryKey: inboxKey(uid ?? ""),
    enabled: !!uid && fetchHere,
    initialPageParam: null as string | null,
    queryFn: ({ signal, pageParam }) => inbox(pageParam, signal),
    getNextPageParam: (last) => last.cursor,
    retry: false,
    gcTime: 0,
  });
  const disabled =
    query.error instanceof ApiClientError &&
    query.error.status === 404 &&
    !query.data;
  const rows = uid && !disabled ? uniqueShares(query.data?.pages ?? []) : [];
  return {
    query,
    rows,
    enabled: !!uid && !disabled,
    count: rows.filter((r) => r.state === "pending").length,
  };
}
