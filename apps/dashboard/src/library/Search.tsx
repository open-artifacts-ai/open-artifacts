import { hasSearchCriteria } from "@oa/shared";
import { Skeleton } from "@oa/ui/shadcn";
import {
  useNavigate,
  useSearch as useRouteSearch,
} from "@tanstack/react-router";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { ArtifactRow } from "./ArtifactRow";
import { SearchIcon } from "./icons";
import { SearchFilters } from "./SearchFilters";
import { ALERT, Empty, H1, LIST, PAGE } from "./ui";
import { uniqueItems, useSentinel } from "./useInfinite";
import { type SearchAddress, useSearchQuery } from "./useSearchQuery";

export function SearchPage() {
  useDocumentTitle("Search");
  const me = useMe();
  const meId = me.status === "authed" ? me.me.user.id : undefined;
  const addressed = useRouteSearch({ strict: false }) as SearchAddress;
  const designEnabled = useFlag("design.enabled");
  const raw = designEnabled
    ? addressed
    : {
        ...addressed,
        format: addressed.format === "design" ? undefined : addressed.format,
        formats:
          addressed.formats
            ?.split(",")
            .filter((f) => f !== "design")
            .join(",") || undefined,
      };
  const navigate = useNavigate();
  const set = (search: SearchAddress) =>
    void navigate({ to: "/search", search } as never);
  const q = (raw.q ?? "").trim();
  const active = hasSearchCriteria({ ...raw, q, spaceId: raw.space });
  const r = useSearchQuery(raw);
  const sentinel = useSentinel(r);
  const items = uniqueItems(r.data?.pages);
  return (
    <section className={PAGE}>
      <h1 className={H1}>Search</h1>
      <SearchFilters
        value={raw}
        change={(patch) => set({ ...raw, ...patch })}
        clear={() => set({ q: raw.q, sort: raw.sort })}
        guest={me.status === "authed" && me.me.user.role === "guest"}
        count={items.length}
        more={r.hasNextPage}
      />
      {!active && (
        <Empty
          icon={<SearchIcon />}
          title="Search your artifacts"
          description="Type in the search box to find artifacts by title, description or content."
        />
      )}
      {r.isError && (
        <div className={ALERT} role="alert">
          Search failed. Try again.
        </div>
      )}
      {active && r.isPending && !r.isError && (
        <div className={LIST} role="status" aria-label="Searching">
          <Skeleton className="h-10" />
          <Skeleton className="h-10" />
        </div>
      )}
      {r.isSuccess &&
        items.length === 0 &&
        (hasSearchCriteria({
          ...raw,
          q: "",
          sort: undefined,
          spaceId: raw.space,
        }) ? (
          <div className="sf-empty">
            <b>{q ? `No results for “${q}”` : "No results"}</b>Nothing matches
            with these filters.
            <div>
              <button type="button" onClick={() => set({ q, sort: raw.sort })}>
                Clear filters
              </button>
              {(raw.updatedSince || raw.updatedBefore) && (
                <button
                  type="button"
                  onClick={() =>
                    set({
                      ...raw,
                      updatedSince: undefined,
                      updatedBefore: undefined,
                    })
                  }
                >
                  Search all time
                </button>
              )}
            </div>
          </div>
        ) : (
          <Empty
            icon={<SearchIcon />}
            title={q ? `No results for “${q}”` : "No results"}
            description="Try changing your filters or search words."
          />
        ))}
      {r.isSuccess && items.length > 0 && (
        <p
          className="text-[length:var(--oa-text-sm)] text-muted-foreground"
          aria-live="polite"
        >
          {items.length}
          {r.hasNextPage ? "+" : ""} {items.length === 1 ? "result" : "results"}
          {q && ` for “${q}”`}
        </p>
      )}
      <div className={LIST}>
        {items.map((a) => (
          <ArtifactRow
            key={a.id}
            artifact={a}
            meId={meId}
            controlsSlot="none"
            snippet={a.snippet}
          />
        ))}
      </div>
      <div ref={sentinel} className="h-px" />
    </section>
  );
}
