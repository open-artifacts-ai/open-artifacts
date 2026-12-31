import {
  formatSmartChipDate,
  isAllowedIsoDate,
  type SmartChipAttrs,
} from "@oa/doc-schema";
import {
  type ArtifactAgent,
  type ArtifactSummary,
  ArtifactSummarySchema,
  DOCS_UNIFY_MARKDOWN_FLAG,
  type MentionCandidate,
  PageSchema,
  R,
  suggestedHandle,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { type Editor, Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Calendar, Code2, File, FileText, Search } from "lucide-react";
import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { HostedAiMark } from "../../ai/HostedAiBits";
import { isHostedAiAgent } from "../../api/ai";
import { api } from "../../api/client";
import { useOptionalFlag } from "../../api/useFlag";
import { AppMark } from "../../bus/AgentApp";
import {
  isRoleKey,
  useDebounced,
  useMentionCandidates,
} from "../comments/people";
import { trackViewportVar } from "../comments/viewport";
import {
  findDocMentionTrigger,
  initialsOf,
  insertSmartChip,
  localIsoDate,
  type MentionTriggerMatch,
} from "./smartChips";
import type { SuggestingRuntimeState } from "./suggestions";

const mentionKeyPluginKey = new PluginKey("oaDocMentionKeys");
const ArtifactPageSchema = PageSchema(ArtifactSummarySchema);

/**
 * High-priority ProseMirror keydown extension installed BEFORE
 * `createSuggestingExtension` so ArrowUp/ArrowDown/Enter/Tab/Escape drive the
 * grouped `@`-mention popover in both Editing and Suggesting modes.
 */
export function createDocMentionKeyExtension(
  handlerRef: MutableRefObject<((event: KeyboardEvent) => boolean) | null>,
) {
  return Extension.create({
    name: "docMentionKeys",
    priority: 1000,
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: mentionKeyPluginKey,
          props: {
            handleKeyDown(_view, event) {
              return handlerRef.current?.(event) ?? false;
            },
          },
        }),
      ];
    },
  });
}

function formatShortLabel(format: string, unifyMarkdown = false): string {
  switch (format) {
    case "doc":
      return "Doc";
    case "html":
      return "HTML";
    case "markdown":
      return unifyMarkdown ? "Doc" : "Markdown";
    case "code":
      return "Code";
    case "json":
      return "JSON";
    case "pdf":
      return "PDF";
    case "image":
      return "Image";
    case "slides":
      return "Slides";
    default:
      return format.toUpperCase();
  }
}

function relativeTimeShort(iso: string | undefined): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

function artifactIcon(format: string) {
  if (format === "html" || format === "code" || format === "json") {
    return (
      <Code2
        className="size-3.5 shrink-0 text-[var(--oa-text-muted)]"
        aria-hidden="true"
      />
    );
  }
  if (format === "doc" || format === "markdown") {
    return (
      <FileText
        className="size-3.5 shrink-0 text-[var(--oa-text-muted)]"
        aria-hidden="true"
      />
    );
  }
  return (
    <File
      className="size-3.5 shrink-0 text-[var(--oa-text-muted)]"
      aria-hidden="true"
    />
  );
}

/**
 * Debounced, ACL-filtered artifact search against `GET /api/v1/artifacts`.
 * Rejects stale items whenever `typed !== settled` or while fetching a new
 * query so rapid typing + Enter can never insert a stale artifact.
 */
