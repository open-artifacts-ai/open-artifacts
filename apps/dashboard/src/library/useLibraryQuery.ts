import {
  ArtifactSummarySchema,
  type AudienceFilter,
  type Format,
  type ListSort,
  PageSchema,
  R,
} from "@oa/shared";
import { useInfiniteQuery } from "@tanstack/react-query";
import { api } from "../api/client";
import { qk } from "../api/queries";
import { useHosted } from "../auth/permissions";

export type Scope = "all" | "mine" | "shared" | "team";
export type LibraryFilters = {
  scope: Scope;
  archived?: boolean;
  format?: Format;
  agent?: string;
  /** One connection (`g:<grantId>` or `t:<tokenId>`, #589); the caller's own only. */
  agentVia?: string;
  /** A space id from `?space=`; the caller's personal space reads as `mine`. */
  space?: string;
  /** #3292 S4: "Who can see" audience partition filter. */
  audience?: AudienceFilter;
  /** #1535 / #4339: only artifacts with an open ask for the caller. */
  asks?: "for_me";
  /** #4163: server-side paginated ordering. */
  sort?: ListSort;
  /** #4372: only pages in no folder (the unfiltered Library root). */
  unfiled?: boolean;
};

const ArtifactPage = PageSchema(ArtifactSummarySchema);

export const useLibraryQuery = (
  f: LibraryFilters,
  opts: { enabled?: boolean } = {},
) => {
  const { personalSpaceId } = useHosted();
  return useInfiniteQuery({
    // qk.artifacts parses the core list query, which drops `space`: add it.
    queryKey: [...qk.artifacts(f), f.space ?? "", "pages"],
    enabled: opts.enabled ?? true,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      const mine = f.space !== undefined && f.space === personalSpaceId;
      // Inside a shared space, Mine is "in this space, owned by me" (P3's
      // owner=me): the server's scope=mine means the personal space.
      const ownMine = f.space !== undefined && !mine && f.scope === "mine";
      // Inside a space the tabs still apply: spaceId narrows any scope.
      const scope =
        f.space === undefined
          ? f.scope
          : f.scope === "all" || ownMine
            ? mine
              ? "mine"
              : "space"
            : f.scope;
      const p = new URLSearchParams({ scope });
      if (f.space && !(mine && scope === "mine")) p.set("spaceId", f.space);
      if (ownMine) p.set("owner", "me");
      if (f.format) p.set("format", f.format);
      if (f.agent) p.set("agent", f.agent);
      if (f.agentVia) p.set("agentVia", f.agentVia);
      if (f.archived) p.set("archived", "true");
      if (f.audience) p.set("audience", f.audience);
      if (f.asks) p.set("asks", f.asks);
      if (f.sort && f.sort !== "updated") p.set("sort", f.sort);
      if (f.unfiled) p.set("unfiled", "true");
      if (pageParam) p.set("cursor", pageParam);
      return api.get(`${R.artifacts}?${p}`, ArtifactPage, signal);
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
};
