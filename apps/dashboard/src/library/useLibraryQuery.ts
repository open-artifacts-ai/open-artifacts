import {
  ArtifactSummarySchema,
  type AudienceFilter,
  type Format,
  PageSchema,
  R,
} from "@oa/shared";
import { useInfiniteQuery } from "@tanstack/react-query";
import { api } from "../api/client";
import { qk } from "../api/queries";
import { useHosted } from "../auth/permissions";

import { readTypePage, selectedTypes } from "./filterTypes";

export type Scope = "all" | "mine" | "shared" | "team";
export type LibraryFilters = {
  scope: Scope;
  archived?: boolean;
  owner?: string;
  owners?: string;
  updatedSince?: string;
  updatedBefore?: string;
  madeByAgent?: boolean;
  format?: Format;
  formats?: string;
  agent?: string;
  /** One connection (`g:<grantId>` or `t:<tokenId>`, #589); the caller's own only. */
  agentVia?: string;
  /** A space id from `?space=`; the caller's personal space reads as `mine`. */
  space?: string;
  /** #3292 S4: "Who can see" audience partition filter. */
  audience?: AudienceFilter;
  /** #1535: artifacts waiting on the caller's answer. */
  filter?: "needs_answer";
};

const ArtifactPage = PageSchema(ArtifactSummarySchema);

export const useLibraryQuery = (f: LibraryFilters) => {
  const { personalSpaceId } = useHosted();
  const types = selectedTypes(f.format, f.formats);
  return useInfiniteQuery({
    // qk.artifacts parses the core list query, which drops `space`: add it.
    queryKey: [...qk.artifacts(f), f.space ?? "", types, "pages"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      readTypePage(types, pageParam, (cursor, format) => {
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
        if (ownMine || f.owner)
          p.set("owner", ownMine ? "me" : (f.owner ?? ""));
        if (f.owners) p.set("owners", f.owners);
        if (f.updatedSince) p.set("updatedSince", f.updatedSince);
        if (f.updatedBefore) p.set("updatedBefore", f.updatedBefore);
        if (f.madeByAgent) p.set("madeByAgent", "true");
        if (format) p.set("format", format);
        if (f.agent) p.set("agent", f.agent);
        if (f.agentVia) p.set("agentVia", f.agentVia);
        if (f.archived) p.set("archived", "true");
        if (f.audience) p.set("audience", f.audience);
        if (f.filter) p.set("filter", f.filter);
        if (cursor) p.set("cursor", cursor);
        return api.get(`${R.artifacts}?${p}`, ArtifactPage, signal);
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
};