export function useArtifactMentionSearch(
  open: boolean,
  query: string | null,
  currentArtifactId: string,
): {
  items: ArtifactSummary[];
  loading: boolean;
  settled: boolean;
  error: boolean;
} {
  const active = open && query !== null;
  const typed = query?.trim() ?? "";
  const debounced = useDebounced(typed, 150);
  const isBare = active && typed === "";
  const settledQuery = isBare ? "" : debounced;
  const readyToFetch = active && (isBare || settledQuery === typed);

  const res = useQuery({
    enabled: readyToFetch,
    queryKey: ["doc-mention-artifacts", settledQuery],
    retry: false,
    staleTime: isBare ? 30_000 : 15_000,
    queryFn: ({ signal }) => {
      const p = new URLSearchParams({ scope: "all", limit: "6" });
      if (settledQuery) p.set("q", settledQuery);
      return api.get(
        `${R.artifacts}?${p.toString()}`,
        ArtifactPageSchema,
        signal,
      );
    },
  });

  // Never leak items from an older query while the new query is debouncing or fetching.
  const freshData =
    readyToFetch && !res.isFetching && res.isSuccess ? res.data : undefined;

  const items = useMemo(() => {
    const raw = freshData?.items ?? [];
    if (raw.length === 0) return [];
    // Keep other artifacts first; exclude current doc if other matches exist.
    const others = raw.filter((a) => a.id !== currentArtifactId);
    return (others.length > 0 ? others : raw).slice(0, 5);
  }, [freshData, currentArtifactId]);

  const settled =
    active && readyToFetch && !res.isFetching && (res.isSuccess || res.isError);
  const loading = active && (!readyToFetch || res.isFetching);
  const error = active && readyToFetch && !res.isFetching && res.isError;

  return { items, loading, settled, error };
}

type MentionOption =
  | { id: string; group: "agents"; agent: ArtifactAgent; isLive: boolean }
  | { id: string; group: "people"; person: MentionCandidate }
  | { id: string; group: "artifacts"; artifact: ArtifactSummary }
  | {
      id: string;
      group: "dates";
      dateKind: "preset" | "picker";
      label: string;
      sub: string;
      iso?: string;
    };

export interface DocMentionMenuProps {
  editor: Editor;
  artifactId: string;
  enabled: boolean;
  canMention: boolean;
  agents: readonly ArtifactAgent[];
  getSuggestingState: () => SuggestingRuntimeState;
  keyHandlerRef: MutableRefObject<((event: KeyboardEvent) => boolean) | null>;
  onOpenChange?: (open: boolean) => void;
}

