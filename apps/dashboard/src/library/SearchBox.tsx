import { APP_COMMAND_PALETTE_FLAG, hasSearchCriteria } from "@oa/shared";
import { Input } from "@oa/ui/shadcn";
import { useNavigate, useRouterState, useSearch } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useFolder } from "../api/folders";
import { useFlag } from "../api/useFlag";
import { folderIdFromPath } from "../folders/FolderTree";
import { shortcutsBlocked, useShortcutsEnabled } from "../layout/shortcuts";
import { PaletteHint } from "../palette/PaletteHint";
import { useCurrentSpace } from "../spaces/useCurrentSpace";

export const SEARCH_DEBOUNCE_MS = 250;
const PHONE = "(max-width: 639px)";

type SearchScope =
  | { kind: "folder"; id: string; name: string; key: string }
  | { kind: "space"; id: string; name: string; key: string };

/** Safely decode a URL folder segment, falling back to the raw segment. */
function decodeSegment(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Whether `query` matches, following changes. */
const useMedia = (query: string) => {
  const [on, setOn] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const sync = () => setOn(m.matches);
    sync();
    m.addEventListener("change", sync);
    return () => m.removeEventListener("change", sync);
  }, [query]);
  return on;
};

export function SearchBox() {
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });
  const onSearch = pathname === "/search";
  const address = useSearch({ strict: false }) as Record<string, unknown>;
  const filters = onSearch
    ? { ...address, q: undefined, space: undefined, folderId: undefined }
    : {};
  const locationParams = new URLSearchParams(searchStr);
  const urlQ = onSearch ? (locationParams.get("q") ?? "") : "";
  const foldersEnabled = useFlag("folders.enabled");
  // #4513: the Cmd+K hint; off, nothing below changes.
  const paletteOn = useFlag(APP_COMMAND_PALETTE_FLAG);
  const pathFolderId = foldersEnabled
    ? decodeSegment(folderIdFromPath(pathname))
    : undefined;
  const searchFolderId =
    foldersEnabled && onSearch
      ? locationParams.get("folderId") || undefined
      : undefined;
  const activeFolderId = pathFolderId ?? searchFolderId;
  const folderQ = useFolder(activeFolderId, {
    enabled: foldersEnabled && Boolean(activeFolderId),
  });

  // Inside a folder (#4223) or space (Design, 2026-10-22), search is scoped to
  // it: a removable "in <name>" chip at the field's start; removing it, or
  // Backspace on an empty field, searches everywhere. Results pages keep the
  // chip. Folder scope supersedes space scope since a folder lives in a space.
  const { space } = useCurrentSpace();
  const folderScope: SearchScope | null =
    foldersEnabled && activeFolderId
      ? {
          kind: "folder",
          id: activeFolderId,
          name: folderQ.data?.name ?? "Folder",
          key: `folder:${activeFolderId}`,
        }
      : null;
  const spaceScope: SearchScope | null = space
    ? {
        kind: "space",
        id: space.id,
        name: space.kind === "personal" ? "Personal" : space.name,
        key: `space:${space.id}`,
      }
    : null;
  const scopeSource = activeFolderId
    ? `folder:${activeFolderId}`
    : space
      ? `space:${space.id}`
      : null;
  const [unscoped, setUnscoped] = useState<string | null>(null);
  const [prevScopeSource, setPrevScopeSource] = useState<string | null>(
    scopeSource,
  );
  if (scopeSource !== prevScopeSource) {
    setPrevScopeSource(scopeSource);
    if (unscoped !== null) setUnscoped(null);
  }
  const rawScope = folderScope ?? spaceScope;
  const scope = rawScope && unscoped !== rawScope.key ? rawScope : null;
  const scopeName = scope?.name ?? null;
  const [value, setValue] = useState(urlQ);
  const canRestoreFolderScope = Boolean(
    !onSearch &&
      !value &&
      pathFolderId &&
      folderScope &&
      unscoped === folderScope.key &&
      !scope,
  );

  // Below 640px the chip drops "in" and the placeholder is just "Search".
  const phone = useMedia(PHONE);
  const chip = useRef<HTMLSpanElement>(null);
  const restoreBtn = useRef<HTMLButtonElement>(null);
  const [inset, setInset] = useState(0);
  const [rightInset, setRightInset] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the chip's text or viewport changes
  useLayoutEffect(() => {
    const el = chip.current;
    const measure = () => setInset(el ? el.offsetWidth + 10 : 0);
    measure();
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [scopeName, phone]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when restore button toggles
  useLayoutEffect(() => {
    const el = restoreBtn.current;
    const measure = () => setRightInset(el ? el.offsetWidth + 10 : 0);
    measure();
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [canRestoreFolderScope, phone]);

  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const shortcutsEnabled = useShortcutsEnabled();
  // #4372: "/" focuses the search box when no editable control has focus.
  useEffect(() => {
    if (!shortcutsEnabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key !== "/" ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.defaultPrevented
      )
        return;
      if (e.isComposing || shortcutsBlocked(e.target)) return;
      const el = input.current;
      if (!el || el.offsetParent === null) return;
      e.preventDefault();
      el.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shortcutsEnabled]);
  const folderReturnSearch = useRef<{
    folderId: string;
    search: Record<string, unknown>;
  } | null>(null);
  useLayoutEffect(() => {
    if (pathFolderId) {
      folderReturnSearch.current = {
        folderId: pathFolderId,
        search: Object.fromEntries(new URLSearchParams(searchStr)),
      };
    } else if (
      !onSearch ||
      folderReturnSearch.current?.folderId !== searchFolderId
    ) {
      folderReturnSearch.current = null;
    }
  }, [pathFolderId, onSearch, searchFolderId, searchStr]);
  // Don't clobber what's being typed when the URL syncs back.
  useEffect(() => {
    if (document.activeElement !== input.current) setValue(urlQ);
  }, [urlQ]);
  // A pending search must not hijack a later navigation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on route change only
  useEffect(() => () => clearTimeout(timer.current), [pathname]);
  const go = (search: object) =>
    void navigate({
      to: "/search",
      search: (previous: object) => ({
        ...(onSearch ? previous : {}),
        ...search,
      }),
      replace: onSearch,
    } as never);
  // Clearing an unfiltered keyword search returns to the Folder (#4223) or Library (#1640).
  const leave = (target?: SearchScope | null) => {
    if (target?.kind === "folder") {
      const savedSearch =
        folderReturnSearch.current?.folderId === target.id
          ? folderReturnSearch.current.search
          : {};
      void navigate({
        to: "/f/$folderId",
        params: { folderId: target.id },
        search: savedSearch,
        replace: true,
      } as never);
      return;
    }
    void navigate({
      to: "/",
      search: target?.kind === "space" ? { space: target.id } : {},
      replace: true,
    } as never);
  };
  const withScope = (q: string) =>
    scope?.kind === "folder"
      ? { q, folderId: scope.id }
      : scope?.kind === "space"
        ? { q, space: scope.id, folderId: undefined }
        : { q };
  const unscope = () => {
    if (!scope) return;
    setUnscoped(scope.key);
    clearTimeout(timer.current);
    if (onSearch) {
      const patch =
        scope.kind === "folder"
          ? { q: value, folderId: undefined }
          : { q: value, space: undefined };
      const fallbackScope = scope.kind === "folder" ? spaceScope : null;
      if (value.trim() || hasSearchCriteria(filters)) go(patch);
      else leave(fallbackScope);
    }
    input.current?.focus();
  };
  const restoreFolderScope = () => {
    setUnscoped(null);
    input.current?.focus();
  };
  const showHint = paletteOn && !value && !canRestoreFolderScope;
  const inputStyle =
    (scopeName && inset) || (canRestoreFolderScope && rightInset) || showHint
      ? {
          ...(scopeName && inset ? { paddingLeft: inset } : {}),
          ...(canRestoreFolderScope && rightInset
            ? { paddingRight: rightInset }
            : {}),
          ...(showHint ? { paddingRight: phone ? 30 : 54 } : {}),
        }
      : undefined;
  return (
    <div className="relative flex h-[30px] min-w-0 flex-1 items-center">
      {scopeName && (
        <span
          ref={chip}
          data-scope-chip=""
          data-scope-kind={scope?.kind}
          className="absolute left-[4px] z-10 inline-flex h-[22px] max-w-[45%] items-center gap-[2px] rounded-sm border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] pr-[2px] pl-[6px] text-[length:var(--oa-text-xs)] text-muted-foreground"
        >
          <span className="truncate" title={scopeName}>
            {phone ? scopeName : `in ${scopeName}`}
          </span>
          <button
            type="button"
            aria-label="Search everywhere"
            className="grid size-[18px] flex-none place-items-center rounded-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
            onClick={unscope}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              width="10"
              height="10"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </span>
      )}
      <Input
        ref={input}
        type="search"
        data-library-search=""
        aria-label={scopeName ? `Search in ${scopeName}` : "Search artifacts"}
        placeholder={
          scopeName
            ? phone
              ? "Search"
              : `Search ${scopeName}`
            : "Search titles and content"
        }
        style={inputStyle}
        className="h-[30px] min-w-0 flex-1 text-[length:var(--oa-text-sm)] md:text-[length:var(--oa-text-sm)]"
        value={value}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            clearTimeout(timer.current);
            go(withScope(value.trim()));
          }
          if (e.key === "Backspace" && !value && scope) {
            e.preventDefault();
            unscope();
          }
        }}
        onChange={(e) => {
          const q = e.target.value;
          setValue(q);
          clearTimeout(timer.current);
          if (!q.trim()) {
            if (onSearch && hasSearchCriteria(filters)) go(withScope(""));
            else if (onSearch) leave(scope);
            return;
          }
          timer.current = setTimeout(
            () => go(withScope(q)),
            SEARCH_DEBOUNCE_MS,
          );
        }}
      />
      {showHint && <PaletteHint phone={phone} />}
      {canRestoreFolderScope && (
        <button
          ref={restoreBtn}
          type="button"
          data-folder-restore-scope=""
          className="absolute right-[4px] z-10 inline-flex h-[22px] flex-none items-center rounded-sm px-[6px] text-[11px] font-medium whitespace-nowrap text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          onClick={restoreFolderScope}
        >
          Scope to folder
        </button>
      )}
    </div>
  );
}
