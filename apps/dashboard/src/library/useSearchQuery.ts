import {
  hasSearchCriteria,
  PageSchema,
  R,
  SearchHitSchema,
  type SearchQuery,
} from "@oa/shared";
import { useInfiniteQuery } from "@tanstack/react-query";
import { api } from "../api/client";
import { qk } from "../api/queries";
import { useCurrentSpace } from "../spaces/useCurrentSpace";

import { readTypePage, selectedTypes } from "./filterTypes";

const SearchPage = PageSchema(SearchHitSchema);

export type SearchAddress = Omit<
  Partial<SearchQuery>,
  "spaceId" | "cursor" | "limit"
> & { space?: string; formats?: string };

export const useSearchQuery = (
  { space: _space, formats, ...filters }: SearchAddress,
  opts: { enabled?: boolean } = {},
) => {
  const space = useCurrentSpace().space;
  // #4198: When `folderId` is set, the server resolves the folder's space (and
  // checks access directly on the folder), so never attach a conflicting spaceId.
  const query = {
    ...filters,
    q: filters.q?.trim() ?? "",
    spaceId: filters.folderId ? undefined : space?.id,
  };
  const types = selectedTypes(filters.format, formats);
  return useInfiniteQuery({
    queryKey: [...qk.search(query), types, "pages"],
    enabled:
      (opts.enabled ?? true) && (types.length > 0 || hasSearchCriteria(query)),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      readTypePage(types, pageParam, (cursor, format) => {
        const p = new URLSearchParams();
        for (const [key, value] of Object.entries({ ...query, format })) {
          if (value !== undefined && value !== "") p.set(key, String(value));
        }
        if (!query.q && types.length && !format) p.set("sort", "updated");
        if (cursor) p.set("cursor", cursor);
        return api.get(`${R.search}?${p}`, SearchPage, signal);
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
};
