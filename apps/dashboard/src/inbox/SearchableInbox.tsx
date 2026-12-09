import {
  INBOX_BULK_MAX_ITEMS,
  INBOX_SAVED_FILTER_NAME_MAX,
  INBOX_SAVED_FILTERS_MAX,
  INBOX_SEARCH_DEFAULT_LIMIT,
  type InboxBulkBody,
  type InboxFacetItem,
  type InboxSavedFilter,
  InboxSavedFilterCreateBodySchema,
  InboxSavedFilterPatchBodySchema,
  type InboxSearchGroup,
  type InboxSearchItem,
  type InboxSearchPageGroup,
  type InboxSearchScope,
  parseInboxQuery,
} from "@oa/shared";
import { Skeleton } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import {
  BellOff,
  Bookmark,
  Bot,
  Check,
  ChevronDown,
  Clock,
  FileText,
  Folder,
  Pencil,
  User,
} from "lucide-react";
import {
  type FormEvent,
  type MouseEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiClientError } from "../api/client";
import {
  useCreateInboxFilter,
  useDeleteInboxFilter,
  useInboxBulkTriage,
  useInboxFacets,
  useInboxPresetCounts,
  useInboxSavedFilters,
  useInboxSearch,
  useUpdateInboxFilter,
} from "../api/inbox-search";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { AppMark } from "../bus/AgentApp";
import { RoleCard } from "../bus/RoleCard";
import { browserTimeZone, useMarkRead } from "../foryou/api";
import {
  agoText,
  askQuestion,
  safePath,
  waitMs,
  waitText,
} from "../foryou/model";
import { TabStrip } from "../layout/TabStrip";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AuthorFace, PresenceDot } from "../viewer/comments/AuthorFace";
import { askerLabel } from "./InboxPage";
import {
  type AutocompleteOption,
  activePresetId,
  applyAutocompleteInsertion,
  applyOnlyLiveQuery,
  type BulkSnoozePreset,
  findActiveSavedFilter,
  formatQualifierToken,
  getAutocompleteContext,
  getStaticSuggestions,
  harnessDisplayName,
  INBOX_PRESETS,
  INBOX_VIEWS,
  type InboxSearchState,
  type InboxUrlSearch,
  isEditableTarget,
  readPinnedSavedFilterIds,
  removeQueryToken,
  resolveInboxSearchState,
  SNOOZE_PRESET_OPTIONS,
  toInboxUrlSearch,
  writePinnedSavedFilterIds,
} from "./searchModel";
import "./searchable-inbox.css";

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}

function useOpenHref() {
  const navigate = useNavigate();
  return useCallback(
    (e: MouseEvent, href: string) => {
      const to = safePath(href);
      if (!to) {
        e.preventDefault();
        return;
      }
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
        return;
      }
      e.preventDefault();
      void navigate({ href: to });
    },
    [navigate],
  );
}

function RowAvatar({ item }: { item: InboxSearchItem }) {
  if (item.actor) {
    return (
      <span className="oa-ib-avatar-wrap">
        <AuthorFace a={item.actor} />
        {item.agentState !== null && (
          <PresenceDot on={item.agentState === "live"} />
        )}
      </span>
    );
  }
  const ch = item.kind === "away" ? "◔" : item.kind === "role" ? "⇄" : "•";
  return (
    <span
      aria-hidden="true"
      className="grid size-6 place-items-center rounded-full bg-[var(--oa-sunken)] text-[12px] text-[var(--oa-text-2)]"
    >
      {ch}
    </span>
  );
}

function resolveItemHref(item: InboxSearchItem): string {
  const fallback = item.artifact
    ? `/a/${encodeURIComponent(item.artifact.id)}`
    : "/";
  return safePath(item.href) ?? fallback;
}

function formatFilterError(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError) {
    const details = err.details as
      | { reason?: unknown; limit?: unknown }
      | undefined;
    if (err.status === 409 && details?.reason === "filter_limit") {
      const limit =
        typeof details.limit === "number"
          ? details.limit
          : INBOX_SAVED_FILTERS_MAX;
      return `You've reached the maximum of ${limit} saved filters. Delete one to save another.`;
    }
    if (err.message) return err.message;
  }
  return fallback;
}

function formatBulkError(err: unknown): string {
  if (err instanceof ApiClientError && err.message) {
    return err.message;
  }
  return "Couldn't apply bulk action. Your selection was preserved — try again.";
}

function TriCheckbox({
  checked,
  indeterminate,
  disabled,
  ariaLabel,
  dataAttr,
  onChange,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  dataAttr?: Record<string, string>;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = Boolean(indeterminate && !checked);
    }
  }, [indeterminate, checked]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="oa-ib-row-chk"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={onChange}
      {...dataAttr}
    />
  );
}

