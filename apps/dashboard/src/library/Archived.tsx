import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@oa/ui/shadcn";
import { useState } from "react";
import { useFlag } from "../api/useFlag";
import {
  artifactPermissions,
  sharedRoots,
  useHosted,
} from "../auth/permissions";
import { useMe } from "../auth/useMe";
import { StickyTopBar } from "../layout/stickyTopBar";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { ArtifactRow, LibraryListHeader } from "./ArtifactRow";
import { BAR, H1, LIST, PAGE } from "./ui";
import { useArchive } from "./useArchive";
import { uniqueItems, useSentinel } from "./useInfinite";
import { useLibraryQuery } from "./useLibraryQuery";

// Radix Select items cannot hold "", so "All spaces" travels as a sentinel.
const ALL_SPACES = "__all";

export function Archived() {
  useDocumentTitle("Archived");
  const me = useMe();
  const meId = me.status === "authed" ? me.me.user.id : undefined;
  const hosted = useHosted();
  const stickyOn = useFlag("dashboard.sticky_top_bar");
  const { personalSpaceId } = hosted;
  const sharedSpaces = sharedRoots(hosted).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const spacesOn =
    stickyOn && sharedSpaces.length + Number(Boolean(personalSpaceId)) > 1;
  const [spaceFilter, setSpaceFilter] = useState<string | undefined>(undefined);
  const activeSpace = spacesOn ? spaceFilter : undefined;
  const spaceOptions: { value: string | undefined; label: string }[] = [
    { value: undefined, label: "All spaces" },
    ...(personalSpaceId ? [{ value: personalSpaceId, label: "Personal" }] : []),
    ...sharedSpaces.map((s) => ({ value: s.id, label: s.name })),
  ];
  const activeSpaceLabel = activeSpace
    ? (spaceOptions.find((o) => o.value === activeSpace)?.label ?? "Space")
    : undefined;
  const query = useLibraryQuery({
    scope: "all",
    archived: true,
    space: activeSpace,
  });
  const items = uniqueItems(query.data?.pages);
  const sentinel = useSentinel(query);
  const restore = useArchive(false);
  return (
    <section className={PAGE}>
      <h1 className={H1}>Archived</h1>
      {spacesOn && (
        <div className={BAR} data-archived-space-bar="">
          <Select
            value={activeSpace ?? ALL_SPACES}
            onValueChange={(v) =>
              setSpaceFilter(v === ALL_SPACES ? undefined : v)
            }
          >
            <SelectTrigger
              aria-label="Space"
              size="sm"
              className="min-w-[140px] max-w-[240px] text-[length:var(--oa-text-sm)]"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper">
              {spaceOptions.map((o) => (
                <SelectItem
                  key={o.value ?? ALL_SPACES}
                  value={o.value ?? ALL_SPACES}
                  className="text-[length:var(--oa-text-sm)]"
                >
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      {query.isPending && <p role="status">Loading archived artifacts…</p>}
      {query.isError && (
        <p role="alert">
          Couldn’t load archived artifacts.{" "}
          <Button size="sm" onClick={() => void query.refetch()}>
            Retry
          </Button>
        </p>
      )}
      {query.isSuccess && !items.length && <p>No archived artifacts.</p>}
      <div className={LIST}>
        {items.length > 0 && (
          <LibraryListHeader showSpace controlsSlot="button" />
        )}
        {items.map((a) => (
          <ArtifactRow
            key={a.id}
            artifact={a}
            meId={meId}
            showSpace
            controlsSlot="button"
            controls={
              artifactPermissions(a, hosted).delete && (
                <Button
                  className="relative z-[1]"
                  size="sm"
                  variant="outline"
                  disabled={restore.isPending}
                  onClick={() => restore.mutate([a])}
                >
                  Unarchive
                </Button>
              )
            }
          />
        ))}
      </div>
      <div ref={sentinel} className="h-px" />
      <StickyTopBar
        title={() => (
          <span className="oa-sticky-title-group">
            <span className="oa-sticky-title">Archived</span>
            {query.isSuccess && (
              <span className="oa-status-pill" data-sticky-archived-count="">
                {items.length}
                {query.hasNextPage ? "+" : ""}
              </span>
            )}
          </span>
        )}
        controls={(compact) =>
          spacesOn ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={`libv2-btn${activeSpace ? " libv2-btn-accent-soft" : ""}`}
                  data-sticky-archived-space=""
                  aria-label={activeSpaceLabel ?? "All spaces"}
                  title={activeSpaceLabel}
                >
                  <span className="oa-sticky-btn-label">
                    {activeSpaceLabel ?? (compact ? "Space" : "All spaces")}
                  </span>
                  <span aria-hidden="true" className="text-[10px] opacity-75">
                    ▾
                  </span>
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {spaceOptions.map((o) => (
                  <DropdownMenuItem
                    key={o.value ?? ALL_SPACES}
                    data-sticky-archived-space-option={o.value ?? ALL_SPACES}
                    onSelect={() => setSpaceFilter(o.value)}
                  >
                    <span className="flex w-full items-center justify-between gap-4">
                      <span>{o.label}</span>
                      {activeSpace === o.value && (
                        <span aria-hidden="true">✓</span>
                      )}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null
        }
      />
    </section>
  );
}