export function DocMentionMenu({
  editor,
  artifactId,
  enabled,
  canMention,
  agents,
  getSuggestingState,
  keyHandlerRef,
  onOpenChange,
}: DocMentionMenuProps) {
  const [trigger, setTrigger] = useState<MentionTriggerMatch | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [datePickerOpen, setDatePickerOpen] = useState(false);
  const [customDate, setCustomDate] = useState(() => localIsoDate(0));
  const [coords, setCoords] = useState<{
    top: number;
    left: number;
    above: boolean;
  } | null>(null);
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== "undefined" && window.innerWidth <= 600,
  );

  const popRef = useRef<HTMLDivElement>(null);
  const dateInputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<MentionTriggerMatch | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setIsMobile(window.innerWidth <= 600);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const unifyMarkdown = useOptionalFlag(DOCS_UNIFY_MARKDOWN_FLAG);
  // Sync active `@query` trigger from ProseMirror editor state.
  useEffect(() => {
    if (!enabled) {
      setTrigger(null);
      setDismissedAt(null);
      setDatePickerOpen(false);
      return;
    }
    const sync = () => {
      if (editor.isDestroyed) return;
      const next = findDocMentionTrigger(editor.state);
      setTrigger((prev) => {
        if (
          prev?.from === next?.from &&
          prev?.to === next?.to &&
          prev?.query === next?.query
        ) {
          return prev;
        }
        return next;
      });
      setDismissedAt((cur) => {
        if (cur === null) return null;
        return next && next.from === cur ? cur : null;
      });
    };
    sync();
    editor.on("selectionUpdate", sync);
    editor.on("transaction", sync);
    return () => {
      editor.off("selectionUpdate", sync);
      editor.off("transaction", sync);
    };
  }, [editor, enabled]);

  const open = enabled && trigger !== null && dismissedAt !== trigger.from;
  triggerRef.current = open ? trigger : null;

  const query = open ? trigger.query : null;
  const typed = query?.trim() ?? "";

  useEffect(() => {
    onOpenChange?.(open);
    return () => onOpenChange?.(false);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) {
      setDatePickerOpen(false);
      return;
    }
    return trackViewportVar();
  }, [open]);

  // Data source 1: Agents (synchronous filter over live oa-bus artifact agents + personalized assistant).
  const matchedAgents = useMemo(() => {
    if (!open || !canMention) return [];
    const q = typed.toLowerCase();
    const list = agents
      .filter((a) => a.askState !== "off")
      .filter((a) => {
        if (!q) return true;
        const fallback = a.fallbackHandle?.replace(/^@/, "").toLowerCase();
        return (
          a.name.toLowerCase().includes(q) ||
          (fallback ? fallback.includes(q) : false) ||
          (isHostedAiAgent(a) && "assistant".includes(q)) ||
          (a.product?.toLowerCase().includes(q) ?? false) ||
          (a.appKind?.toLowerCase().includes(q) ?? false) ||
          (a.machine?.toLowerCase().includes(q) ?? false)
        );
      });
    // Built-in assistant first, then roles, then sessions; live before idle/away (#3933, #3984, #6138).
    const score = (a: ArtifactAgent) => {
      if (isHostedAiAgent(a)) return -1;
      const live = a.online && a.state !== "away" && a.vacant !== true ? 0 : 1;
      const role = isRoleKey(a.key) ? 0 : 2;
      return live + role;
    };
    return [...list]
      .sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name))
      .slice(0, typed ? 6 : 3);
  }, [open, canMention, agents, typed]);

  // Data source 2: People (debounced via shared #3984 hook).
  const { items: peopleCandidates, settled: peopleSettled } =
    useMentionCandidates(
      artifactId,
      open && canMention ? query : null,
      open && canMention,
    );

  // Data source 3: Docs & Artifacts (debounced async ACL-filtered search).
  const {
    items: artifactItems,
    loading: artifactsLoading,
    settled: artifactsSettled,
    error: artifactsError,
  } = useArtifactMentionSearch(open, query, artifactId);

  // Data source 4: Dates (Today, Tomorrow, Date... picker).
  const dateOptions = useMemo(() => {
    if (!open) return [];
    const todayIso = localIsoDate(0);
    const tomorrowIso = localIsoDate(1);
    const todayFmt = formatSmartChipDate(todayIso);
    const tomorrowFmt = formatSmartChipDate(tomorrowIso);
    const all: Extract<MentionOption, { group: "dates" }>[] = [
      {
        id: "date:today",
        group: "dates",
        dateKind: "preset",
        label: "Today's date",
        sub: todayFmt,
        iso: todayIso,
      },
      {
        id: "date:tomorrow",
        group: "dates",
        dateKind: "preset",
        label: "Tomorrow's date",
        sub: tomorrowFmt,
        iso: tomorrowIso,
      },
      {
        id: "date:picker",
        group: "dates",
        dateKind: "picker",
        label: "Date…",
        sub: "Pick a date",
      },
    ];
    if (!typed) return all;
    const q = typed.toLowerCase();
    return all.filter(
      (d) =>
        d.label.toLowerCase().includes(q) ||
        d.sub.toLowerCase().includes(q) ||
        (d.iso?.includes(q) ?? false) ||
        "date".includes(q),
    );
  }, [open, typed]);

  const options = useMemo<MentionOption[]>(() => {
    if (!open) return [];
    const out: MentionOption[] = [];
    for (const a of matchedAgents) {
      const isLive = Boolean(
        a.online && a.state !== "away" && a.vacant !== true,
      );
      out.push({ id: `agent:${a.key}`, group: "agents", agent: a, isLive });
    }
    for (const p of peopleCandidates.slice(0, typed ? 5 : 2)) {
      out.push({
        id: `person:${p.id ?? p.name}`,
        group: "people",
        person: p,
      });
    }
    for (const art of artifactItems.slice(0, typed ? 5 : 2)) {
      out.push({ id: `artifact:${art.id}`, group: "artifacts", artifact: art });
    }
    for (const d of dateOptions) {
      out.push(d);
    }
    return out;
  }, [
    open,
    matchedAgents,
    peopleCandidates,
    artifactItems,
    dateOptions,
    typed,
  ]);

  const prevOpenRef = useRef(open);
  const prevTypedRef = useRef(typed);
  // Lock activeKey onto the first visible option as soon as options are ready so
  // async rows arriving above it never hijack Enter before Arrow keys are pressed.
  // Reset only when the popover closes or the user changes the search query.
  useEffect(() => {
    const queryChanged =
      prevOpenRef.current !== open || prevTypedRef.current !== typed;
    prevOpenRef.current = open;
    prevTypedRef.current = typed;

    if (!open) {
      setActiveKey(null);
      return;
    }
    if (queryChanged) {
      setActiveKey(options[0]?.id ?? null);
      return;
    }
    if (options.length === 0) return;
    if (activeKey === null || !options.some((o) => o.id === activeKey)) {
      setActiveKey(options[0].id);
    }
  }, [open, typed, options, activeKey]);

  const activeIdx = useMemo(() => {
    if (options.length === 0) return -1;
    if (activeKey !== null) {
      const idx = options.findIndex((o) => o.id === activeKey);
      if (idx >= 0) return idx;
    }
    return 0;
  }, [options, activeKey]);

  // Guard against debounce races on non-empty queries while async search is pending.
  const asyncPending =
    open &&
    typed.length > 0 &&
    (artifactsLoading || !artifactsSettled || (canMention && !peopleSettled));

  const commitChip = useCallback(
    (attrs: SmartChipAttrs) => {
      const activeTrigger = triggerRef.current;
      if (!activeTrigger || editor.isDestroyed) return;
      insertSmartChip(
        editor,
        { from: activeTrigger.from, to: activeTrigger.to },
        attrs,
        getSuggestingState(),
      );
      setDatePickerOpen(false);
      setTrigger(null);
      setDismissedAt(null);
      editor.commands.focus();
    },
    [editor, getSuggestingState],
  );

  const selectOption = useCallback(
    (opt: MentionOption) => {
      if (opt.group === "agents") {
        commitChip({
          kind: "agent",
          label: opt.agent.name,
          agentKey: opt.agent.key,
          product: opt.agent.product ?? null,
          appKind: opt.agent.appKind ?? null,
        });
        return;
      }
      if (opt.group === "people") {
        commitChip({
          kind: "person",
          label: opt.person.name,
          personId: opt.person.id ?? null,
          handle: opt.person.handle ?? null,
        });
        return;
      }
      if (opt.group === "artifacts") {
        commitChip({
          kind: "artifact",
          label: opt.artifact.title,
          artifactId: opt.artifact.id,
          artifactFormat: opt.artifact.format,
        });
        return;
      }
      if (opt.dateKind === "picker") {
        setCustomDate(localIsoDate(0));
        setDatePickerOpen(true);
        requestAnimationFrame(() => dateInputRef.current?.focus());
        return;
      }
      if (opt.iso) {
        commitChip({
          kind: "date",
          label: formatSmartChipDate(opt.iso),
          date: opt.iso,
        });
      }
    },
    [commitChip],
  );

  // Wire high-priority ProseMirror keydown handler.
  useEffect(() => {
    keyHandlerRef.current = (event: KeyboardEvent) => {
      if (!open || !triggerRef.current) return false;
      if (datePickerOpen) {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setDatePickerOpen(false);
          editor.commands.focus();
          return true;
        }
        return false;
      }
      if (event.key === "ArrowDown") {
        if (options.length === 0) return false;
        event.preventDefault();
        event.stopPropagation();
        setActiveKey((curKey) => {
          const curIdx =
            curKey !== null
              ? Math.max(
                  0,
                  options.findIndex((o) => o.id === curKey),
                )
              : 0;
          return options[(curIdx + 1) % options.length]?.id ?? null;
        });
        return true;
      }
      if (event.key === "ArrowUp") {
        if (options.length === 0) return false;
        event.preventDefault();
        event.stopPropagation();
        setActiveKey((curKey) => {
          const curIdx =
            curKey !== null
              ? Math.max(
                  0,
                  options.findIndex((o) => o.id === curKey),
                )
              : 0;
          return (
            options[(curIdx - 1 + options.length) % options.length]?.id ?? null
          );
        });
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        // Debounce race guard: never insert a stale or missing item while async search is pending.
        const selectedOpt = activeIdx >= 0 ? options[activeIdx] : undefined;
        if (!selectedOpt) {
          return true;
        }
        if (asyncPending && selectedOpt.group === "artifacts") {
          return true;
        }
        selectOption(selectedOpt);
        return true;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setDismissedAt(triggerRef.current.from);
        setDatePickerOpen(false);
        return true;
      }
      return false;
    };
    return () => {
      keyHandlerRef.current = null;
    };
  }, [
    open,
    datePickerOpen,
    options,
    activeIdx,
    asyncPending,
    selectOption,
    editor,
    keyHandlerRef,
  ]);

  // Position the desktop popover near the `@` caret and clamp inside viewport.
  const updatePosition = useCallback(() => {
    if (!open || !trigger || isMobile || editor.isDestroyed) {
      setCoords(null);
      return;
    }
    try {
      const caret = editor.view.coordsAtPos(trigger.from);
      const popWidth = Math.min(340, window.innerWidth - 16);
      const popMaxHeight = 380;
      const spaceBelow = window.innerHeight - caret.bottom - 12;
      const above = spaceBelow < 220 && caret.top > spaceBelow;
      const left = Math.max(
        8,
        Math.min(caret.left, window.innerWidth - popWidth - 8),
      );
      const top = above
        ? Math.max(8, caret.top - Math.min(popMaxHeight, caret.top - 12))
        : caret.bottom + 6;
      setCoords({ top, left, above });
    } catch {
      setCoords({ top: 80, left: 16, above: false });
    }
  }, [open, trigger, isMobile, editor]);

  useLayoutEffect(() => {
    updatePosition();
  }, [updatePosition]);

  useEffect(() => {
    if (!open || isMobile) return;
    const onMove = () => updatePosition();
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    return () => {
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
    };
  }, [open, isMobile, updatePosition]);

  // Dismiss on outside pointerdown (clicking inside the popover keeps it open).
  useEffect(() => {
    if (!open || !trigger) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popRef.current?.contains(target)) return;
      if (editor.view.dom.contains(target)) return;
      setDismissedAt(trigger.from);
      setDatePickerOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, trigger, editor]);

  // Keep active row scrolled into view during ArrowUp/ArrowDown navigation.
  useEffect(() => {
    if (!open || activeIdx < 0) return;
    const el = popRef.current?.querySelector<HTMLElement>(
      `[data-mention-idx="${activeIdx}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [open, activeIdx]);

  if (!open || typeof document === "undefined") return null;

  const agentOptions = options
    .map((opt, idx) => ({ opt, idx }))
    .filter(
      (
        x,
      ): x is {
        opt: Extract<MentionOption, { group: "agents" }>;
        idx: number;
      } => x.opt.group === "agents",
    );
  const peopleOptions = options
    .map((opt, idx) => ({ opt, idx }))
    .filter(
      (
        x,
      ): x is {
        opt: Extract<MentionOption, { group: "people" }>;
        idx: number;
      } => x.opt.group === "people",
    );
  const artifactOptions = options
    .map((opt, idx) => ({ opt, idx }))
    .filter(
      (
        x,
      ): x is {
        opt: Extract<MentionOption, { group: "artifacts" }>;
        idx: number;
      } => x.opt.group === "artifacts",
    );
  const dateRowOptions = options
    .map((opt, idx) => ({ opt, idx }))
    .filter(
      (
        x,
      ): x is {
        opt: Extract<MentionOption, { group: "dates" }>;
        idx: number;
      } => x.opt.group === "dates",
    );

  const showArtifactsGroup =
    artifactOptions.length > 0 || artifactsLoading || artifactsError;

  const popover = (
    <div
      ref={popRef}
      className={`oa-mention-pop${isMobile ? " oa-mention-sheet" : ""}`}
      role="listbox"
      aria-label="Grouped mention autocomplete"
      data-doc-mention-menu=""
      data-mobile={isMobile ? "" : undefined}
      style={
        isMobile || !coords
          ? undefined
          : {
              position: "fixed",
              top: `${coords.top}px`,
              left: `${coords.left}px`,
            }
      }
      onMouseDown={(e) => {
        // Keep focus inside ProseMirror unless interacting with the date picker input.
        if (
          !(e.target instanceof HTMLInputElement) &&
          !(e.target instanceof HTMLButtonElement && datePickerOpen)
        ) {
          e.preventDefault();
        }
      }}
    >
      {isMobile && <div className="oa-sheet-handle" aria-hidden="true" />}
      <div className="oa-mp-head">
        <Search
          className="size-3.5 shrink-0 text-[var(--oa-text-muted)]"
          aria-hidden="true"
        />
        <span className="oa-mp-query" data-mention-query="">
          {typed ? (
            <>
              <span className="oa-mp-at">@</span>
              {typed}
            </>
          ) : (
            <span className="oa-mp-placeholder">
              Filter agents, people, docs, dates…
            </span>
          )}
        </span>
        <span className="oa-fb-kbd">ESC</span>
      </div>

      {datePickerOpen ? (
        <form
          className="oa-mp-date-form"
          data-mention-date-picker=""
          onSubmit={(e) => {
            e.preventDefault();
            if (isAllowedIsoDate(customDate)) {
              commitChip({
                kind: "date",
                label: formatSmartChipDate(customDate),
                date: customDate,
              });
            }
          }}
        >
          <div className="oa-mp-group">Pick a date</div>
          <div className="oa-mp-date-row">
            <input
              ref={dateInputRef}
              type="date"
              className="oa-chip-date-input"
              aria-label="Pick a date"
              value={customDate}
              onChange={(e) => setCustomDate(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setDatePickerOpen(false);
                  editor.commands.focus();
                }
              }}
            />
            <button
              type="submit"
              className="oa-chip-btn oa-chip-btn-accent"
              disabled={!isAllowedIsoDate(customDate)}
            >
              Insert
            </button>
            <button
              type="button"
              className="oa-chip-btn"
              onClick={() => {
                setDatePickerOpen(false);
                editor.commands.focus();
              }}
            >
              Back
            </button>
          </div>
        </form>
      ) : (
        <div className="oa-mp-list">
          {agentOptions.length > 0 && (
            <div data-mention-group="agents">
              <div className="oa-mp-group">Agents</div>
              {agentOptions.map(({ opt, idx }) => {
                const active = idx === activeIdx;
                const a = opt.agent;
                const isHosted = isHostedAiAgent(a);
                const statusText = opt.isLive
                  ? "Live"
                  : a.vacant
                    ? "Vacant"
                    : "Idle";
                const qLower = typed.toLowerCase();
                const hasCustomHandle =
                  isHosted &&
                  Boolean(a.fallbackHandle) &&
                  a.name.toLowerCase() !== "assistant";
                const matchedFallback =
                  hasCustomHandle &&
                  qLower.length > 0 &&
                  !a.name.toLowerCase().startsWith(qLower) &&
                  "assistant".startsWith(qLower);
                const sub = isHosted
                  ? matchedFallback
                    ? `Matched fallback alias ${a.fallbackHandle}`
                    : hasCustomHandle
                      ? `Your assistant · also ${a.fallbackHandle}`
                      : "Your assistant"
                  : a.product
                    ? `${a.product} · ${statusText}`
                    : statusText;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`oa-mp-item${active ? " active" : ""}`}
                    data-mention-item="agent"
                    data-mention-idx={idx}
                    data-hosted-ai-option={isHosted ? "" : undefined}
                    onMouseEnter={() => setActiveKey(opt.id)}
                    onClick={() => selectOption(opt)}
                  >
                    {isHosted ? (
                      <HostedAiMark size="xs" avatar={a.avatar} />
                    ) : (
                      <AppMark
                        product={a.product}
                        kind={a.appKind}
                        name={a.product ?? a.name}
                        className="size-3.5 shrink-0 align-middle"
                      />
                    )}
                    <span className="oa-mp-item-main">
                      <span className="oa-mp-item-lbl">{a.name}</span>
                      <span
                        className={`oa-chip-dot ${opt.isLive ? "dot-ok" : "dot-muted"}`}
                        aria-hidden="true"
                      />
                    </span>
                    <span className="oa-mp-item-sub">{sub}</span>
                  </button>
                );
              })}
            </div>
          )}

          {peopleOptions.length > 0 && (
            <div data-mention-group="people">
              <div className="oa-mp-group">People</div>
              {peopleOptions.map(({ opt, idx }) => {
                const active = idx === activeIdx;
                const p = opt.person;
                const sub = p.handle
                  ? `@${p.handle}`
                  : p.invited
                    ? "Invited"
                    : `@${suggestedHandle(p.name)}`;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`oa-mp-item${active ? " active" : ""}`}
                    data-mention-item="person"
                    data-mention-idx={idx}
                    onMouseEnter={() => setActiveKey(opt.id)}
                    onClick={() => selectOption(opt)}
                  >
                    <span className="oa-chip-av" aria-hidden="true">
                      {initialsOf(p.name)}
                    </span>
                    <span className="oa-mp-item-main">
                      <span className="oa-mp-item-lbl">{p.name}</span>
                    </span>
                    <span className="oa-mp-item-sub">{sub}</span>
                  </button>
                );
              })}
            </div>
          )}

          {showArtifactsGroup && (
            <div data-mention-group="artifacts">
              <div className="oa-mp-group">Docs &amp; Artifacts</div>
              {artifactsLoading ? (
                <div className="oa-mp-state" data-mention-loading="artifacts">
                  Searching docs &amp; artifacts…
                </div>
              ) : artifactsError ? (
                <div className="oa-mp-state" data-mention-error="artifacts">
                  Couldn&apos;t load docs &amp; artifacts
                </div>
              ) : (
                artifactOptions.map(({ opt, idx }) => {
                  const active = idx === activeIdx;
                  const art = opt.artifact;
                  const age = relativeTimeShort(art.updatedAt);
                  const sub = age
                    ? `${formatShortLabel(art.format, unifyMarkdown)} · ${age}`
                    : formatShortLabel(art.format, unifyMarkdown);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`oa-mp-item${active ? " active" : ""}`}
                      data-mention-item="artifact"
                      data-mention-idx={idx}
                      onMouseEnter={() => setActiveKey(opt.id)}
                      onClick={() => selectOption(opt)}
                    >
                      {artifactIcon(art.format)}
                      <span className="oa-mp-item-main">
                        <span className="oa-mp-item-lbl">{art.title}</span>
                      </span>
                      <span className="oa-mp-item-sub">{sub}</span>
                    </button>
                  );
                })
              )}
            </div>
          )}

          {dateRowOptions.length > 0 && (
            <div data-mention-group="dates">
              <div className="oa-mp-group">Dates</div>
              {dateRowOptions.map(({ opt, idx }) => {
                const active = idx === activeIdx;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`oa-mp-item${active ? " active" : ""}`}
                    data-mention-item={
                      opt.dateKind === "picker" ? "date-picker" : "date"
                    }
                    data-mention-idx={idx}
                    onMouseEnter={() => setActiveKey(opt.id)}
                    onClick={() => selectOption(opt)}
                  >
                    <Calendar
                      className="size-3.5 shrink-0 text-[var(--oa-text-muted)]"
                      aria-hidden="true"
                    />
                    <span className="oa-mp-item-main">
                      <span className="oa-mp-item-lbl">{opt.label}</span>
                    </span>
                    <span className="oa-mp-item-sub">{opt.sub}</span>
                  </button>
                );
              })}
            </div>
          )}

          {options.length === 0 && !artifactsLoading && (
            <div className="oa-mp-state" data-mention-empty="">
              {asyncPending
                ? "Searching…"
                : typed
                  ? `No matches for “${typed}”`
                  : "No items available"}
            </div>
          )}
        </div>
      )}

      <div className="oa-mp-foot">
        <span>↑↓ navigate · ↵ insert</span>
        <span>{asyncPending ? "Searching…" : "ESC dismiss"}</span>
      </div>
    </div>
  );

  return createPortal(popover, document.body);
}
