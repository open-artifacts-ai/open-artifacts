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

const SearchPage = PageSchema(SearchHitSchema);

export type SearchAddress = Omit<
  Partial<SearchQuery>,
  "spaceId" | "cursor" | "limit"
> & { space?: string };

export const useSearchQuery = ({
  space: _space,
  ...filters
}: SearchAddress) => {
  const space = useCurrentSpace().space;
  const query = { ...filters, q: filters.q?.trim() ?? "", spaceId: space?.id };
  return useInfiniteQuery({
    queryKey: [...qk.search(query), "pages"],
    enabled: hasSearchCriteria(query),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      const p = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== "") p.set(key, String(value));
      }
      if (pageParam) p.set("cursor", pageParam);
      return api.get(`${R.search}?${p}`, SearchPage, signal);
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
};