function InboxRow({
  item,
  focused,
  selected,
  groupedChild,
  selectDisabled,
  foldersEnabled,
  onToggleSelect,
  onOpenHref,
  onMarkRead,
  rowRef,
}: {
  item: InboxSearchItem;
  focused: boolean;
  selected: boolean;
  groupedChild?: boolean;
  selectDisabled?: boolean;
  foldersEnabled: boolean;
  onToggleSelect: (id: string) => void;
  onOpenHref: (e: MouseEvent, href: string) => void;
  onMarkRead: (id: string) => void;
  rowRef?: (el: HTMLLIElement | null) => void;
}) {
  const href = resolveItemHref(item);
  const isUnread =
    item.scope === "updates" && item.readAt === null && item.kind !== "away";
  const isAway = item.liveBucket === "away";
  const isNeeds = item.scope === "needs_you" && !isAway && !groupedChild;
  const ms = waitMs(item);
  const titleText =
    item.decision?.question ??
    (item.kind === "ask" ? askQuestion(item) : item.text);
  const actorName = item.actor ? askerLabel(item.actor) : null;
  const harnessLabel = item.agentHarness
    ? harnessDisplayName(item.agentHarness)
    : null;

  const rowClass = [
    "oa-ib-row",
    isNeeds ? "needs" : "",
    isAway ? "muted" : "",
    groupedChild ? "grouped-child" : "",
    selected ? "selected" : "",
    focused ? "focused" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <li
      ref={rowRef}
      tabIndex={-1}
      data-inbox-search-row={item.id}
      data-focused={focused ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      className={rowClass}
    >
      <div className="oa-ib-chk-wrap">
        <input
          type="checkbox"
          className="oa-ib-row-chk"
          data-inbox-row-checkbox={item.id}
          checked={selected}
          disabled={selectDisabled}
          aria-label={`Select ${titleText}`}
          onClick={(e) => e.stopPropagation()}
          onChange={() => onToggleSelect(item.id)}
        />
      </div>
      <RowAvatar item={item} />
      {item.kind === "role" && item.role ? (
        <div className="oa-ib-row-body">
          <div className="oa-ib-row-title">
            <RoleCard card={item.role} />
          </div>
          <div className="oa-ib-row-meta">
            <span>{agoText(item.createdAt)}</span>
          </div>
        </div>
      ) : (
        <div className="oa-ib-row-body">
          <div className="oa-ib-row-title">
            <a
              href={href}
              className="oa-ib-row-link"
              onClick={(e) => {
                if (isUnread) onMarkRead(item.id);
                onOpenHref(e, href);
              }}
            >
              <span>{titleText}</span>
              {isUnread && (
                <>
                  <span
                    aria-hidden="true"
                    data-unread-dot=""
                    className="oa-ib-unread-dot"
                  />
                  <span className="oa-sr">, unread</span>
                </>
              )}
            </a>
          </div>
          <div className="oa-ib-row-meta">
            {!groupedChild && item.artifact && (
              <span className="oa-ib-row-page">{item.artifact.title}</span>
            )}
            {actorName && (
              <>
                {!groupedChild && item.artifact && (
                  <span aria-hidden="true">·</span>
                )}
                <span className="inline-flex items-center gap-1">
                  {harnessLabel && (
                    <AppMark
                      product={harnessLabel}
                      kind={item.agentHarness ?? undefined}
                      name={harnessLabel}
                      className="size-[13px]"
                    />
                  )}
                  <span>
                    {actorName}
                    {harnessLabel ? ` (${harnessLabel})` : ""}
                  </span>
                </span>
              </>
            )}
            {ms !== undefined && !isAway && (
              <span className="oa-ib-pill oa-ib-pill-warn">{waitText(ms)}</span>
            )}
            {item.urgency === "approval" && (
              <span className="oa-ib-pill oa-ib-pill-danger">Approval</span>
            )}
            {item.snoozed && (
              <span className="oa-ib-pill oa-ib-pill-muted">Snoozed</span>
            )}
            {item.agentState === "away" && (
              <span className="oa-ib-pill oa-ib-pill-muted">Away</span>
            )}
            {item.decision?.status === "decided" && (
              <span className="oa-ib-pill oa-ib-pill-ok">
                {item.decision.answer
                  ? `Decided: ${item.decision.answer}`
                  : "Decided"}
              </span>
            )}
            {item.decision?.changed && (
              <span className="oa-ib-pill oa-ib-pill-warn">Changed</span>
            )}
            {foldersEnabled && item.folder && (
              <span className="oa-ib-pill oa-ib-pill-muted">
                {item.folder.name}
              </span>
            )}
            <span>· {agoText(item.createdAt)}</span>
          </div>
        </div>
      )}
    </li>
  );
}

function facetOption(
  kind: "from" | "page" | "folder",
  facet: InboxFacetItem,
  negated: boolean,
  column: "left" | "right",
): AutocompleteOption {
  const tok = formatQualifierToken(kind, facet.value, negated);
  const countLabel = `${facet.count} ${facet.count === 1 ? "item" : "items"}`;
  return {
    id: `facet:${kind}:${facet.id ?? facet.value}:${negated ? "neg" : "pos"}`,
    code: tok,
    description:
      kind === "from" && facet.actorKind === "agent"
        ? `Agent · ${countLabel}`
        : countLabel,
    insertion: tok,
    negated,
    count: facet.count,
    actorKind: facet.actorKind,
    column,
  };
}

export function SearchableInbox({ urlSearch }: { urlSearch: InboxUrlSearch }) {
  useDocumentTitle("Inbox");
  const navigate = useNavigate();
  const openHref = useOpenHref();
  const markRead = useMarkRead();
  const foldersEnabled = useFlag("folders.enabled");
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const userId = me?.user.id ?? null;

  const state = useMemo(() => resolveInboxSearchState(urlSearch), [urlSearch]);

  const [draftQ, setDraftQ] = useState(state.q);
  const [cursorPos, setCursorPos] = useState(state.q.length);
  const [acOpen, setAcOpen] = useState(false);
  const [acActiveIdx, setAcActiveIdx] = useState(0);
  const [savedOpen, setSavedOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [awayOpen, setAwayOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(
    () => new Set(),
  );
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [bulkNotice, setBulkNotice] = useState<{
    kind: "error" | "info";
    message: string;
  } | null>(null);
  const [activeFilterId, setActiveFilterId] = useState<string | null>(null);
  const [filterDialog, setFilterDialog] = useState<
    null | { mode: "create" } | { mode: "edit"; filter: InboxSavedFilter }
  >(null);
  const [filterName, setFilterName] = useState("");
  const [filterQuery, setFilterQuery] = useState("");
  const [filterPin, setFilterPin] = useState(true);
  const [filterError, setFilterError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [pinnedFilterIds, setPinnedFilterIds] = useState<string[]>(() =>
    readPinnedSavedFilterIds(userId),
  );

  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchWrapRef = useRef<HTMLDivElement>(null);
  const savedWrapRef = useRef<HTMLDivElement>(null);
  const shortcutsWrapRef = useRef<HTMLDivElement>(null);
  const filterNameInputRef = useRef<HTMLInputElement>(null);
  const snoozeWrapRef = useRef<HTMLDivElement>(null);
  const snoozeFirstItemRef = useRef<HTMLButtonElement>(null);
  const rowRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const draftQRef = useRef(draftQ);
  draftQRef.current = draftQ;
  const focusedRowIdRef = useRef<string | null>(focusedRowId);
  focusedRowIdRef.current = focusedRowId;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const tabIdPrefix = useId();
  const listboxId = useId();
  const savedPopoverId = useId();
  const shortcutsPopoverId = useId();
  const snoozeMenuId = useId();

  // Re-sync pinned saved filters whenever userId settles.
  useEffect(() => {
    setPinnedFilterIds(readPinnedSavedFilterIds(userId));
  }, [userId]);

  const updatePinnedIds = useCallback(
    (updater: (prev: string[]) => string[]) => {
      setPinnedFilterIds((prev) => {
        const next = updater(prev);
        writePinnedSavedFilterIds(next, userId);
        return next;
      });
    },
    [userId],
  );

  const togglePinFilter = useCallback(
    (id: string) => {
      updatePinnedIds((prev) =>
        prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
      );
    },
    [updatePinnedIds],
  );

  // Keep draftQ in sync with URL navigation (Back/Forward, presets, views, chip removal),
  // preserving trailing whitespace when the trimmed query already matches the URL.
  useEffect(() => {
    if (draftQRef.current.trim() === state.q.trim()) return;
    setDraftQ(state.q);
    setCursorPos(state.q.length);
  }, [state.q]);

  const commitState = useCallback(
    (next: Partial<InboxSearchState>, opts?: { replace?: boolean }) => {
      const merged: InboxSearchState = {
        q: next.q !== undefined ? next.q : state.q,
        scope: next.scope !== undefined ? next.scope : state.scope,
        group: next.group !== undefined ? next.group : state.group,
        page: next.page !== undefined ? next.page : state.page,
      };
      void navigate({
        to: "/inbox",
        search: toInboxUrlSearch(merged) as never,
        replace: opts?.replace ?? false,
      });
    },
    [navigate, state.group, state.page, state.q, state.scope],
  );

  // Debounce free-form typing into URL + search API so rapid typing stays crisp.
  useEffect(() => {
    if (draftQ.trim() === state.q.trim()) return;
    const id = window.setTimeout(() => {
      commitState({ q: draftQ, page: 1 }, { replace: true });
    }, 180);
    return () => window.clearTimeout(id);
  }, [draftQ, state.q, commitState]);

  const searchQuery = useInboxSearch(
    {
      q: state.q,
      scope: state.scope,
      group: state.group,
      page: state.page,
      limit: INBOX_SEARCH_DEFAULT_LIMIT,
    },
    true,
  );
  const presetCounts = useInboxPresetCounts(INBOX_PRESETS, true);
  const savedFiltersQuery = useInboxSavedFilters(true);
  const createFilter = useCreateInboxFilter();
  const updateFilter = useUpdateInboxFilter();
  const deleteFilter = useDeleteInboxFilter();
  const bulkTriage = useInboxBulkTriage();

  const savedFilters = useMemo(
    () =>
      savedFiltersQuery.isError ? [] : (savedFiltersQuery.data?.filters ?? []),
    [savedFiltersQuery.isError, savedFiltersQuery.data?.filters],
  );
  const activeSavedFilter = useMemo(
    () => findActiveSavedFilter(state.q, savedFilters, activeFilterId),
    [state.q, savedFilters, activeFilterId],
  );
  const pinnedFilterSet = useMemo(
    () => new Set(pinnedFilterIds),
    [pinnedFilterIds],
  );
  const pinnedSavedFilters = useMemo(
    () => savedFilters.filter((f) => pinnedFilterSet.has(f.id)),
    [savedFilters, pinnedFilterSet],
  );

  // Contextual autocomplete + live async facets
  const acCtx = useMemo(
    () => getAutocompleteContext(draftQ, cursorPos, foldersEnabled),
    [draftQ, cursorPos, foldersEnabled],
  );

  const facetNeedle = acCtx.mode === "value" ? acCtx.valuePrefix : "";
  const debouncedFacetNeedle = useDebouncedValue(facetNeedle, 140);

  const activeFacetKind =
    acCtx.mode === "value" && acCtx.facetKind ? acCtx.facetKind : null;
  const isFacetDebouncing =
    activeFacetKind !== null && facetNeedle !== debouncedFacetNeedle;

  const fromFacets = useInboxFacets(
    {
      kind: "from",
      q: activeFacetKind === "from" ? debouncedFacetNeedle : "",
      scope: state.scope,
    },
    acOpen && (acCtx.mode === "root" || activeFacetKind === "from"),
  );

  const pageFacets = useInboxFacets(
    {
      kind: "page",
      q: activeFacetKind === "page" ? debouncedFacetNeedle : "",
      scope: state.scope,
    },
    acOpen && (acCtx.mode === "root" || activeFacetKind === "page"),
  );

  const folderFacets = useInboxFacets(
    {
      kind: "folder",
      q: activeFacetKind === "folder" ? debouncedFacetNeedle : "",
      scope: state.scope,
    },
    acOpen && foldersEnabled && activeFacetKind === "folder",
  );

  const { leftOptions, rightOptions, allOptions, facetsLoading } =
    useMemo(() => {
      const staticOpts = getStaticSuggestions(acCtx, foldersEnabled);
      if (acCtx.mode === "root") {
        const right: AutocompleteOption[] = [];
        for (const f of (fromFacets.data?.facets ?? []).slice(0, 3)) {
          right.push(facetOption("from", f, acCtx.negated, "right"));
        }
        for (const f of (pageFacets.data?.facets ?? []).slice(0, 3)) {
          right.push(facetOption("page", f, acCtx.negated, "right"));
        }
        return {
          leftOptions: staticOpts,
          rightOptions: right,
          allOptions: [...staticOpts, ...right],
          facetsLoading: fromFacets.isFetching || pageFacets.isFetching,
        };
      }

      if (activeFacetKind === "from") {
        const pending = isFacetDebouncing || fromFacets.isFetching;
        const dyn = pending
          ? []
          : (fromFacets.data?.facets ?? []).map((f) =>
              facetOption("from", f, acCtx.negated, "right"),
            );
        return {
          leftOptions: staticOpts,
          rightOptions: dyn,
          allOptions: [...staticOpts, ...dyn],
          facetsLoading: pending,
        };
      }
      if (activeFacetKind === "page") {
        const pending = isFacetDebouncing || pageFacets.isFetching;
        const dyn = pending
          ? []
          : (pageFacets.data?.facets ?? []).map((f) =>
              facetOption("page", f, acCtx.negated, "left"),
            );
        return {
          leftOptions: dyn,
          rightOptions: [] as AutocompleteOption[],
          allOptions: dyn,
          facetsLoading: pending,
        };
      }
      if (activeFacetKind === "folder") {
        const pending = isFacetDebouncing || folderFacets.isFetching;
        const dyn = pending
          ? []
          : (folderFacets.data?.facets ?? [])
              .filter((f) => f.value !== "none")
              .map((f) => facetOption("folder", f, acCtx.negated, "right"));
        return {
          leftOptions: staticOpts,
          rightOptions: dyn,
          allOptions: [...staticOpts, ...dyn],
          facetsLoading: pending,
        };
      }
      return {
        leftOptions: staticOpts,
        rightOptions: [] as AutocompleteOption[],
        allOptions: staticOpts,
        facetsLoading: false,
      };
    }, [
      acCtx,
      activeFacetKind,
      foldersEnabled,
      isFacetDebouncing,
      fromFacets.data,
      fromFacets.isFetching,
      pageFacets.data,
      pageFacets.isFetching,
      folderFacets.data,
      folderFacets.isFetching,
    ]);

  const autoHighlightFirst =
    acCtx.mode === "value" || !acCtx.prefix || leftOptions.length > 0;
  const acCtxKey =
    acCtx.mode === "root"
      ? `root:${acCtx.negated ? "-" : ""}${acCtx.prefix}`
      : `val:${acCtx.negated ? "-" : ""}${acCtx.qualifier}:${acCtx.valuePrefix}`;
  const prevAcCtxKeyRef = useRef(acCtxKey);

  // Keep active autocomplete index in range and reset appropriately when context changes.
  useEffect(() => {
    const ctxChanged = prevAcCtxKeyRef.current !== acCtxKey;
    prevAcCtxKeyRef.current = acCtxKey;
    setAcActiveIdx((idx) => {
      if (allOptions.length === 0) return -1;
      if (ctxChanged) return autoHighlightFirst ? 0 : -1;
      if (idx < 0) return autoHighlightFirst ? 0 : -1;
      return Math.min(idx, allOptions.length - 1);
    });
  }, [acCtxKey, allOptions.length, autoHighlightFirst]);

  // Close autocomplete on outside pointer down.
  useEffect(() => {
    if (!acOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        searchWrapRef.current &&
        e.target instanceof Node &&
        !searchWrapRef.current.contains(e.target)
      ) {
        setAcOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [acOpen]);

  // Close Saved filters popover on outside pointer down.
  useEffect(() => {
    if (!savedOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        savedWrapRef.current &&
        e.target instanceof Node &&
        !savedWrapRef.current.contains(e.target)
      ) {
        setSavedOpen(false);
        setFilterDialog(null);
        setFilterError(null);
        setConfirmDeleteId(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [savedOpen]);

  // Close Shortcuts popover on outside pointer down.
  useEffect(() => {
    if (!shortcutsOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        shortcutsWrapRef.current &&
        e.target instanceof Node &&
        !shortcutsWrapRef.current.contains(e.target)
      ) {
        setShortcutsOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [shortcutsOpen]);

  const parsedLocal = useMemo(() => parseInboxQuery(draftQ), [draftQ]);
  const currentPresetId = useMemo(() => activePresetId(state), [state]);

  // Auto-open away drawer if the user explicitly filters for agent:away.
  const explicitlyAway = parsedLocal.filters.agent.includes("away");
  const effectiveAwayOpen = awayOpen || explicitlyAway;

  const data = searchQuery.data;
  const items = data?.items ?? [];
  const splitMeta = data?.splitLiveAway;
  const splitEnabled = state.group === "date" && splitMeta?.enabled === true;

  const liveItems = useMemo(
    () =>
      splitEnabled ? items.filter((it) => it.liveBucket !== "away") : items,
    [items, splitEnabled],
  );
  const awayItems = useMemo(
    () => (splitEnabled ? items.filter((it) => it.liveBucket === "away") : []),
    [items, splitEnabled],
  );

  const pageGroups: InboxSearchPageGroup[] = useMemo(() => {
    if (state.group !== "page") return [];
    if (data?.groups) return data.groups;
    const byKey = new Map<string, InboxSearchItem[]>();
    for (const item of items) {
      const key = item.artifact?.id ?? "general";
      const list = byKey.get(key);
      if (list) list.push(item);
      else byKey.set(key, [item]);
    }
    return [...byKey.entries()].map(([key, grpItems]) => {
      const head = grpItems[0] as InboxSearchItem;
      return {
        key,
        artifact: head.artifact,
        folder: head.folder,
        count: grpItems.length,
        totalInGroup: grpItems.length,
        latestAt: head.createdAt,
        items: grpItems,
      };
    });
  }, [state.group, data?.groups, items]);

  // Flat list of currently visible rows for j/k/Enter keyboard navigation.
  const visibleRows: InboxSearchItem[] = useMemo(() => {
    if (state.group === "page") {
      const out: InboxSearchItem[] = [];
      for (const g of pageGroups) {
        if (!collapsedGroups.has(g.key)) out.push(...g.items);
      }
      return out;
    }
    if (splitEnabled) {
      return effectiveAwayOpen ? [...liveItems, ...awayItems] : liveItems;
    }
    return items;
  }, [
    state.group,
    pageGroups,
    collapsedGroups,
    splitEnabled,
    effectiveAwayOpen,
    liveItems,
    awayItems,
    items,
  ]);

  const isPlaceholder = searchQuery.isPlaceholderData;
  const triageDisabled = bulkTriage.isPending || isPlaceholder;

  // Reset focused row & selection when query/scope/page/group changes so stale IDs are never triaged.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset when inbox search state changes
  useEffect(() => {
    focusedRowIdRef.current = null;
    setFocusedRowId(null);
    selectedIdsRef.current = new Set();
    setSelectedIds(new Set());
    setSnoozeOpen(false);
    setBulkNotice(null);
  }, [state.q, state.scope, state.group, state.page]);

  // Clear focused row ID if that item disappears from visible rows (e.g. removed by Done/Snooze or group collapse).
  useEffect(() => {
    if (isPlaceholder) return;
    if (
      focusedRowId !== null &&
      !visibleRows.some((row) => row.id === focusedRowId)
    ) {
      focusedRowIdRef.current = null;
      setFocusedRowId(null);
    }
  }, [visibleRows, focusedRowId, isPlaceholder]);

  // Prune vanished item IDs after refetches on the same view/page.
  useEffect(() => {
    if (!data || isPlaceholder) return;
    const valid = new Set(data.items.map((it) => it.id));
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [data, isPlaceholder]);

  // Close Snooze popover on outside pointer down or when selection empties.
  useEffect(() => {
    if (!snoozeOpen) return;
    if (selectedIds.size === 0) {
      setSnoozeOpen(false);
      return;
    }
    const onPointerDown = (e: PointerEvent) => {
      if (
        snoozeWrapRef.current &&
        e.target instanceof Node &&
        !snoozeWrapRef.current.contains(e.target)
      ) {
        setSnoozeOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [snoozeOpen, selectedIds.size]);

  const toggleRowSelect = useCallback(
    (id: string) => {
      if (triageDisabled) return;
      setBulkNotice(null);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) {
          next.delete(id);
          return next;
        }
        if (next.size >= INBOX_BULK_MAX_ITEMS) {
          setBulkNotice({
            kind: "info",
            message: `You can select up to ${INBOX_BULK_MAX_ITEMS} items per bulk action.`,
          });
          return prev;
        }
        next.add(id);
        return next;
      });
    },
    [triageDisabled],
  );

  const visibleRowIds = useMemo(
    () => visibleRows.map((r) => r.id),
    [visibleRows],
  );
  const selectedVisibleCount = useMemo(
    () => visibleRowIds.filter((id) => selectedIds.has(id)).length,
    [visibleRowIds, selectedIds],
  );
  const allVisibleSelected =
    visibleRowIds.length > 0 && selectedVisibleCount === visibleRowIds.length;
  const someVisibleSelected =
    selectedVisibleCount > 0 && selectedVisibleCount < visibleRowIds.length;

  const toggleSelectAll = useCallback(() => {
    if (triageDisabled) return;
    setBulkNotice(null);
    if (allVisibleSelected) {
      setSelectedIds(new Set());
      setSnoozeOpen(false);
      return;
    }
    const capped = visibleRowIds.slice(0, INBOX_BULK_MAX_ITEMS);
    setSelectedIds(new Set(capped));
    if (visibleRowIds.length > INBOX_BULK_MAX_ITEMS) {
      setBulkNotice({
        kind: "info",
        message: `Selected the first ${INBOX_BULK_MAX_ITEMS} items (maximum per batch).`,
      });
    }
  }, [triageDisabled, allVisibleSelected, visibleRowIds]);

  const togglePageGroupSelect = useCallback(
    (groupItems: readonly InboxSearchItem[]) => {
      if (triageDisabled) return;
      setBulkNotice(null);
      const ids = groupItems.map((it) => it.id);
      setSelectedIds((prev) => {
        const allInGroupSelected =
          ids.length > 0 && ids.every((id) => prev.has(id));
        const next = new Set(prev);
        if (allInGroupSelected) {
          for (const id of ids) next.delete(id);
          return next;
        }
        let cappedHit = false;
        for (const id of ids) {
          if (next.has(id)) continue;
          if (next.size >= INBOX_BULK_MAX_ITEMS) {
            cappedHit = true;
            break;
          }
          next.add(id);
        }
        if (cappedHit) {
          setBulkNotice({
            kind: "info",
            message: `Selection capped at ${INBOX_BULK_MAX_ITEMS} items per batch.`,
          });
        }
        return next;
      });
    },
    [triageDisabled],
  );

  const runBulkAction = useCallback(
    (
      action: InboxBulkBody["action"],
      snoozePreset?: BulkSnoozePreset,
      explicitIds?: string[],
    ) => {
      if (triageDisabled) return;
      const targetIds = explicitIds ?? [...selectedIdsRef.current];
      if (targetIds.length === 0) return;
      if (targetIds.length > INBOX_BULK_MAX_ITEMS) {
        setBulkNotice({
          kind: "error",
          message: `Select at most ${INBOX_BULK_MAX_ITEMS} items per batch.`,
        });
        return;
      }

      let body: InboxBulkBody;
      if (action === "snooze") {
        body = {
          action: "snooze",
          until: snoozePreset ?? "1h",
          timeZone: browserTimeZone(),
          itemIds: targetIds,
        };
      } else if (action === "mute_source") {
        body = { action: "mute_source", itemIds: targetIds };
      } else if (action === "read") {
        body = { action: "read", itemIds: targetIds };
      } else {
        body = { action: "done", itemIds: targetIds };
      }

      setBulkNotice(null);
      setSnoozeOpen(false);
      bulkTriage.mutate(body, {
        onSuccess: (res) => {
          setSelectedIds((prev) => {
            const next = new Set(prev);
            for (const id of targetIds) next.delete(id);
            return next;
          });
          if (
            action !== "read" &&
            res.updated > 0 &&
            res.skipped === 0 &&
            focusedRowIdRef.current !== null &&
            targetIds.includes(focusedRowIdRef.current)
          ) {
            focusedRowIdRef.current = null;
            setFocusedRowId(null);
          }
          if (res.skipped > 0 && res.updated === 0) {
            setBulkNotice({
              kind: "info",
              message: `No items updated (${res.skipped} already handled or skipped).`,
            });
          } else if (res.skipped > 0 && res.updated > 0) {
            setBulkNotice({
              kind: "info",
              message: `Updated ${res.updated} ${res.updated === 1 ? "item" : "items"}; ${res.skipped} skipped.`,
            });
          } else {
            setBulkNotice(null);
          }
        },
        onError: (err) => {
          setBulkNotice({ kind: "error", message: formatBulkError(err) });
        },
      });
    },
    [triageDisabled, bulkTriage],
  );

  const openCreateFilter = useCallback(() => {
    setAcOpen(false);
    setSnoozeOpen(false);
    setShortcutsOpen(false);
    setConfirmDeleteId(null);
    setSavedOpen(true);
    setFilterDialog({ mode: "create" });
    setFilterName("");
    setFilterQuery(draftQRef.current.trim());
    setFilterPin(true);
    setFilterError(null);
    requestAnimationFrame(() => filterNameInputRef.current?.focus());
  }, []);

  const openEditFilter = useCallback(
    (filter: InboxSavedFilter) => {
      setAcOpen(false);
      setSnoozeOpen(false);
      setShortcutsOpen(false);
      setConfirmDeleteId(null);
      setSavedOpen(true);
      setFilterDialog({ mode: "edit", filter });
      setFilterName(filter.name);
      setFilterQuery(filter.query);
      setFilterPin(pinnedFilterSet.has(filter.id));
      setFilterError(null);
      requestAnimationFrame(() => filterNameInputRef.current?.focus());
    },
    [pinnedFilterSet],
  );

  const closeFilterDialog = useCallback(() => {
    setFilterDialog(null);
    setFilterError(null);
  }, []);

  const handleSubmitFilter = (e: FormEvent) => {
    e.preventDefault();
    if (!filterDialog) return;
    if (createFilter.isPending || updateFilter.isPending) return;

    const parsed = InboxSavedFilterCreateBodySchema.safeParse({
      name: filterName,
      query: filterQuery,
    });
    if (!parsed.success) {
      setFilterError(
        parsed.error.issues[0]?.message ??
          "Enter a valid filter name and query.",
      );
      return;
    }

    setFilterError(null);
    if (filterDialog.mode === "create") {
      const shouldPin = filterPin;
      createFilter.mutate(parsed.data, {
        onSuccess: (created) => {
          if (shouldPin) {
            updatePinnedIds((prev) =>
              prev.includes(created.id) ? prev : [...prev, created.id],
            );
          }
          if (
            parseInboxQuery(created.query).canonical ===
            parseInboxQuery(state.q).canonical
          ) {
            setActiveFilterId(created.id);
          }
          setFilterDialog(null);
          setFilterName("");
          setFilterError(null);
        },
        onError: (err) => {
          setFilterError(
            formatFilterError(err, "Couldn't save filter. Try again."),
          );
        },
      });
      return;
    }

    const patchParsed = InboxSavedFilterPatchBodySchema.safeParse({
      name: parsed.data.name,
      query: parsed.data.query,
    });
    if (!patchParsed.success) {
      setFilterError(
        patchParsed.error.issues[0]?.message ??
          "Enter a valid filter name and query.",
      );
      return;
    }

    const targetId = filterDialog.filter.id;
    const shouldPin = filterPin;
    updateFilter.mutate(
      { id: targetId, body: patchParsed.data },
      {
        onSuccess: (updated) => {
          updatePinnedIds((prev) =>
            shouldPin
              ? prev.includes(updated.id)
                ? prev
                : [...prev, updated.id]
              : prev.filter((x) => x !== updated.id),
          );
          if (
            activeSavedFilter?.id === updated.id &&
            updated.query !== state.q.trim()
          ) {
            setActiveFilterId(updated.id);
            setDraftQ(updated.query);
            commitState({ q: updated.query, page: 1 });
          }
          setFilterDialog(null);
          setFilterError(null);
        },
        onError: (err) => {
          setFilterError(
            formatFilterError(err, "Couldn't update filter. Try again."),
          );
        },
      },
    );
  };

  const handleConfirmDeleteFilter = (id: string) => {
    if (deleteFilter.isPending) return;
    deleteFilter.mutate(id, {
      onSuccess: () => {
        setConfirmDeleteId(null);
        setActiveFilterId((prev) => (prev === id ? null : prev));
        updatePinnedIds((prev) => prev.filter((x) => x !== id));
        if (filterDialog?.mode === "edit" && filterDialog.filter.id === id) {
          setFilterDialog(null);
          setFilterError(null);
        }
      },
      onError: (err) => {
        setConfirmDeleteId(null);
        setBulkNotice({
          kind: "error",
          message: formatFilterError(err, "Couldn't delete saved filter."),
        });
      },
    });
  };

  const handleSelectSavedFilter = (filter: InboxSavedFilter) => {
    setAcOpen(false);
    setSnoozeOpen(false);
    setShortcutsOpen(false);
    setSavedOpen(false);
    setFilterDialog(null);
    setConfirmDeleteId(null);
    setActiveFilterId(filter.id);
    setDraftQ(filter.query);
    commitState({ q: filter.query, page: 1 });
  };

  const applyOption = useCallback(
    (opt: AutocompleteOption) => {
      const { nextValue, nextCursor } = applyAutocompleteInsertion(
        draftQ,
        acCtx,
        opt.insertion,
        !opt.keepOpen,
      );
      setActiveFilterId(null);
      setDraftQ(nextValue);
      setCursorPos(nextCursor);
      setAcActiveIdx(0);
      if (!opt.keepOpen) {
        setAcOpen(false);
        commitState({ q: nextValue, page: 1 });
      } else {
        setAcOpen(true);
      }
      requestAnimationFrame(() => {
        const el = searchInputRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextCursor, nextCursor);
        }
      });
    },
    [draftQ, acCtx, commitState],
  );

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (acOpen && allOptions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setAcActiveIdx((i) => (i < 0 ? 0 : (i + 1) % allOptions.length));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setAcActiveIdx((i) => (i <= 0 ? allOptions.length - 1 : i - 1));
        return;
      }
      if (e.key === "Tab" || e.key === "Enter") {
        const picked = acActiveIdx >= 0 ? allOptions[acActiveIdx] : undefined;
        if (picked) {
          e.preventDefault();
          applyOption(picked);
          return;
        }
      }
    }

    if (e.key === "Escape") {
      e.preventDefault();
      if (acOpen) {
        setAcOpen(false);
      } else {
        searchInputRef.current?.blur();
      }
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      setAcOpen(false);
      if (
        parseInboxQuery(draftQ).canonical !== parseInboxQuery(state.q).canonical
      ) {
        setActiveFilterId(null);
      }
      commitState({ q: draftQ, page: 1 });
    }
  };

  // Global keyboard shortcuts: / focuses search, ? toggles shortcuts popover, j/k moves row focus, x selects, e marks done, h snoozes, Enter opens, Escape clears.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;

      if (e.key === "?") {
        e.preventDefault();
        setAcOpen(false);
        setSnoozeOpen(false);
        setSavedOpen(false);
        setFilterDialog(null);
        setShortcutsOpen((open) => !open);
        return;
      }

      if (e.key === "/") {
        e.preventDefault();
        setSnoozeOpen(false);
        setSavedOpen(false);
        setShortcutsOpen(false);
        setFilterDialog(null);
        searchInputRef.current?.focus();
        setAcOpen(true);
        return;
      }

      if (e.key === "Escape") {
        if (snoozeOpen) {
          setSnoozeOpen(false);
          return;
        }
        if (shortcutsOpen) {
          setShortcutsOpen(false);
          return;
        }
        if (filterDialog) {
          setFilterDialog(null);
          setFilterError(null);
          return;
        }
        if (confirmDeleteId) {
          setConfirmDeleteId(null);
          return;
        }
        if (savedOpen) {
          setSavedOpen(false);
          return;
        }
        setAcOpen(false);
        focusedRowIdRef.current = null;
        setFocusedRowId(null);
        return;
      }

      if (visibleRows.length === 0) return;

      if (e.key === "j") {
        e.preventDefault();
        const currentIdx = focusedRowIdRef.current
          ? visibleRows.findIndex((r) => r.id === focusedRowIdRef.current)
          : -1;
        const nextIdx = Math.min(currentIdx + 1, visibleRows.length - 1);
        const nextRow = visibleRows[nextIdx];
        if (!nextRow) return;
        focusedRowIdRef.current = nextRow.id;
        setFocusedRowId(nextRow.id);
        const el = rowRefs.current.get(nextRow.id);
        el?.scrollIntoView({ block: "nearest" });
        el?.focus({ preventScroll: true });
        return;
      }

      if (e.key === "k") {
        e.preventDefault();
        const currentIdx = focusedRowIdRef.current
          ? visibleRows.findIndex((r) => r.id === focusedRowIdRef.current)
          : -1;
        const nextIdx = currentIdx <= 0 ? 0 : currentIdx - 1;
        const nextRow = visibleRows[nextIdx];
        if (!nextRow) return;
        focusedRowIdRef.current = nextRow.id;
        setFocusedRowId(nextRow.id);
        const el = rowRefs.current.get(nextRow.id);
        el?.scrollIntoView({ block: "nearest" });
        el?.focus({ preventScroll: true });
        return;
      }

      if (e.key === "x") {
        if (e.repeat || triageDisabled) return;
        const row = focusedRowIdRef.current
          ? visibleRows.find((r) => r.id === focusedRowIdRef.current)
          : undefined;
        if (!row) return;
        e.preventDefault();
        toggleRowSelect(row.id);
        return;
      }

      if (e.key === "e") {
        if (e.repeat || triageDisabled) return;
        const focusedRow = focusedRowIdRef.current
          ? visibleRows.find((r) => r.id === focusedRowIdRef.current)
          : undefined;
        const targetIds =
          selectedIdsRef.current.size > 0
            ? [...selectedIdsRef.current]
            : focusedRow
              ? [focusedRow.id]
              : [];
        if (targetIds.length === 0) return;
        e.preventDefault();
        runBulkAction("done", undefined, targetIds);
        return;
      }

      if (e.key === "h") {
        if (e.repeat || triageDisabled) return;
        if (selectedIdsRef.current.size > 0) {
          e.preventDefault();
          setSnoozeOpen(true);
          requestAnimationFrame(() => snoozeFirstItemRef.current?.focus());
          return;
        }
        const row = focusedRowIdRef.current
          ? visibleRows.find((r) => r.id === focusedRowIdRef.current)
          : undefined;
        if (!row) return;
        e.preventDefault();
        setSelectedIds(new Set([row.id]));
        setSnoozeOpen(true);
        requestAnimationFrame(() => snoozeFirstItemRef.current?.focus());
        return;
      }

      if (e.key === "Enter" && focusedRowIdRef.current) {
        if (e.repeat) return;
        const target = e.target;
        if (
          target instanceof HTMLElement &&
          target.closest("a, button, summary")
        ) {
          return;
        }
        const row = visibleRows.find((r) => r.id === focusedRowIdRef.current);
        if (!row) return;
        e.preventDefault();
        const to = resolveItemHref(row);
        if (
          row.scope === "updates" &&
          row.readAt === null &&
          row.kind !== "away"
        ) {
          markRead.mutate([row.id]);
        }
        void navigate({ href: to });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    visibleRows,
    markRead,
    navigate,
    snoozeOpen,
    shortcutsOpen,
    savedOpen,
    filterDialog,
    confirmDeleteId,
    toggleRowSelect,
    runBulkAction,
    triageDisabled,
  ]);

  const handleSelectView = (scope: InboxSearchScope) => {
    setAcOpen(false);
    setSavedOpen(false);
    setShortcutsOpen(false);
    setActiveFilterId(null);
    setDraftQ("");
    commitState({ scope, q: "", page: 1 });
  };

  const handleSelectPreset = (presetId: string) => {
    const preset = INBOX_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setAcOpen(false);
    setSavedOpen(false);
    setShortcutsOpen(false);
    setActiveFilterId(null);
    setDraftQ(preset.query);
    commitState({ scope: preset.scope, q: preset.query, page: 1 });
  };

  const handleGroupChange = (group: InboxSearchGroup) => {
    if (group === state.group) return;
    setCollapsedGroups(new Set());
    commitState({ group, page: 1 });
  };

  const handleClearQuery = () => {
    setActiveFilterId(null);
    setDraftQ("");
    setAcOpen(false);
    commitState({
      q: "",
      scope: state.scope === "all" ? "needs_you" : state.scope,
      page: 1,
    });
  };

  const handleRemoveToken = (idx: number) => {
    const next = removeQueryToken(draftQ, idx);
    setActiveFilterId(null);
    setDraftQ(next);
    commitState({ q: next, page: 1 });
  };

  const handleOnlyLive = () => {
    const next = applyOnlyLiveQuery(draftQ);
    setActiveFilterId(null);
    setDraftQ(next);
    setAcOpen(false);
    commitState({ scope: "needs_you", q: next, page: 1 });
  };

  const toggleGroupCollapse = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const total = data?.total ?? 0;
  const pageSize = data?.pageSize ?? INBOX_SEARCH_DEFAULT_LIMIT;
  const maxValidPage = Math.max(1, Math.ceil(total / pageSize));
  const isOutOfRangePage =
    !searchQuery.isPlaceholderData &&
    !searchQuery.isError &&
    data !== undefined &&
    data.page === state.page &&
    state.page > 1 &&
    (total === 0 || (state.page - 1) * pageSize >= total);

  useEffect(() => {
    if (!isOutOfRangePage) return;
    commitState({ page: maxValidPage }, { replace: true });
  }, [isOutOfRangePage, maxValidPage, commitState]);

  const displayPage = data?.page ?? state.page;
  const rawStartIdx =
    total === 0 || items.length === 0 ? 0 : (displayPage - 1) * pageSize + 1;
  const rawEndIdx =
    total === 0 || items.length === 0
      ? 0
      : Math.min(total, (displayPage - 1) * pageSize + items.length);
  const startIdx = rawStartIdx > rawEndIdx ? rawEndIdx : rawStartIdx;
  const endIdx = rawEndIdx;
  const hasSettledEmpty = Boolean(
    data &&
      !searchQuery.isPlaceholderData &&
      !searchQuery.isError &&
      data.total === 0,
  );
  const canPrev = state.page > 1 && !hasSettledEmpty;
  const canNext = !isOutOfRangePage && total > 0 && data?.hasMore === true;

  const warnings = data?.parsed.warnings ?? parsedLocal.warnings;
  const isInitialLoading = (searchQuery.isPending && !data) || isOutOfRangePage;

  const viewCountFor = (id: "needs_you" | "updates") => {
    if (state.scope === id && !state.q.trim() && data) return data.total;
    if (id === "needs_you" && me?.inbox) return me.inbox.needsYou;
    if (id === "updates" && me?.inbox && me.inbox.unreadUpdates > 0) {
      return me.inbox.unreadUpdates;
    }
    return undefined;
  };

  const allPillCount =
    state.scope === "updates"
      ? viewCountFor("updates")
      : viewCountFor("needs_you");

  const presetCountFor = (presetId: string): number | undefined => {
    if (
      currentPresetId === presetId &&
      data &&
      !searchQuery.isPlaceholderData
    ) {
      return data.total;
    }
    return presetCounts[presetId];
  };

  const renderAcOption = (opt: AutocompleteOption) => {
    const flatIndex = allOptions.findIndex((o) => o.id === opt.id);
    const active = flatIndex === acActiveIdx;
    return (
      <button
        key={opt.id}
        id={`${listboxId}-opt-${flatIndex}`}
        type="button"
        role="option"
        aria-selected={active}
        data-ac-option={opt.code}
        className={`oa-ib-ac-item${opt.negated ? " neg" : ""}${active ? " active" : ""}`}
        onMouseEnter={() => setAcActiveIdx(flatIndex)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => applyOption(opt)}
      >
        <span className="oa-ib-ac-code-wrap">
          {opt.actorKind === "agent" ? (
            <Bot
              size={13}
              aria-hidden="true"
              className="flex-none opacity-75"
            />
          ) : opt.actorKind === "user" || opt.actorKind === "guest" ? (
            <User
              size={13}
              aria-hidden="true"
              className="flex-none opacity-75"
            />
          ) : opt.code.startsWith("page:") || opt.code.startsWith("-page:") ? (
            <FileText
              size={13}
              aria-hidden="true"
              className="flex-none opacity-75"
            />
          ) : opt.code.startsWith("folder:") ||
            opt.code.startsWith("-folder:") ? (
            <Folder
              size={13}
              aria-hidden="true"
              className="flex-none opacity-75"
            />
          ) : null}
          <code>{opt.code}</code>
        </span>
        <span className="oa-ib-ac-desc">{opt.description}</span>
      </button>
    );
  };

  const singleColAc = rightOptions.length === 0 && !facetsLoading;
  const hasSelection = selectedIds.size > 0;
  const hasActiveQuery = draftQ.trim().length > 0;
  const isFilterSaving = createFilter.isPending || updateFilter.isPending;
  const allPresetActive =
    currentPresetId === null &&
    activeSavedFilter === null &&
    state.q.trim().length === 0;

  return (
    <div
      className={`oa-ib-wrap${hasSelection ? " has-selection" : ""}`}
      data-inbox-page=""
      data-inbox-search-v2=""
    >
      {/* Row 1: Title + Group Toggle + Quiet ? Shortcuts Popover */}
      <div className="oa-ib-head">
        <h1 className="oa-ib-title">Inbox</h1>
        <div className="oa-ib-head-actions">
          {/* biome-ignore lint/a11y/useSemanticElements: segmented toggle button group */}
          <div
            className="oa-ib-seg"
            role="group"
            aria-label="Group inbox items"
          >
            <button
              type="button"
              data-inbox-group="date"
              aria-pressed={state.group === "date"}
              className={state.group === "date" ? "active" : undefined}
              onClick={() => handleGroupChange("date")}
            >
              Group: Date
            </button>
            <button
              type="button"
              data-inbox-group="page"
              aria-pressed={state.group === "page"}
              className={state.group === "page" ? "active" : undefined}
              onClick={() => handleGroupChange("page")}
            >
              Group: Page
            </button>
          </div>

          <div className="oa-ib-help-wrap" ref={shortcutsWrapRef}>
            <button
              type="button"
              className="oa-ib-help-btn"
              data-inbox-shortcuts-trigger=""
              aria-expanded={shortcutsOpen}
              aria-controls={shortcutsOpen ? shortcutsPopoverId : undefined}
              aria-label="Keyboard shortcuts"
              title="Keyboard shortcuts (?)"
              onClick={() => {
                setAcOpen(false);
                setSavedOpen(false);
                setSnoozeOpen(false);
                setShortcutsOpen((o) => !o);
              }}
            >
              ?
            </button>
            {shortcutsOpen && (
              <div
                id={shortcutsPopoverId}
                role="dialog"
                aria-label="Keyboard shortcuts"
                data-inbox-shortcuts-popover=""
                className="oa-ib-popover oa-ib-help-popover"
              >
                <div className="oa-ib-pop-title">Inbox Shortcuts</div>
                <div className="oa-ib-help-row">
                  <span>Focus filter</span>
                  <span className="oa-ib-kbd">/</span>
                </div>
                <div className="oa-ib-help-row">
                  <span>Move focus</span>
                  <span className="oa-ib-help-keys">
                    <span className="oa-ib-kbd">j</span>
                    <span className="oa-ib-kbd">k</span>
                  </span>
                </div>
                <div className="oa-ib-help-row">
                  <span>Select row</span>
                  <span className="oa-ib-kbd">x</span>
                </div>
                <div className="oa-ib-help-row">
                  <span>Mark Done</span>
                  <span className="oa-ib-kbd">e</span>
                </div>
                <div className="oa-ib-help-row">
                  <span>Snooze</span>
                  <span className="oa-ib-kbd">h</span>
                </div>
                <div className="oa-ib-help-row">
                  <span>Open item</span>
                  <span className="oa-ib-kbd">Enter</span>
                </div>
                <div className="oa-ib-help-row">
                  <span>Close / clear</span>
                  <span className="oa-ib-kbd">Esc</span>
                </div>
                <div className="oa-ib-help-row">
                  <span>Shortcuts</span>
                  <span className="oa-ib-kbd">?</span>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Row 2: Hairline TabStrip (Needs you / Updates) + Saved Filters Popover */}
      <div className="oa-ib-tabbar">
        <TabStrip
          tab={state.scope}
          count={INBOX_VIEWS.length}
          className="oa-ib-tabstrip"
        >
          <div
            role="tablist"
            aria-label="Inbox views"
            className="oa-ib-tablist"
          >
            {INBOX_VIEWS.map((v) => {
              const selected = state.scope === v.id;
              const cnt = viewCountFor(v.id);
              return (
                <button
                  key={v.id}
                  id={`${tabIdPrefix}-trigger-${v.id}`}
                  type="button"
                  role="tab"
                  data-inbox-view={v.id}
                  aria-selected={selected}
                  className="oa-ib-tab-btn"
                  onClick={() => handleSelectView(v.id)}
                >
                  <span>{v.label}</span>
                  {cnt !== undefined && cnt > 0 && (
                    <span className="oa-ib-tab-badge">{cnt}</span>
                  )}
                </button>
              );
            })}
          </div>
        </TabStrip>

        <div className="oa-ib-saved-wrap" ref={savedWrapRef}>
          <button
            type="button"
            className="oa-ib-saved-trigger"
            data-inbox-saved-trigger=""
            aria-expanded={savedOpen}
            aria-controls={savedOpen ? savedPopoverId : undefined}
            onClick={() => {
              setAcOpen(false);
              setShortcutsOpen(false);
              setSnoozeOpen(false);
              setSavedOpen((open) => {
                if (open) {
                  setFilterDialog(null);
                  setFilterError(null);
                  setConfirmDeleteId(null);
                }
                return !open;
              });
            }}
          >
            <Bookmark size={12} aria-hidden="true" />
            <span>Saved filters</span>
            {savedFiltersQuery.data && (
              <span className="oa-ib-tab-badge" data-inbox-saved-count="">
                {savedFilters.length}
              </span>
            )}
            <span aria-hidden="true">▾</span>
          </button>

          {savedOpen && (
            <div
              id={savedPopoverId}
              role="dialog"
              aria-label="Saved filters"
              data-inbox-saved-popover=""
              className="oa-ib-popover oa-ib-saved-popover"
            >
              <div className="oa-ib-pop-title">Saved Filters</div>
              <div className="oa-ib-saved-list" data-inbox-saved-list="">
                {savedFiltersQuery.isPending && !savedFiltersQuery.data ? (
                  <div
                    className="oa-ib-saved-state"
                    data-inbox-saved-loading=""
                    aria-live="polite"
                  >
                    Loading filters…
                  </div>
                ) : savedFiltersQuery.isError ? (
                  <div
                    role="alert"
                    className="oa-ib-saved-state error"
                    data-inbox-saved-error=""
                  >
                    <span>Couldn't load saved filters.</span>
                    <button
                      type="button"
                      className="oa-ib-btn oa-ib-btn-xs"
                      onClick={() => void savedFiltersQuery.refetch()}
                    >
                      Retry
                    </button>
                  </div>
                ) : savedFilters.length === 0 ? (
                  <div className="oa-ib-saved-state" data-inbox-saved-empty="">
                    No saved filters yet.
                  </div>
                ) : (
                  savedFilters.map((f) => {
                    const active = activeSavedFilter?.id === f.id;
                    const pinned = pinnedFilterSet.has(f.id);
                    if (confirmDeleteId === f.id) {
                      return (
                        <div
                          key={f.id}
                          className="oa-ib-saved-confirm"
                          data-inbox-saved-confirm={f.id}
                        >
                          <span>Delete “{f.name}”?</span>
                          <div className="oa-ib-saved-confirm-btns">
                            <button
                              type="button"
                              className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-danger-soft"
                              disabled={deleteFilter.isPending}
                              onClick={() => handleConfirmDeleteFilter(f.id)}
                            >
                              {deleteFilter.isPending ? "Deleting…" : "Delete"}
                            </button>
                            <button
                              type="button"
                              className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost"
                              disabled={deleteFilter.isPending}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      );
                    }
                    return (
                      <div
                        key={f.id}
                        data-inbox-saved-row={f.id}
                        className={`oa-ib-saved-row${active ? " active" : ""}`}
                      >
                        <button
                          type="button"
                          className="oa-ib-saved-row-btn"
                          data-inbox-saved-filter={f.id}
                          aria-label={f.name}
                          aria-pressed={active}
                          title={f.query}
                          onClick={() => handleSelectSavedFilter(f)}
                        >
                          <div className="oa-ib-saved-name">{f.name}</div>
                          <div className="oa-ib-saved-q">{f.query}</div>
                        </button>
                        <div className="oa-ib-saved-row-acts">
                          <button
                            type="button"
                            className={`oa-ib-saved-mini-btn${pinned ? " pinned" : ""}`}
                            data-inbox-saved-pin={f.id}
                            aria-pressed={pinned}
                            aria-label={
                              pinned
                                ? `Unpin ${f.name} from preset bar`
                                : `Pin ${f.name} to preset bar`
                            }
                            title={
                              pinned
                                ? "Unpin from preset bar"
                                : "Pin to preset bar"
                            }
                            onClick={() => togglePinFilter(f.id)}
                          >
                            {pinned ? "★" : "☆"}
                          </button>
                          <button
                            type="button"
                            className="oa-ib-saved-mini-btn"
                            data-inbox-saved-edit={f.id}
                            aria-label={`Rename ${f.name}`}
                            title="Rename or edit filter"
                            onClick={() => openEditFilter(f)}
                          >
                            <Pencil size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="oa-ib-saved-mini-btn danger"
                            data-inbox-saved-delete={f.id}
                            aria-label={`Delete ${f.name}`}
                            title="Delete saved filter"
                            onClick={() => setConfirmDeleteId(f.id)}
                          >
                            ×
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="oa-ib-saved-footer">
                {filterDialog ? (
                  <form
                    className="oa-ib-saved-form"
                    data-inbox-save-popover=""
                    aria-label={
                      filterDialog.mode === "create"
                        ? "Save inbox filter"
                        : "Edit saved inbox filter"
                    }
                    onSubmit={handleSubmitFilter}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        closeFilterDialog();
                      }
                    }}
                  >
                    <input
                      ref={filterNameInputRef}
                      type="text"
                      data-inbox-save-name=""
                      className="oa-ib-saved-field"
                      aria-label="Saved filter name"
                      placeholder="Filter name (e.g. Prod gates)"
                      maxLength={INBOX_SAVED_FILTER_NAME_MAX}
                      value={filterName}
                      onChange={(e) => {
                        setFilterName(e.currentTarget.value);
                        if (filterError) setFilterError(null);
                      }}
                    />
                    <input
                      type="text"
                      data-inbox-save-query-input=""
                      className="oa-ib-saved-field mono"
                      aria-label="Saved filter query"
                      placeholder="Query (e.g. is:approval agent:live)"
                      value={filterQuery}
                      onChange={(e) => {
                        setFilterQuery(e.currentTarget.value);
                        if (filterError) setFilterError(null);
                      }}
                    />
                    <label className="oa-ib-saved-pin-check">
                      <input
                        type="checkbox"
                        data-inbox-save-pin=""
                        checked={filterPin}
                        onChange={(e) => setFilterPin(e.currentTarget.checked)}
                      />
                      <span>Pin to quick presets bar</span>
                    </label>
                    {filterError && (
                      <p
                        role="alert"
                        className="oa-ib-save-err"
                        data-inbox-save-error=""
                      >
                        {filterError}
                      </p>
                    )}
                    <div className="oa-ib-saved-form-actions">
                      <button
                        type="button"
                        data-inbox-save-cancel=""
                        className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost"
                        disabled={isFilterSaving}
                        onClick={closeFilterDialog}
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        data-inbox-save-submit=""
                        className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-primary"
                        disabled={isFilterSaving}
                      >
                        {isFilterSaving
                          ? "Saving…"
                          : filterDialog.mode === "create"
                            ? "Save filter"
                            : "Save changes"}
                      </button>
                    </div>
                  </form>
                ) : (
                  <button
                    type="button"
                    className="oa-ib-saved-new-btn"
                    data-inbox-open-save-form=""
                    onClick={openCreateFilter}
                  >
                    + Save current filter
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Row 3: Distinct Flat Filter Bar with Funnel Icon, Contextual Save & Autocomplete */}
      <div className="oa-ib-filter-zone" ref={searchWrapRef}>
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: clicking bar wrapper focuses the inner combobox input */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: click delegates focus to inner input */}
        <div
          className="oa-ib-filter-bar"
          onClick={() => searchInputRef.current?.focus()}
        >
          <span className="oa-ib-filter-icon" aria-hidden="true">
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M2 3.5h12L9.5 8.8v3.7L6.5 11V8.8L2 3.5Z" />
            </svg>
          </span>
          <input
            ref={searchInputRef}
            type="text"
            role="combobox"
            aria-label="Search inbox query"
            aria-autocomplete="list"
            aria-expanded={acOpen}
            aria-controls={acOpen ? listboxId : undefined}
            aria-activedescendant={
              acOpen && acActiveIdx >= 0 && allOptions[acActiveIdx]
                ? `${listboxId}-opt-${acActiveIdx}`
                : undefined
            }
            data-inbox-search-input=""
            className="oa-ib-search-input"
            value={draftQ}
            placeholder={
              foldersEnabled
                ? 'Filter inbox: type:ask agent:live folder:"Open Artifacts" -from:"Agent"...'
                : 'Filter inbox: type:ask agent:live -from:"Agent"...'
            }
            onFocus={(e) => {
              setSavedOpen(false);
              setShortcutsOpen(false);
              setCursorPos(e.currentTarget.selectionStart ?? draftQ.length);
              setAcOpen(true);
            }}
            onChange={(e) => {
              const val = e.currentTarget.value;
              setActiveFilterId(null);
              setDraftQ(val);
              setCursorPos(e.currentTarget.selectionStart ?? val.length);
              setAcOpen(true);
            }}
            onClick={(e) => {
              e.stopPropagation();
              setCursorPos(e.currentTarget.selectionStart ?? draftQ.length);
            }}
            onKeyUp={(e) => {
              if (
                e.key === "ArrowLeft" ||
                e.key === "ArrowRight" ||
                e.key === "Home" ||
                e.key === "End"
              ) {
                setCursorPos(e.currentTarget.selectionStart ?? draftQ.length);
              }
            }}
            onKeyDown={handleInputKeyDown}
          />
          <div className="oa-ib-filter-actions">
            {!hasActiveQuery ? (
              <span className="oa-ib-kbd oa-ib-mob-hide" aria-hidden="true">
                /
              </span>
            ) : (
              <>
                <button
                  type="button"
                  data-inbox-search-clear=""
                  className="oa-ib-btn oa-ib-btn-ghost oa-ib-btn-xs"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleClearQuery();
                  }}
                >
                  Clear
                </button>
                <button
                  type="button"
                  data-inbox-save-query=""
                  className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-primary"
                  title="Save current filter"
                  onClick={(e) => {
                    e.stopPropagation();
                    openCreateFilter();
                  }}
                >
                  Save filter
                </button>
              </>
            )}
          </div>
        </div>

        {/* Active Query Token Chips */}
        {parsedLocal.tokens.length > 0 && (
          <ul
            className="oa-ib-tok-strip"
            data-inbox-token-strip=""
            aria-label="Active query tokens"
          >
            {(() => {
              const seen = new Map<string, number>();
              return parsedLocal.tokens.map((tok, i) => {
                const label =
                  tok.kind === "qualifier"
                    ? formatQualifierToken(
                        tok.qualifier,
                        tok.value,
                        tok.negated,
                      )
                    : tok.raw;
                const count = (seen.get(label) ?? 0) + 1;
                seen.set(label, count);
                return (
                  <li
                    key={`${label}#${count}`}
                    data-inbox-token={label}
                    className={`oa-ib-tok${tok.negated ? " neg" : ""}`}
                  >
                    <span className="oa-ib-tok-text">{label}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${label}`}
                      onClick={() => handleRemoveToken(i)}
                    >
                      ×
                    </button>
                  </li>
                );
              });
            })()}
          </ul>
        )}

        {/* Parser Warnings */}
        {warnings.length > 0 && (
          <div role="status" data-inbox-warnings="" className="oa-ib-warnings">
            {warnings.map((w) => (
              <span key={`${w.code}:${w.token ?? w.message}`}>{w.message}</span>
            ))}
          </div>
        )}

        {/* Interactive Autocomplete Popover */}
        {acOpen && (
          <div
            id={listboxId}
            role="listbox"
            aria-label="Search qualifier suggestions"
            data-inbox-autocomplete=""
            className={`oa-ib-ac-pop${singleColAc ? " single-col" : ""}`}
          >
            <div className="oa-ib-ac-col">
              <div className="oa-ib-ac-hd">
                {acCtx.mode === "value"
                  ? `${acCtx.qualifier}: suggestions`
                  : "Qualifiers & Negation"}
              </div>
              {leftOptions.length > 0 ? (
                leftOptions.map(renderAcOption)
              ) : facetsLoading && activeFacetKind === "page" ? (
                <div className="oa-ib-ac-empty">Loading pages…</div>
              ) : (
                <div className="oa-ib-ac-empty">No matching qualifiers</div>
              )}
            </div>

            {!singleColAc && (
              <div className="oa-ib-ac-col">
                <div className="oa-ib-ac-hd">
                  {activeFacetKind === "from"
                    ? "Live People & Agents"
                    : activeFacetKind === "folder"
                      ? "Live Folders"
                      : foldersEnabled
                        ? "Live Facets (Agents · Pages · Folders)"
                        : "Live Facets (Agents · Pages)"}
                </div>
                {facetsLoading && rightOptions.length === 0 ? (
                  <div className="oa-ib-ac-empty">Loading facets…</div>
                ) : rightOptions.length > 0 ? (
                  rightOptions.map(renderAcOption)
                ) : (
                  <div className="oa-ib-ac-empty">No matching facets</div>
                )}
              </div>
            )}

            <div className="oa-ib-ac-foot">
              <span>↑↓ navigate · Tab/Enter select · Esc close</span>
              <button
                type="button"
                className="oa-ib-btn oa-ib-btn-ghost oa-ib-btn-xs"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setAcOpen(false)}
              >
                Close
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Row 4: Compact Horizontal Quick Presets Strip + Pinned Saved Filter Chips */}
      {/* biome-ignore lint/a11y/useSemanticElements: compact horizontal preset pill group */}
      <div
        className="oa-ib-preset-strip"
        role="group"
        aria-label="Quick presets"
        data-inbox-preset-strip=""
      >
        <button
          type="button"
          className="oa-ib-preset-pill"
          data-inbox-preset="all"
          aria-pressed={allPresetActive}
          onClick={handleClearQuery}
        >
          <span>All</span>
          {allPillCount !== undefined && (
            <span className="oa-ib-preset-count">{allPillCount}</span>
          )}
        </button>

        {INBOX_PRESETS.map((preset) => {
          const active = currentPresetId === preset.id;
          const cnt = presetCountFor(preset.id);
          const muted = !active && cnt === 0;
          return (
            <button
              key={preset.id}
              type="button"
              data-inbox-preset={preset.id}
              aria-pressed={active}
              className={`oa-ib-preset-pill${muted ? " muted" : ""}`}
              onClick={() => handleSelectPreset(preset.id)}
            >
              {preset.liveDot && (
                <span className="oa-ib-live-dot" aria-hidden="true" />
              )}
              <span>{preset.label}</span>
              {cnt !== undefined && (
                <span
                  className="oa-ib-preset-count"
                  data-inbox-preset-count={preset.id}
                >
                  {cnt}
                </span>
              )}
            </button>
          );
        })}

        {pinnedSavedFilters.length > 0 && (
          <>
            <span className="oa-ib-strip-sep" aria-hidden="true" />
            {pinnedSavedFilters.map((f) => {
              const active = activeSavedFilter?.id === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  data-inbox-pinned-saved={f.id}
                  aria-pressed={active}
                  title={f.query}
                  className="oa-ib-preset-pill saved-chip"
                  onClick={() => handleSelectSavedFilter(f)}
                >
                  {f.name}
                </button>
              );
            })}
          </>
        )}
      </div>

      {bulkNotice && (
        <div
          role={bulkNotice.kind === "error" ? "alert" : "status"}
          data-inbox-bulk-error={bulkNotice.kind === "error" ? "" : undefined}
          data-inbox-bulk-notice={bulkNotice.kind}
          className={`oa-ib-bulk-banner ${bulkNotice.kind}`}
        >
          <span>{bulkNotice.message}</span>
          <button
            type="button"
            className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost"
            onClick={() => setBulkNotice(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Row 5: Single Clean List Container */}
      <div className="oa-ib-list-box">
        {/* Integrated List Toolbar (swaps in-place for bulk triage) */}
        <div
          className={`oa-ib-list-toolbar${hasSelection ? " bulk-active" : ""}`}
          data-inbox-triage-bar=""
        >
          <div className="oa-ib-toolbar-left" data-inbox-summary="">
            <div className="oa-ib-select-all">
              <TriCheckbox
                checked={allVisibleSelected}
                indeterminate={someVisibleSelected}
                disabled={visibleRowIds.length === 0 || triageDisabled}
                ariaLabel="Select all visible items"
                dataAttr={{ "data-inbox-select-all": "" }}
                onChange={toggleSelectAll}
              />
              {hasSelection ? (
                <span className="oa-ib-mob-select-lbl">
                  {allVisibleSelected ? "All visible selected" : "Select all"}
                </span>
              ) : isInitialLoading ? (
                <span>Loading…</span>
              ) : total === 0 ? (
                <span>0 items</span>
              ) : (
                <span>
                  Showing {startIdx}-{endIdx} of {total}
                  {splitMeta?.enabled
                    ? ` · ${splitMeta.liveCount} live, ${splitMeta.awayCount} away`
                    : ""}
                </span>
              )}
            </div>

            {hasSelection && (
              <div
                className="oa-ib-bulk-bar"
                role="toolbar"
                aria-label="Bulk triage actions"
                data-inbox-bulk-bar=""
              >
                <strong className="oa-ib-bulk-cnt" data-inbox-bulk-count="">
                  {selectedIds.size} selected
                </strong>
                <button
                  type="button"
                  data-inbox-bulk-done=""
                  className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-primary"
                  disabled={triageDisabled}
                  onClick={() => runBulkAction("done")}
                >
                  <Check size={12} aria-hidden="true" />
                  <span>Done</span>
                </button>
                <button
                  type="button"
                  data-inbox-bulk-read=""
                  className="oa-ib-btn oa-ib-btn-xs"
                  disabled={triageDisabled}
                  onClick={() => runBulkAction("read")}
                >
                  Mark read
                </button>
                <div className="oa-ib-snooze-wrap" ref={snoozeWrapRef}>
                  <button
                    type="button"
                    data-inbox-bulk-snooze=""
                    className="oa-ib-btn oa-ib-btn-xs"
                    aria-haspopup="menu"
                    aria-expanded={snoozeOpen}
                    aria-controls={snoozeOpen ? snoozeMenuId : undefined}
                    disabled={triageDisabled}
                    onClick={() => {
                      if (triageDisabled) return;
                      setSnoozeOpen((o) => !o);
                    }}
                  >
                    <Clock size={12} aria-hidden="true" />
                    <span>Snooze</span>
                    <ChevronDown size={12} aria-hidden="true" />
                  </button>
                  {snoozeOpen && (
                    <div
                      id={snoozeMenuId}
                      role="menu"
                      aria-label="Snooze duration"
                      data-inbox-snooze-menu=""
                      className="oa-ib-snooze-menu"
                    >
                      {SNOOZE_PRESET_OPTIONS.map((opt, idx) => (
                        <button
                          key={opt.value}
                          ref={idx === 0 ? snoozeFirstItemRef : undefined}
                          type="button"
                          role="menuitem"
                          data-inbox-snooze-option={opt.value}
                          className="oa-ib-snooze-item"
                          disabled={triageDisabled}
                          onClick={() => runBulkAction("snooze", opt.value)}
                        >
                          <span>{opt.label}</span>
                          <span className="oa-ib-snooze-sub">{opt.detail}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  data-inbox-bulk-mute=""
                  className="oa-ib-btn oa-ib-btn-xs"
                  disabled={triageDisabled}
                  onClick={() => runBulkAction("mute_source")}
                >
                  <BellOff size={12} aria-hidden="true" />
                  <span>Mute source</span>
                </button>
                <button
                  type="button"
                  data-inbox-bulk-clear=""
                  aria-label="Clear selection"
                  className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost"
                  disabled={triageDisabled}
                  onClick={() => {
                    setSelectedIds(new Set());
                    setSnoozeOpen(false);
                    setBulkNotice(null);
                  }}
                >
                  Clear
                </button>
              </div>
            )}
          </div>

          <div className="oa-ib-toolbar-right">
            <nav className="oa-ib-pager" aria-label="Pagination controls">
              <span className="oa-ib-mono" data-inbox-page-label="">
                {isInitialLoading
                  ? "…"
                  : total === 0 || startIdx === 0
                    ? `0 of ${total}`
                    : `${startIdx}-${endIdx} of ${total}`}
              </span>
              <button
                type="button"
                aria-label="Previous page"
                data-inbox-prev=""
                className="oa-ib-pager-btn"
                disabled={!canPrev}
                onClick={() =>
                  commitState({ page: Math.max(1, state.page - 1) })
                }
              >
                ‹
              </button>
              <button
                type="button"
                aria-label="Next page"
                data-inbox-next=""
                className="oa-ib-pager-btn"
                disabled={!canNext}
                onClick={() => commitState({ page: state.page + 1 })}
              >
                ›
              </button>
            </nav>
          </div>
        </div>

        {/* Results Stream inside Single Flat Box */}
        <div className="oa-ib-stream-host" data-inbox-stream="">
          {searchQuery.isError ? (
            <div role="alert" data-inbox-error="" className="oa-ib-state-body">
              <p>Couldn't load Inbox.</p>
              <button
                type="button"
                className="oa-ib-btn oa-ib-btn-xs"
                onClick={() => void searchQuery.refetch()}
              >
                Try again
              </button>
            </div>
          ) : isInitialLoading ? (
            <div className="oa-ib-loading-pad" aria-busy="true">
              <span className="oa-sr">Loading…</span>
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-[60px] rounded-md" />
              ))}
            </div>
          ) : items.length === 0 ? (
            <div data-inbox-empty="" className="oa-ib-state-body">
              {state.q.trim() ? (
                <>
                  <p>
                    No inbox items match{" "}
                    <code className="oa-ib-state-code">{state.q.trim()}</code>.
                  </p>
                  <button
                    type="button"
                    data-inbox-clear-filters=""
                    className="oa-ib-btn oa-ib-btn-accent-soft oa-ib-btn-xs"
                    onClick={handleClearQuery}
                  >
                    Clear filters
                  </button>
                </>
              ) : (
                <p>
                  {state.scope === "updates"
                    ? "No updates yet."
                    : state.scope === "decisions"
                      ? "No decisions yet."
                      : "Nothing is waiting on you."}
                </p>
              )}
            </div>
          ) : state.group === "page" ? (
            pageGroups.map((grp) => {
              const collapsed = collapsedGroups.has(grp.key);
              const pageTitle = grp.artifact?.title ?? "General";
              const allAway = grp.items.every((it) => it.liveBucket === "away");
              const hasAsks = grp.items.some((it) => it.kind === "ask");
              const grpSelectedCount = grp.items.filter((it) =>
                selectedIds.has(it.id),
              ).length;
              const grpAllSelected =
                grp.items.length > 0 && grpSelectedCount === grp.items.length;
              const grpSomeSelected =
                grpSelectedCount > 0 && grpSelectedCount < grp.items.length;
              return (
                <section
                  key={grp.key}
                  data-inbox-page-group={grp.key}
                  data-collapsed={collapsed ? "true" : undefined}
                  className="oa-ib-grp"
                  aria-label={pageTitle}
                >
                  <div className="oa-ib-grp-head">
                    <TriCheckbox
                      checked={grpAllSelected}
                      indeterminate={grpSomeSelected}
                      disabled={triageDisabled}
                      ariaLabel={`Select all items in ${pageTitle}`}
                      dataAttr={{ "data-inbox-group-checkbox": grp.key }}
                      onChange={() => togglePageGroupSelect(grp.items)}
                    />
                    <button
                      type="button"
                      aria-expanded={!collapsed}
                      className="oa-ib-grp-toggle"
                      onClick={() => toggleGroupCollapse(grp.key)}
                    >
                      <span aria-hidden="true">{collapsed ? "▸" : "▾"}</span>
                      <FileText
                        size={14}
                        aria-hidden="true"
                        className="flex-none text-[var(--oa-accent-fg)]"
                      />
                      <span className="oa-ib-grp-title">{pageTitle}</span>
                    </button>
                    {foldersEnabled && grp.folder && (
                      <span className="oa-ib-pill oa-ib-pill-muted">
                        {grp.folder.name}
                      </span>
                    )}
                    {allAway && splitMeta?.enabled && (
                      <span className="oa-ib-pill oa-ib-pill-muted">
                        Away (&gt;{splitMeta.staleDays}d)
                      </span>
                    )}
                    <span
                      className={`oa-ib-pill ${hasAsks ? "oa-ib-pill-acc" : "oa-ib-pill-muted"}`}
                    >
                      {grp.totalInGroup}{" "}
                      {grp.totalInGroup === 1 ? "item" : "items"}
                    </span>
                    {grp.artifact &&
                      (() => {
                        const pageHref = `/a/${encodeURIComponent(grp.artifact.id)}`;
                        return (
                          <a
                            href={pageHref}
                            className="oa-ib-grp-open"
                            onClick={(e) => openHref(e, pageHref)}
                          >
                            Open page
                          </a>
                        );
                      })()}
                  </div>
                  {!collapsed && (
                    <ul className="oa-ib-list">
                      {grp.items.map((item) => (
                        <InboxRow
                          key={item.id}
                          item={item}
                          groupedChild
                          focused={item.id === focusedRowId}
                          selected={selectedIds.has(item.id)}
                          selectDisabled={triageDisabled}
                          foldersEnabled={foldersEnabled}
                          onToggleSelect={toggleRowSelect}
                          onOpenHref={openHref}
                          onMarkRead={(id) => markRead.mutate([id])}
                          rowRef={(el) => {
                            if (el) rowRefs.current.set(item.id, el);
                            else rowRefs.current.delete(item.id);
                          }}
                        />
                      ))}
                    </ul>
                  )}
                </section>
              );
            })
          ) : (
            <>
              {liveItems.length > 0 && (
                <ul
                  className="oa-ib-list"
                  aria-label="Inbox items"
                  data-inbox-live-list=""
                >
                  {liveItems.map((item) => (
                    <InboxRow
                      key={item.id}
                      item={item}
                      focused={item.id === focusedRowId}
                      selected={selectedIds.has(item.id)}
                      selectDisabled={triageDisabled}
                      foldersEnabled={foldersEnabled}
                      onToggleSelect={toggleRowSelect}
                      onOpenHref={openHref}
                      onMarkRead={(id) => markRead.mutate([id])}
                      rowRef={(el) => {
                        if (el) rowRefs.current.set(item.id, el);
                        else rowRefs.current.delete(item.id);
                      }}
                    />
                  ))}
                </ul>
              )}

              {splitEnabled && awayItems.length > 0 && (
                <section
                  className="oa-ib-away-drawer"
                  data-inbox-away-drawer=""
                  data-expanded={effectiveAwayOpen ? "true" : undefined}
                  aria-label="Away or stale agents"
                >
                  <div className="oa-ib-away-bar">
                    <button
                      type="button"
                      data-inbox-away-toggle=""
                      aria-expanded={effectiveAwayOpen}
                      className="oa-ib-away-toggle"
                      onClick={() => setAwayOpen((o) => !o)}
                    >
                      <span aria-hidden="true">
                        {effectiveAwayOpen ? "▾" : "▸"}
                      </span>
                      <span>
                        Away or stale agents (&gt;
                        {splitMeta?.staleDays ?? 7}d) · {awayItems.length}{" "}
                        {awayItems.length === 1 ? "item" : "items"}
                        {splitMeta && splitMeta.awayCount > awayItems.length
                          ? ` (${splitMeta.awayCount} total)`
                          : ""}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-inbox-only-live=""
                      className="oa-ib-btn oa-ib-btn-xs"
                      onClick={handleOnlyLive}
                    >
                      Only live (agent:live)
                    </button>
                  </div>
                  {effectiveAwayOpen && (
                    <div className="oa-ib-away-body" data-inbox-away-body="">
                      <ul
                        className="oa-ib-list"
                        aria-label="Away or stale agent items"
                      >
                        {awayItems.map((item) => (
                          <InboxRow
                            key={item.id}
                            item={item}
                            focused={item.id === focusedRowId}
                            selected={selectedIds.has(item.id)}
                            selectDisabled={triageDisabled}
                            foldersEnabled={foldersEnabled}
                            onToggleSelect={toggleRowSelect}
                            onOpenHref={openHref}
                            onMarkRead={(id) => markRead.mutate([id])}
                            rowRef={(el) => {
                              if (el) rowRefs.current.set(item.id, el);
                              else rowRefs.current.delete(item.id);
                            }}
                          />
                        ))}
                      </ul>
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </div>
      </div>

      {/* Bottom Pagination Bar when multiple pages exist */}
      {!searchQuery.isError &&
        !isInitialLoading &&
        total > 0 &&
        (canPrev || canNext) && (
          <nav
            className="oa-ib-footer-pager"
            aria-label="Inbox pagination"
            data-inbox-footer-pager=""
          >
            <span className="oa-ib-mono">
              Showing {startIdx}-{endIdx} of {total}
            </span>
            <div className="oa-ib-footer-pager-btns">
              <button
                type="button"
                className="oa-ib-btn oa-ib-btn-xs"
                disabled={!canPrev}
                onClick={() =>
                  commitState({ page: Math.max(1, state.page - 1) })
                }
              >
                Previous
              </button>
              <button
                type="button"
                className="oa-ib-btn oa-ib-btn-xs"
                disabled={!canNext}
                onClick={() => commitState({ page: state.page + 1 })}
              >
                Next
              </button>
            </div>
          </nav>
        )}
    </div>
  );
}
