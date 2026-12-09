import {
  INBOX_SEARCH_DEFAULT_LIMIT,
  type InboxFacetItem,
  type InboxSearchGroup,
  type InboxSearchItem,
  type InboxSearchPageGroup,
  type InboxSearchScope,
  parseInboxQuery,
} from "@oa/shared";
import { Skeleton } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { Bot, FileText, Folder, Search, User } from "lucide-react";
import {
  type MouseEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  useInboxFacets,
  useInboxPresetCounts,
  useInboxSearch,
} from "../api/inbox-search";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { AppMark } from "../bus/AgentApp";
import { RoleCard } from "../bus/RoleCard";
import { useMarkRead } from "../foryou/api";
import {
  agoText,
  askQuestion,
  safePath,
  waitMs,
  waitText,
} from "../foryou/model";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AuthorFace, PresenceDot } from "../viewer/comments/AuthorFace";
import { askerLabel } from "./InboxPage";
import {
  type AutocompleteOption,
  activePresetId,
  applyAutocompleteInsertion,
  applyOnlyLiveQuery,
  formatQualifierToken,
  getAutocompleteContext,
  getStaticSuggestions,
  harnessDisplayName,
  INBOX_PRESETS,
  INBOX_VIEWS,
  type InboxSearchState,
  type InboxUrlSearch,
  isEditableTarget,
  removeQueryToken,
  resolveInboxSearchState,
  toInboxUrlSearch,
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

function InboxRow({
  item,
  focused,
  foldersEnabled,
  onOpenHref,
  onMarkRead,
  rowRef,
}: {
  item: InboxSearchItem;
  focused: boolean;
  foldersEnabled: boolean;
  onOpenHref: (e: MouseEvent, href: string) => void;
  onMarkRead: (id: string) => void;
  rowRef?: (el: HTMLLIElement | null) => void;
}) {
  const href = resolveItemHref(item);
  const isUnread =
    item.scope === "updates" && item.readAt === null && item.kind !== "away";
  const isAway = item.liveBucket === "away";
  const isNeeds = item.scope === "needs_you" && !isAway;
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
      className={rowClass}
    >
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
            {item.artifact && (
              <span className="oa-ib-row-page">{item.artifact.title}</span>
            )}
            {actorName && (
              <>
                {item.artifact && <span aria-hidden="true">·</span>}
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

  const state = useMemo(() => resolveInboxSearchState(urlSearch), [urlSearch]);

  const [draftQ, setDraftQ] = useState(state.q);
  const [cursorPos, setCursorPos] = useState(state.q.length);
  const [acOpen, setAcOpen] = useState(false);
  const [acActiveIdx, setAcActiveIdx] = useState(0);
  const [awayOpen, setAwayOpen] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(
    () => new Set(),
  );
  const [focusedRowIdx, setFocusedRowIdx] = useState(-1);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchWrapRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Map<number, HTMLLIElement>>(new Map());
  const draftQRef = useRef(draftQ);
  draftQRef.current = draftQ;
  const focusedRowIdxRef = useRef(focusedRowIdx);
  focusedRowIdxRef.current = focusedRowIdx;
  const listboxId = useId();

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

  // Reset focused row when query/scope/page/group changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset when inbox search state changes
  useEffect(() => {
    focusedRowIdxRef.current = -1;
    setFocusedRowIdx(-1);
  }, [state.q, state.scope, state.group, state.page]);

  const applyOption = useCallback(
    (opt: AutocompleteOption) => {
      const { nextValue, nextCursor } = applyAutocompleteInsertion(
        draftQ,
        acCtx,
        opt.insertion,
        !opt.keepOpen,
      );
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
      commitState({ q: draftQ, page: 1 });
    }
  };

  // Global keyboard shortcuts: / focuses search, j/k moves row focus, Enter opens, Escape clears.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;

      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
        setAcOpen(true);
        return;
      }

      if (e.key === "Escape") {
        setAcOpen(false);
        focusedRowIdxRef.current = -1;
        setFocusedRowIdx(-1);
        return;
      }

      if (visibleRows.length === 0) return;

      if (e.key === "j") {
        e.preventDefault();
        const next = Math.min(
          focusedRowIdxRef.current + 1,
          visibleRows.length - 1,
        );
        focusedRowIdxRef.current = next;
        setFocusedRowIdx(next);
        const el = rowRefs.current.get(next);
        el?.scrollIntoView({ block: "nearest" });
        el?.focus({ preventScroll: true });
        return;
      }

      if (e.key === "k") {
        e.preventDefault();
        const next =
          focusedRowIdxRef.current <= 0 ? 0 : focusedRowIdxRef.current - 1;
        focusedRowIdxRef.current = next;
        setFocusedRowIdx(next);
        const el = rowRefs.current.get(next);
        el?.scrollIntoView({ block: "nearest" });
        el?.focus({ preventScroll: true });
        return;
      }

      if (e.key === "Enter" && focusedRowIdx >= 0) {
        const target = e.target;
        if (
          target instanceof HTMLElement &&
          target.closest("a, button, summary")
        ) {
          return;
        }
        const row = visibleRows[focusedRowIdx];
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
  }, [visibleRows, focusedRowIdx, markRead, navigate]);

  const handleSelectView = (scope: InboxSearchScope) => {
    setAcOpen(false);
    setDraftQ("");
    commitState({ scope, q: "", page: 1 });
  };

  const handleSelectPreset = (presetId: string) => {
    const preset = INBOX_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setAcOpen(false);
    setDraftQ(preset.query);
    commitState({ scope: preset.scope, q: preset.query, page: 1 });
  };

  const handleGroupChange = (group: InboxSearchGroup) => {
    if (group === state.group) return;
    setCollapsedGroups(new Set());
    commitState({ group, page: 1 });
  };

  const handleClearQuery = () => {
    setDraftQ("");
    setAcOpen(false);
    commitState({ q: "", page: 1 });
  };

  const handleRemoveToken = (idx: number) => {
    const next = removeQueryToken(draftQ, idx);
    setDraftQ(next);
    commitState({ q: next, page: 1 });
  };

  const handleOnlyLive = () => {
    const next = applyOnlyLiveQuery(draftQ);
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
    data !== undefined &&
    data.page === state.page &&
    state.page > 1 &&
    total > 0 &&
    (state.page - 1) * pageSize >= total;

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
  const canPrev = state.page > 1;
  const canNext = data?.hasMore === true;

  const warnings = data?.parsed.warnings ?? parsedLocal.warnings;
  const isInitialLoading = (searchQuery.isPending && !data) || isOutOfRangePage;

  // Build index map for row refs so keyboard focus works across live, away, and grouped views.
  const rowIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    visibleRows.forEach((r, idx) => {
      map.set(r.id, idx);
    });
    return map;
  }, [visibleRows]);

  const viewCountFor = (id: "needs_you" | "updates" | "decisions") => {
    if (state.scope === id && !state.q.trim() && data) return data.total;
    if (id === "needs_you" && me?.inbox) return me.inbox.needsYou;
    if (id === "updates" && me?.inbox && me.inbox.unreadUpdates > 0) {
      return me.inbox.unreadUpdates;
    }
    return undefined;
  };

  const presetCountFor = (presetId: string): number | undefined => {
    if (
      currentPresetId === presetId &&
      data &&
      !searchQuery.isPlaceholderData
    ) {
      return data.total;
    }
    if (
      presetId === "live-agents" &&
      state.scope === "needs_you" &&
      !state.q.trim() &&
      data?.splitLiveAway?.enabled &&
      !searchQuery.isPlaceholderData
    ) {
      return data.splitLiveAway.liveCount;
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

  return (
    <div className="oa-ib-wrap" data-inbox-page="" data-inbox-search-v2="">
      <div className="oa-ib-header">
        <h1>Inbox</h1>
        <div className="oa-ib-shortcuts-hint" aria-hidden="true">
          <span className="hint-pair">
            <span className="oa-ib-kbd">/</span> Search
          </span>
          <span className="hint-pair">
            <span className="oa-ib-kbd">j</span>
            <span className="oa-ib-kbd">k</span> Navigate
          </span>
          <span className="hint-pair">
            <span className="oa-ib-kbd">Enter</span> Open
          </span>
        </div>
      </div>

      <div className="oa-ib-frame">
        {/* Desktop Left Rail: Views & Built-in Presets */}
        <aside className="oa-ib-rail" aria-label="Inbox views and presets">
          <div className="oa-ib-rail-sec">
            <div className="oa-ib-rail-lbl">
              <span>Views</span>
            </div>
            {INBOX_VIEWS.map((v) => {
              const active = state.scope === v.id && currentPresetId === null;
              const cnt = viewCountFor(v.id);
              return (
                <button
                  key={v.id}
                  type="button"
                  data-inbox-view={v.id}
                  aria-current={active ? "page" : undefined}
                  className={`oa-ib-rail-btn${active ? " active" : ""}`}
                  onClick={() => handleSelectView(v.id)}
                >
                  <span className="lbl">{v.label}</span>
                  {cnt !== undefined && cnt > 0 && (
                    <span className="oa-ib-rail-cnt">{cnt}</span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="oa-ib-rail-sec">
            <div className="oa-ib-rail-lbl">
              <span>Presets</span>
            </div>
            {INBOX_PRESETS.map((preset) => {
              const active = currentPresetId === preset.id;
              const cnt = presetCountFor(preset.id);
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-inbox-preset={preset.id}
                  aria-pressed={active}
                  className={`oa-ib-rail-btn${active ? " active" : ""}`}
                  onClick={() => handleSelectPreset(preset.id)}
                >
                  <span className="lbl">{preset.label}</span>
                  {cnt !== undefined && (
                    <span
                      className="oa-ib-rail-cnt"
                      data-inbox-preset-count={preset.id}
                    >
                      {cnt}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </aside>

        {/* Main Right Pane */}
        <div className="oa-ib-main">
          {/* Mobile horizontal Views & Presets strip (<= 900px) */}
          <nav
            className="oa-ib-mob-strip"
            aria-label="Mobile views and presets"
          >
            {INBOX_VIEWS.map((v) => {
              const active = state.scope === v.id && currentPresetId === null;
              const cnt = viewCountFor(v.id);
              return (
                <button
                  key={v.id}
                  type="button"
                  data-inbox-mob-view={v.id}
                  aria-pressed={active}
                  className={`oa-ib-btn oa-ib-btn-xs${active ? " oa-ib-btn-accent-soft" : ""}`}
                  onClick={() => handleSelectView(v.id)}
                >
                  <span>{v.label}</span>
                  {cnt !== undefined && cnt > 0 && (
                    <span className="oa-ib-mono">{cnt}</span>
                  )}
                </button>
              );
            })}
            {INBOX_PRESETS.map((preset) => {
              const active = currentPresetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-inbox-mob-preset={preset.id}
                  aria-pressed={active}
                  className={`oa-ib-btn oa-ib-btn-xs${active ? " oa-ib-btn-accent-soft" : ""}`}
                  onClick={() => handleSelectPreset(preset.id)}
                >
                  {preset.label}
                </button>
              );
            })}
          </nav>

          {/* Q1 Unified GitHub-style Search Bar + Interactive Autocomplete */}
          <div className="oa-ib-search-wrap" ref={searchWrapRef}>
            <div className="oa-ib-search-box">
              <Search
                size={14}
                aria-hidden="true"
                className="flex-none text-[var(--oa-text-muted)]"
              />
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
                placeholder='Filter inbox (try type:ask agent:live -from:"Agent")…'
                onFocus={(e) => {
                  setCursorPos(e.currentTarget.selectionStart ?? draftQ.length);
                  setAcOpen(true);
                }}
                onChange={(e) => {
                  const val = e.currentTarget.value;
                  setDraftQ(val);
                  setCursorPos(e.currentTarget.selectionStart ?? val.length);
                  setAcOpen(true);
                }}
                onClick={(e) => {
                  setCursorPos(e.currentTarget.selectionStart ?? draftQ.length);
                }}
                onKeyUp={(e) => {
                  if (
                    e.key === "ArrowLeft" ||
                    e.key === "ArrowRight" ||
                    e.key === "Home" ||
                    e.key === "End"
                  ) {
                    setCursorPos(
                      e.currentTarget.selectionStart ?? draftQ.length,
                    );
                  }
                }}
                onKeyDown={handleInputKeyDown}
              />
              <span className="oa-ib-kbd oa-ib-mob-hide" aria-hidden="true">
                /
              </span>
              {draftQ.length > 0 && (
                <button
                  type="button"
                  data-inbox-search-clear=""
                  className="oa-ib-btn oa-ib-btn-ghost oa-ib-btn-xs"
                  onClick={handleClearQuery}
                >
                  Clear
                </button>
              )}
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
              <div
                role="status"
                data-inbox-warnings=""
                className="oa-ib-warnings"
              >
                {warnings.map((w) => (
                  <span key={`${w.code}:${w.token ?? w.message}`}>
                    {w.message}
                  </span>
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

          {/* Q2 Toolbar: Summary, Group by Date | Page, and Pagination */}
          <div className="oa-ib-triage-bar">
            <div className="oa-ib-triage-left" data-inbox-summary="">
              {isInitialLoading ? (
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

            <div className="oa-ib-triage-right">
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
                  className="oa-ib-btn oa-ib-btn-xs"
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
                  className="oa-ib-btn oa-ib-btn-xs"
                  disabled={!canNext}
                  onClick={() => commitState({ page: state.page + 1 })}
                >
                  ›
                </button>
              </nav>
            </div>
          </div>

          {/* Results Stream */}
          <div className="oa-ib-stream-host" data-inbox-stream="">
            {searchQuery.isError ? (
              <div
                role="alert"
                data-inbox-error=""
                className="oa-ib-state-card"
              >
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
              <div className="grid gap-2" aria-busy="true">
                <span className="oa-sr">Loading…</span>
                {[0, 1, 2].map((i) => (
                  <Skeleton key={i} className="h-[64px] rounded-lg" />
                ))}
              </div>
            ) : items.length === 0 ? (
              <div data-inbox-empty="" className="oa-ib-state-card">
                {state.q.trim() ? (
                  <>
                    <p>
                      No inbox items match{" "}
                      <code className="oa-ib-state-code">{state.q.trim()}</code>
                      .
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
                const allAway = grp.items.every(
                  (it) => it.liveBucket === "away",
                );
                const hasAsks = grp.items.some((it) => it.kind === "ask");
                return (
                  <section
                    key={grp.key}
                    data-inbox-page-group={grp.key}
                    data-collapsed={collapsed ? "true" : undefined}
                    className="oa-ib-grp-card"
                    aria-label={pageTitle}
                  >
                    <div className="oa-ib-grp-head">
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
                        className={`oa-ib-pill ${hasAsks ? "oa-ib-pill-warn" : "oa-ib-pill-muted"}`}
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
                        {grp.items.map((item) => {
                          const flatIdx = rowIndexMap.get(item.id) ?? -1;
                          return (
                            <InboxRow
                              key={item.id}
                              item={item}
                              focused={
                                flatIdx >= 0 && flatIdx === focusedRowIdx
                              }
                              foldersEnabled={foldersEnabled}
                              onOpenHref={openHref}
                              onMarkRead={(id) => markRead.mutate([id])}
                              rowRef={(el) => {
                                if (flatIdx < 0) return;
                                if (el) rowRefs.current.set(flatIdx, el);
                                else rowRefs.current.delete(flatIdx);
                              }}
                            />
                          );
                        })}
                      </ul>
                    )}
                  </section>
                );
              })
            ) : (
              <>
                {liveItems.length > 0 && (
                  <div className="oa-ib-stream-card" data-inbox-live-list="">
                    <ul className="oa-ib-list" aria-label="Inbox items">
                      {liveItems.map((item) => {
                        const flatIdx = rowIndexMap.get(item.id) ?? -1;
                        return (
                          <InboxRow
                            key={item.id}
                            item={item}
                            focused={flatIdx >= 0 && flatIdx === focusedRowIdx}
                            foldersEnabled={foldersEnabled}
                            onOpenHref={openHref}
                            onMarkRead={(id) => markRead.mutate([id])}
                            rowRef={(el) => {
                              if (flatIdx < 0) return;
                              if (el) rowRefs.current.set(flatIdx, el);
                              else rowRefs.current.delete(flatIdx);
                            }}
                          />
                        );
                      })}
                    </ul>
                  </div>
                )}

                {splitEnabled && awayItems.length > 0 && (
                  <section
                    className="oa-ib-away-drawer"
                    data-inbox-away-drawer=""
                    aria-label="Away or stale agents"
                  >
                    <div className="oa-ib-away-head">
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
                        className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-accent-soft"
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
                          {awayItems.map((item) => {
                            const flatIdx = rowIndexMap.get(item.id) ?? -1;
                            return (
                              <InboxRow
                                key={item.id}
                                item={item}
                                focused={
                                  flatIdx >= 0 && flatIdx === focusedRowIdx
                                }
                                foldersEnabled={foldersEnabled}
                                onOpenHref={openHref}
                                onMarkRead={(id) => markRead.mutate([id])}
                                rowRef={(el) => {
                                  if (flatIdx < 0) return;
                                  if (el) rowRefs.current.set(flatIdx, el);
                                  else rowRefs.current.delete(flatIdx);
                                }}
                              />
                            );
                          })}
                        </ul>
                      </div>
                    )}
                  </section>
                )}
              </>
            )}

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
        </div>
      </div>
    </div>
  );
}
