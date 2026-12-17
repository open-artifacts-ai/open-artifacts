import { hasSearchCriteria } from "@oa/shared";
import { Skeleton } from "@oa/ui/shadcn";
import {
  useNavigate,
  useSearch as useRouteSearch,
} from "@tanstack/react-router";
import { Folder as FolderIcon } from "lucide-react";
import { useFolder } from "../api/folders";
import { useFlag, useFlagState } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { NotFound } from "../pages/NotFound";
import { ArtifactRow } from "./ArtifactRow";
import { SearchIcon } from "./icons";
import "./libraryHeaderV2.css";
import { PinButton, PinReadError } from "./Pins";
import { SearchFilters } from "./SearchFilters";
import { ALERT, Empty, H1, LIST, PAGE } from "./ui";
import { uniqueItems, useSentinel } from "./useInfinite";
import { usePinIndex } from "./useLibraryPins";
import { type SearchAddress, useSearchQuery } from "./useSearchQuery";

export function SearchPage() {
  const foldersFlag = useFlagState("folders.enabled");
  const raw = useRouteSearch({ strict: false }) as SearchAddress;
  if (raw.folderId) {
    if (foldersFlag === null) return null;
    if (!foldersFlag) return <NotFound />;
  }
  return <SearchPageBody raw={raw} foldersEnabled={foldersFlag === true} />;
}

function SearchPageBody({
  raw: addressed,
  foldersEnabled,
}: {
  raw: SearchAddress;
  foldersEnabled: boolean;
}) {
  useDocumentTitle("Search");
  const me = useMe();
  const meId = me.status === "authed" ? me.me.user.id : undefined;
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
  const folderId = foldersEnabled ? raw.folderId : undefined;
  const folderQ = useFolder(folderId, {
    enabled: foldersEnabled && Boolean(folderId),
  });
  const navigate = useNavigate();
  const set = (search: SearchAddress) =>
    void navigate({ to: "/search", search } as never);
  const q = (raw.q ?? "").trim();
  const active = hasSearchCriteria({
    ...raw,
    q,
    spaceId: raw.space,
  });
  const r = useSearchQuery(raw, { enabled: !raw.folderId || foldersEnabled });
  const sentinel = useSentinel(r);
  const items = uniqueItems(r.data?.pages);
  const pins = usePinIndex(items.length ? meId : undefined);
  return (
    <section className={PAGE}>
      <h1 className={H1}>Search</h1>
      {foldersEnabled && folderId && (
        <div className="libv2-chip-strip">
          <span
            className="libv2-active-chip libv2-folder-scope-chip"
            data-folder-scope-chip=""
          >
            <FolderIcon
              className="libv2-folder-scope-chip-ic"
              aria-hidden="true"
            />
            <span className="libv2-active-chip-lbl">
              in: {folderQ.data?.name ?? "Folder"}
            </span>
            <button
              type="button"
              className="libv2-active-chip-rm"
              aria-label="Remove folder scope to search all of Library"
              onClick={() => set({ ...raw, folderId: undefined })}
            >
              ×
            </button>
          </span>
        </div>
      )}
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
                  className="sf-quiet"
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
      <PinReadError {...pins.status} />
      <div className={LIST}>
        {items.map((a) => (
          <ArtifactRow
            key={a.id}
            artifact={a}
            meId={meId}
            controlsSlot={pins.enabled ? "icon" : "none"}
            controls={
              pins.enabled && (
                <div className="pin-controls">
                  <PinButton pin={pins.action(a)} />
                </div>
              )
            }
            snippet={a.snippet}
          />
        ))}
      </div>
      <div ref={sentinel} className="h-px" />
    </section>
  );
}
