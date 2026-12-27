import {
  INBOX_BULK_EXCLUDED_MAX_ITEMS,
  INBOX_BULK_MAX_ITEMS,
  INBOX_SAVED_FILTER_NAME_MAX,
  INBOX_SAVED_FILTERS_MAX,
  INBOX_SEARCH_DEFAULT_LIMIT,
  INBOX_SEARCH_SORT_VALUES,
  type InboxBulkBody,
  type InboxFacetItem,
  type InboxSavedFilter,
  InboxSavedFilterCreateBodySchema,
  InboxSavedFilterPatchBodySchema,
  type InboxSearchGroup,
  type InboxSearchItem,
  type InboxSearchPageGroup,
  type InboxSearchScope,
  type InboxSearchSort,
  MCP_INSTANCE_CONFIG_FLAG,
  parseInboxQuery,
} from "@oa/shared";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowDownUp,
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
  X,
} from "lucide-react";
import {
  type FormEvent,
  type MouseEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiClientError } from "../api/client";
import { useWithdrawAsk } from "../api/comments";
import {
  inboxSearchKeys,
  useCreateInboxFilter,
  useDeleteInboxFilter,
  useInboxBulkTriage,
  useInboxFacets,
  useInboxPresetCounts,
  useInboxSavedFilters,
  useInboxSearch,
  useUpdateInboxFilter,
} from "../api/inbox-search";
import { qk } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { AppMark } from "../bus/AgentApp";
import { RoleCard } from "../bus/RoleCard";
import { browserTimeZone, inboxKey, invalidateAllInbox } from "../foryou/api";
import {
  agoText,
  askQuestion,
  safePath,
  serverReview,
  waitMs,
  waitText,
} from "../foryou/model";
import { shortcutsBlocked, useShortcutsEnabled } from "../layout/shortcuts";
import { StickyTopBar } from "../layout/stickyTopBar";
import { toast } from "../layout/toast";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import {
  MemoryProposalInboxCard,
  useMemoryProposalInboxItem,
} from "../memory-import/MemoryProposalBanner";
import { AuthorFace, PresenceDot } from "../viewer/comments/AuthorFace";
import { askerLabel } from "./askerLabel";
import {
  ContinuationNotice,
  useContinuationRecipient,
  visibleResults,
} from "./ContinuationNotice";
import { InboxEmpty, InboxSkeleton } from "./InboxListState";
import { InboxTabBar } from "./InboxTabBar";
import { InboxTray, useInboxTray, useTrayAnswers } from "./InboxTray";
import { InstanceConfigAskCard } from "./InstanceConfigAskCard";
import { useRestoreInboxScroll } from "./inboxHistory";
import { PrivateReview } from "./PrivateReview";
import {
  type AutocompleteOption,
  activePresetId,
  applyAutocompleteInsertion,
  applyOnlyLiveQuery,
  type BulkSnoozePreset,
  composeInboxQuery,
  findActiveSavedFilter,
  formatQualifierToken,
  getAutocompleteContext,
  getStaticSuggestions,
  harnessDisplayName,
  INBOX_PRESETS,
  type InboxQueryChip,
  type InboxSearchState,
  type InboxUrlSearch,
  isDecisionSearch,
  isEditableTarget,
  promoteCompletedQualifiers,
  queryForTab,
  readPinnedSavedFilterIds,
  resolveInboxSearchState,
  SNOOZE_PRESET_OPTIONS,
  scopeForQuery,
  splitInboxQuery,
  toInboxUrlSearch,
  writePinnedSavedFilterIds,
} from "./searchModel";
import {
  inverseAction,
  isRefusal,
  MatchBanner,
  type MatchSelection,
  matchActions,
  matchNoun,
  matchProgress,
  matchResult,
  NoticeSlot,
  recoveryResult,
  refusalMessage,
} from "./selectAllMatching";
import { resolveItemHref } from "./trayNavigation";
import "./searchable-inbox.css";

const SORT_OPTIONS: readonly {
  value: InboxSearchSort;
  label: string;
  sublabel: string;
  isDefault: boolean;
}[] = INBOX_SEARCH_SORT_VALUES.map((v) => ({
  value: v,
  label:
    v === "newest"
      ? "Newest first"
      : v === "oldest"
        ? "Oldest first"
        : v === "priority"
          ? "Priority"
          : "Unread first",
  sublabel:
    v === "newest"
      ? "Most recent items on top"
      : v === "oldest"
        ? "Oldest items on top"
        : v === "priority"
          ? "Urgency then recency"
          : "Unread items on top",
  isDefault: v === "newest",
}));

function sortLabel(sort: InboxSearchSort): string {
  return SORT_OPTIONS.find((o) => o.value === sort)?.label ?? "Newest first";
}

/** #4515: true at the phone breakpoint (max-width 640px), live on resize. */
function usePhoneWidth(): boolean {
  const query = "(max-width: 640px)";
  const [phone, setPhone] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia(query).matches,
  );
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    )
      return;
    const mq = window.matchMedia(query);
    const update = () => setPhone(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return phone;
}

/** #4515: the phone trigger drops " first" ("Newest", "Oldest", "Unread"). */
function sortShortLabel(sort: InboxSearchSort): string {
  return sortLabel(sort).replace(/ first$/, "");
}

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}

function useOpenHref(openTray: (row: InboxSearchItem) => boolean) {
  const navigate = useNavigate();
  return useCallback(
    (e: MouseEvent, href: string, row?: InboxSearchItem) => {
      const to = safePath(href);
      if (!to) {
        e.preventDefault();
        return;
      }
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
        return;
      }
      e.preventDefault();
      if (!row || !openTray(row))
        void navigate(serverReview(to) ?? { href: to });
    },
    [navigate, openTray],
  );
}

// A drawer bucket describes the item. Only a verified session has presence.
function rowPresence(item: InboxSearchItem) {
  return item.actor?.linked === false ? null : item.agentState;
}

function RowAvatar({ item }: { item: InboxSearchItem }) {
  if (item.actor) {
    const presence = rowPresence(item);
    return (
      <span className="oa-ib-avatar-wrap">
        <AuthorFace a={item.actor} />
        {presence !== null && <PresenceDot on={presence === "live"} />}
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
  return "Couldn't apply bulk action. Try again.";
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

function isSingletonPageGroup(grp: InboxSearchPageGroup): boolean {
  return grp.items.length === 1 && grp.totalInGroup <= 1;
}

function buildPageGroups(
  sourceItems: readonly InboxSearchItem[],
  section: "live" | "away" | null,
  serverGroups?: readonly InboxSearchPageGroup[],
): InboxSearchPageGroup[] {
  const serverByKey = new Map<string, InboxSearchPageGroup>();
  if (serverGroups) {
    for (const grp of serverGroups) {
      serverByKey.set(grp.key, grp);
    }
  }
  const byKey = new Map<string, InboxSearchItem[]>();
  for (const item of sourceItems) {
    const baseKey = item.artifact?.id ?? "general";
    const key = section ? `${section}:${baseKey}` : baseKey;
    const list = byKey.get(key);
    if (list) list.push(item);
    else byKey.set(key, [item]);
  }
  return [...byKey.entries()].map(([key, grpItems]) => {
    const head = grpItems[0] as InboxSearchItem;
    const baseKey = head.artifact?.id ?? "general";
    const exactServerGrp = serverByKey.get(key);
    const candidateServerGrp =
      exactServerGrp ??
      (section !== null ? serverByKey.get(baseKey) : undefined);
    const serverGrpMatches =
      candidateServerGrp !== undefined &&
      candidateServerGrp.items.length === grpItems.length &&
      candidateServerGrp.items.every((it, idx) => it.id === grpItems[idx]?.id);
    const serverGrp = serverGrpMatches ? candidateServerGrp : undefined;
    const latestAt =
      serverGrp?.latestAt ??
      grpItems.reduce(
        (max, it) => (it.createdAt > max ? it.createdAt : max),
        head.createdAt,
      );
    return {
      key,
      artifact: serverGrp?.artifact ?? head.artifact,
      folder: serverGrp?.folder ?? head.folder,
      count: grpItems.length,
      totalInGroup: serverGrp
        ? Math.max(serverGrp.totalInGroup, grpItems.length)
        : grpItems.length,
      latestAt,
      items: grpItems,
    };
  });
}

function InboxWithdrawBtn({
  artifactId,
  threadId,
  commentId,
}: {
  artifactId: string;
  threadId: string;
  commentId: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const qc = useQueryClient();
  const withdraw = useWithdrawAsk(artifactId);
  if (withdraw.isPending)
    return (
      <span className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost">
        Withdrawing…
      </span>
    );
  if (withdraw.isError)
    return (
      <span
        className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost"
        style={{ color: "var(--oa-ib-danger)" }}
      >
        Failed
      </span>
    );
  if (!confirming)
    return (
      <button
        type="button"
        data-inbox-row-withdraw=""
        className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost"
        onClick={(e) => {
          e.stopPropagation();
          setConfirming(true);
        }}
      >
        Withdraw
      </button>
    );
  return (
    <span className="oa-ib-row-actions" style={{ gap: "4px" }}>
      <span className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost">Withdraw?</span>
      <button
        type="button"
        className="oa-ib-btn oa-ib-btn-xs"
        style={{ color: "var(--oa-ib-danger)" }}
        onClick={(e) => {
          e.stopPropagation();
          withdraw.mutate(
            { thread: threadId, comment: commentId },
            {
              onSuccess: () => {
                setConfirming(false);
                void qc.invalidateQueries({
                  queryKey: inboxSearchKeys.lists(),
                });
                void qc.invalidateQueries({
                  queryKey: inboxSearchKeys.allFacets(),
                });
                void qc.invalidateQueries({ queryKey: inboxKey });
                void qc.invalidateQueries({ queryKey: qk.me, exact: true });
                toast({ title: "Ask withdrawn", tone: "success" });
              },
            },
          );
        }}
      >
        Yes
      </button>
      <button
        type="button"
        className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost"
        onClick={(e) => {
          e.stopPropagation();
          setConfirming(false);
        }}
      >
        No
      </button>
    </span>
  );
}

function askCount(n: number) {
  return `${n} ${n === 1 ? "ask" : "asks"}`;
}

function isSnoozeTarget(item: InboxSearchItem) {
  return (
    item.decision?.status !== "decided" &&
    (item.kind === "ask" || item.kind === "request")
  );
}

// #4986, Inbox row details (1Yppq3jtr4rTwEut). Keep the original label for filtering.
function locationKey(name: string) {
  return name
    .toLowerCase()
    .trim()
    .replace(/[\s_-]+/g, " ");
}

const rowIcons = {
  folder: (
    <path d="M3 19V5a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
  ),
  project: (
    <>
      <path d="M6 3v12M18 9a9 9 0 0 1-9 9" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
};

function RowIcon({ name }: { name: keyof typeof rowIcons }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {rowIcons[name]}
    </svg>
  );
}

function RowMetadata({
  item,
  groupedChild,
  onClickProject,
}: {
  item: InboxSearchItem;
  groupedChild?: boolean;
  onClickProject: (label: string) => void;
}) {
  const pageName =
    item.kind === "machine_update"
      ? "Agents"
      : groupedChild
        ? null
        : item.artifact?.title;
  const actorName =
    item.kind === "machine_update"
      ? item.machineLabel
      : item.actor
        ? item.scope === "updates" &&
          item.actor.kind === "agent" &&
          item.actor.me
          ? item.actor.name
          : askerLabel(item.actor)
        : null;
  const harnessLabel = item.agentHarness
    ? harnessDisplayName(item.agentHarness)
    : null;

  const away = rowPresence(item) === "away";
  // A waiting status can outlive the machine's socket.
  const ms = away || item.liveBucket === "away" ? undefined : waitMs(item);
  const until = item.snoozedUntil ? new Date(item.snoozedUntil) : null;
  const folder = item.folder?.name;
  const project = item.project?.label ? item.project : null;
  const sameLocation =
    folder && project && locationKey(folder) === locationKey(project.label);
  const folderDatum = folder && !sameLocation && (
    <span className="oa-ib-datum" title={`Folder · ${folder}`}>
      <RowIcon name="folder" />
      <span>
        <span className="oa-sr">Folder </span>
        {folder}
      </span>
    </span>
  );
  const projectTitle = project
    ? `Project · ${project.namespace}${sameLocation ? `\nFolder · ${folder}` : ""}`
    : undefined;
  const age = <time dateTime={item.createdAt}>{agoText(item.createdAt)}</time>;
  const showUpdateKind = item.scope === "updates" && item.kind !== "reply";
  const hasStatuses =
    showUpdateKind ||
    ms !== undefined ||
    item.urgency === "approval" ||
    item.snoozed ||
    away;

  return (
    <div className="oa-ib-row-meta">
      {(pageName || actorName) && (
        <div className="oa-ib-byline">
          {pageName && (
            <span className="oa-ib-row-page" title={pageName}>
              {pageName}
            </span>
          )}
          {actorName && (
            <span className="oa-ib-actor">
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
          )}
        </div>
      )}
      <div className="oa-ib-facts">
        {hasStatuses && (
          <div className="oa-ib-statuses">
            {showUpdateKind && (
              <span className="oa-ib-badge">
                {item.kind === "machine_update"
                  ? "Machine"
                  : item.kind[0]?.toUpperCase() + item.kind.slice(1)}
              </span>
            )}
            {ms !== undefined && (
              <span className="oa-ib-badge wait">{waitText(ms)}</span>
            )}
            {item.urgency === "approval" && (
              <span
                className="oa-ib-badge approval"
                title="This ask requires your explicit approval before the agent can proceed"
              >
                Approval
              </span>
            )}
            {item.snoozed && (
              <span className="oa-ib-badge">
                <RowIcon name="clock" />
                {until
                  ? `Until ${until.toLocaleDateString(undefined, { weekday: "short" })} ${until.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`
                  : "Snoozed"}
              </span>
            )}
            {away && <span className="oa-ib-badge">Away</span>}
          </div>
        )}
        {folder || project ? (
          <div className="oa-ib-context">
            {project && folderDatum}
            <span className="oa-ib-location-age">
              {project ? (
                <button
                  type="button"
                  className="oa-ib-datum"
                  aria-label={`Filter by project ${project.label}`}
                  aria-description={projectTitle}
                  title={projectTitle}
                  onClick={(e) => {
                    e.stopPropagation();
                    onClickProject(project.label);
                  }}
                >
                  <RowIcon name="project" />
                  <span>{project.label}</span>
                </button>
              ) : (
                folderDatum
              )}
              {age}
            </span>
          </div>
        ) : (
          age
        )}
      </div>
    </div>
  );
}

function InboxRow({
  item,
  focused,
  selected,
  groupedChild,
  selectDisabled,
  snoozeMenuOpen,
  snoozeMenuId,
  snoozeFirstItemRef,
  onToggleSelect,
  onTriage,
  onUnsnooze,
  onToggleSnooze,
  onSelectSnooze,
  onOpenHref,
  onPrefetch,
  onClickProject,
  rowRef,
}: {
  item: InboxSearchItem;
  focused: boolean;
  selected: boolean;
  groupedChild?: boolean;
  selectDisabled?: boolean;
  snoozeMenuOpen: boolean;
  snoozeMenuId: string;
  snoozeFirstItemRef?: (el: HTMLButtonElement | null) => void;
  onToggleSelect: (id: string, shift: boolean) => void;
  onTriage: (action: "done" | "unread", id: string) => void;
  onUnsnooze: (id: string) => void;
  onToggleSnooze: (id: string) => void;
  onSelectSnooze: (preset: BulkSnoozePreset, id: string) => void;
  onOpenHref: (e: MouseEvent, href: string, row: InboxSearchItem) => void;
  onPrefetch?: (row: InboxSearchItem) => void;
  onClickProject: (label: string) => void;
  rowRef?: (el: HTMLLIElement | null) => void;
}) {
  const href = resolveItemHref(item);
  const instanceConfigOn = useFlag(MCP_INSTANCE_CONFIG_FLAG);
  const decided = item.decision?.status === "decided" ? item.decision : null;
  const isUnread =
    item.scope === "updates" &&
    !item.doneAt &&
    item.readAt === null &&
    item.kind !== "away";
  const storedUpdate =
    item.scope === "updates" &&
    item.kind !== "machine_update" &&
    item.kind !== "away";
  const rowAction = item.doneAt ? "Mark unread" : "Done";
  const isAway = item.liveBucket === "away";
  const isNeeds = item.scope === "needs_you" && !isAway && !groupedChild;
  const titleText =
    item.kind === "machine_update" && item.machineLabel
      ? "Update failed its self-check"
      : (item.decision?.question ??
        (item.kind === "ask" ? askQuestion(item) : item.excerpt || item.text));
  const rowClass = [
    "oa-ib-row",
    item.scope === "updates" ? "update" : "",
    isUnread ? "unread" : storedUpdate ? "read" : "",
    decided ? "decided" : "",
    isNeeds ? "needs" : "",
    isAway ? "muted" : "",
    groupedChild ? "grouped-child" : "",
    selected ? "selected" : "",
    focused ? "focused" : "",
    snoozeMenuOpen ? "snooze-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <li
      ref={rowRef}
      tabIndex={-1}
      data-inbox-search-row={item.id}
      onMouseEnter={onPrefetch && (() => onPrefetch(item))}
      onFocus={onPrefetch && (() => onPrefetch(item))}
      data-focused={focused ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      className={rowClass}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the native checkbox handles the keyboard */}
      <label
        className="oa-ib-chk-wrap"
        onClick={(event) => {
          event.stopPropagation();
          // Label activation can drop Shift on the forwarded input click.
          if (event.target === event.currentTarget) {
            event.preventDefault();
            onToggleSelect(item.id, event.shiftKey);
          }
        }}
      >
        <input
          type="checkbox"
          className="oa-ib-row-chk"
          data-inbox-row-checkbox={item.id}
          checked={selected}
          disabled={selectDisabled}
          aria-label={`Select ${titleText}`}
          onChange={(e) =>
            onToggleSelect(
              item.id,
              (e.nativeEvent as globalThis.MouseEvent).shiftKey,
            )
          }
        />
      </label>
      <RowAvatar item={item} />
      {item.kind === "role" && item.role ? (
        <div className="oa-ib-row-body">
          <div className="oa-ib-row-title">
            <RoleCard card={item.role} />
          </div>
          <div className="oa-ib-row-meta">
            <time dateTime={item.createdAt}>{agoText(item.createdAt)}</time>
          </div>
        </div>
      ) : item.systemAsk?.kind === "assistant_memory_forget" ||
        item.systemAsk?.kind === "assistant_version_restore" ||
        item.systemAsk?.kind === "assistant_design_undo" ||
        item.systemAsk?.kind === "assistant_ask_change" ||
        item.systemAsk?.kind === "assistant_access" ||
        item.systemAsk?.kind === "assistant_trash" ||
        item.systemAsk?.kind === "assistant_signature" ||
        item.systemAsk?.kind === "assistant_attachment" ||
        item.systemAsk?.kind === "assistant_record_delete" ? (
        <div className="oa-ib-row-body">
          <PrivateReview systemAsk={item.systemAsk} />
        </div>
      ) : instanceConfigOn &&
        item.systemAsk?.kind === "instance_config_change" ? (
        <div className="oa-ib-row-body">
          <InstanceConfigAskCard systemAsk={item.systemAsk} />
        </div>
      ) : (
        <div className="oa-ib-row-body">
          <div className="oa-ib-row-title">
            <a
              href={href}
              className="oa-ib-row-link"
              title={item.kind === "machine_update" ? item.text : undefined}
              onClick={(e) => onOpenHref(e, href, item)}
            >
              <span>{titleText}</span>
              {isUnread && <span className="oa-sr">, unread</span>}
            </a>
          </div>
          {item.assistantLimit && (
            <ContinuationNotice detail={item.assistantLimit} />
          )}
          {decided && (
            <>
              <div className="oa-ib-answer">
                <Check size={15} aria-hidden="true" />
                <span>
                  {decided.answer ? `Decided: ${decided.answer}` : "Decided"}
                </span>
              </div>
              {decided.changed && (
                <div className="oa-ib-was">
                  <span className="oa-ib-pill oa-ib-pill-warn">Changed</span>
                  {decided.was && <span>Was: {decided.was.label}</span>}
                </div>
              )}
            </>
          )}
          <RowMetadata
            item={item}
            groupedChild={groupedChild}
            onClickProject={onClickProject}
          />
        </div>
      )}
      <div className="oa-ib-row-actions">
        {(decided || item.scope === "updates") && (
          <a
            href={href}
            className="oa-ib-btn oa-ib-btn-xs"
            onClick={(e) => onOpenHref(e, href, item)}
          >
            {decided
              ? "Open thread"
              : item.kind === "machine_update"
                ? "Agents"
                : "Open"}
          </a>
        )}
        {!decided &&
          (storedUpdate ||
            (item.scope !== "updates" && item.kind !== "ask")) && (
            <button
              type="button"
              data-inbox-row-done={item.doneAt ? undefined : item.id}
              data-inbox-row-unread={item.doneAt ? item.id : undefined}
              className="oa-ib-btn oa-ib-btn-xs"
              disabled={selectDisabled}
              aria-label={`${rowAction}: ${titleText}`}
              onClick={(e) => {
                e.stopPropagation();
                onTriage(item.doneAt ? "unread" : "done", item.id);
              }}
            >
              {rowAction}
            </button>
          )}
        {item.canWithdraw &&
          item.kind === "ask" &&
          item.artifact &&
          (() => {
            const target =
              item.withdrawTarget ??
              (item.decision
                ? {
                    threadId: item.decision.threadId,
                    commentId: item.decision.commentId,
                  }
                : null);
            return target ? (
              <InboxWithdrawBtn
                artifactId={item.artifact.id}
                threadId={target.threadId}
                commentId={target.commentId}
              />
            ) : null;
          })()}
        {isSnoozeTarget(item) &&
          (item.snoozed ? (
            <button
              type="button"
              className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost"
              disabled={selectDisabled}
              aria-label={`Unsnooze: ${titleText}`}
              onClick={(e) => {
                e.stopPropagation();
                onUnsnooze(item.id);
              }}
            >
              Unsnooze
            </button>
          ) : (
            <div className="oa-ib-snooze-wrap" data-inbox-snooze-wrap="">
              <button
                type="button"
                data-inbox-row-snooze={item.id}
                className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost"
                disabled={selectDisabled}
                aria-haspopup="menu"
                aria-expanded={snoozeMenuOpen}
                aria-controls={snoozeMenuOpen ? snoozeMenuId : undefined}
                aria-label={`Snooze: ${titleText}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleSnooze(item.id);
                }}
              >
                Snooze
              </button>
              {snoozeMenuOpen && (
                <div
                  id={snoozeMenuId}
                  role="menu"
                  aria-label="Snooze duration"
                  data-inbox-snooze-menu=""
                  className="oa-ib-snooze-menu oa-ib-snooze-menu-right"
                >
                  {SNOOZE_PRESET_OPTIONS.map((opt, idx) => (
                    <button
                      key={opt.value}
                      ref={idx === 0 ? snoozeFirstItemRef : undefined}
                      type="button"
                      role="menuitem"
                      data-inbox-snooze-option={opt.value}
                      className="oa-ib-snooze-item"
                      disabled={selectDisabled}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectSnooze(opt.value, item.id);
                      }}
                    >
                      <span>{opt.label}</span>
                      <span className="oa-ib-snooze-sub">{opt.detail}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
      </div>
    </li>
  );
}

function facetOption(
  kind: "from" | "page" | "folder" | "project",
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

type FilterDialogOpener =
  | { kind: "save-query" }
  | { kind: "open-save-form" }
  | { kind: "edit"; id: string };

type FilterDialogState =
  | null
  | { mode: "create"; dialogId: number }
  | {
      mode: "edit";
      filter: InboxSavedFilter;
      initialPin: boolean;
      dialogId: number;
    };

type SnoozeTarget =
  | { kind: "bulk" }
  | { kind: "row"; itemId: string }
  | { kind: "group"; groupKey: string; itemIds: string[] };

export function SearchableInbox({ urlSearch }: { urlSearch: InboxUrlSearch }) {
  return <SearchableInboxList urlSearch={urlSearch} />;
}

function SearchableInboxList({ urlSearch }: { urlSearch: InboxUrlSearch }) {
  const tray = useInboxTray();
  const trayOpen = !!tray.target;
  useDocumentTitle(trayOpen ? null : "Inbox");
  const navigate = useNavigate();
  const openHref = useOpenHref(tray.open);
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const userId = me?.user.id ?? null;

  const state = useMemo(() => resolveInboxSearchState(urlSearch), [urlSearch]);

  const [queryChips, setQueryChips] = useState<InboxQueryChip[]>(
    () => splitInboxQuery(state.q).chips,
  );
  const [inputText, setInputText] = useState(
    () => splitInboxQuery(state.q).freeText,
  );
  const [cursorPos, setCursorPos] = useState(
    () => splitInboxQuery(state.q).freeText.length,
  );
  const [acOpen, setAcOpen] = useState(false);
  const [acActiveIdx, setAcActiveIdx] = useState(0);
  const [savedOpen, setSavedOpen] = useState(false);
  const shortcutsEnabled = useShortcutsEnabled();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  useEffect(() => {
    if (!shortcutsEnabled) setShortcutsOpen(false);
  }, [shortcutsEnabled]);
  const [sortOpen, setSortOpen] = useState(false);
  const [awayOpen, setAwayOpen] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(
    () => new Set(),
  );
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const [pageSelectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(),
  );
  // #5708: "Select all matching". The server finds the rows; we keep the total
  // it was made against and the ids unticked since.
  const [matchSelection, setMatchSelection] = useState<MatchSelection | null>(
    null,
  );
  const [matchWrite, setMatchWrite] = useState<
    | { status: "pending"; count: number }
    | { status: "unknown"; message?: string }
    | null
  >(null);
  /** "Select all again" waiting on a fresh total; holds the unticked ids. */
  const [reselect, setReselect] = useState<ReadonlySet<string> | null>(null);
  const matchClearRef = useRef<HTMLButtonElement>(null);
  /** Bumped on a new view, so a late match write can't touch it. */
  const matchView = useRef(0);
  const [snoozeTarget, setSnoozeTarget] = useState<SnoozeTarget | null>(null);
  const snoozeOpen = snoozeTarget !== null;
  const [bulkNotice, setBulkNotice] = useState<{
    kind: "error" | "info";
    message: string;
    onUndo?: () => void;
    /** Undo's label, when it doesn't put things back as they were. */
    undoLabel?: string;
    onSelectAgain?: () => void;
    /** From a Select all matching write: kept in view on phones. */
    match?: boolean;
    withdrawal?: "pending" | "success" | "partial" | "error";
    retryIds?: string[];
  } | null>(null);
  const bulkBanner = useRef<HTMLDivElement>(null);
  const withdrawal = bulkNotice?.withdrawal;
  useLayoutEffect(() => {
    const banner = bulkBanner.current;
    if (!banner || !withdrawal) return;

    const reveal = () =>
      banner.scrollIntoView({ block: "nearest", behavior: "instant" });
    reveal();
    if (withdrawal === "pending" || !("onscrollend" in document)) return;

    // A single wheel gesture can emit scrollend before the POST settles,
    // again for the reveal itself, and again when momentum finally stops.
    // Keep checking until fresh input, a different notice or unmount.
    const controller = new AbortController();
    const { signal } = controller;
    const cancel = () => controller.abort();
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"])
      window.addEventListener(type, cancel, {
        capture: true,
        passive: true,
        signal,
      });
    document.addEventListener("scrollend", reveal, { signal });
    banner
      .closest("#oa-main")
      ?.addEventListener("scrollend", reveal, { signal });
    return cancel;
  }, [withdrawal]);

  const [activeFilterId, setActiveFilterId] = useState<string | null>(null);
  const [filterDialog, setFilterDialog] = useState<FilterDialogState>(null);
  const [savingDialogId, setSavingDialogId] = useState<number | null>(null);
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
  const isPhone = usePhoneWidth();
  const savedTriggerRef = useRef<HTMLButtonElement>(null);
  const saveQueryBtnRef = useRef<HTMLButtonElement>(null);
  const openSaveFormBtnRef = useRef<HTMLButtonElement>(null);
  const editFilterBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const shortcutsWrapRef = useRef<HTMLDivElement>(null);
  const sortWrapRef = useRef<HTMLDivElement>(null);
  const filterNameInputRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [bulkBarEl, setBulkBarEl] = useState<HTMLDivElement | null>(null);
  const bulkSnoozeBtnRef = useRef<HTMLButtonElement>(null);
  const snoozeFirstItemRef = useRef<HTMLButtonElement>(null);
  const rowRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const filterDraftSeqRef = useRef(0);
  const filterDialogIdRef = useRef(0);
  const deleteReqSeqRef = useRef(0);
  const pinToggleSeqRef = useRef<Map<string, number>>(new Map());
  const filterDialogOpenerRef = useRef<FilterDialogOpener | null>(null);
  const pendingFocusRestoreRef = useRef<FilterDialogOpener | null>(null);

  const fullQuery = useMemo(
    () => composeInboxQuery(queryChips, inputText),
    [queryChips, inputText],
  );
  const queryChipsRef = useRef(queryChips);
  queryChipsRef.current = queryChips;
  const inputTextRef = useRef(inputText);
  inputTextRef.current = inputText;
  const fullQueryRef = useRef(fullQuery);
  fullQueryRef.current = fullQuery;
  const stateQRef = useRef(state.q);
  stateQRef.current = state.q;
  const focusedRowIdRef = useRef<string | null>(focusedRowId);
  focusedRowIdRef.current = focusedRowId;
  const selectedIdsRef = useRef(pageSelectedIds);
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
      pinToggleSeqRef.current.set(
        id,
        (pinToggleSeqRef.current.get(id) ?? 0) + 1,
      );
      updatePinnedIds((prev) =>
        prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
      );
    },
    [updatePinnedIds],
  );

  const setQueryFromRaw = useCallback((raw: string) => {
    const split = splitInboxQuery(raw);
    queryChipsRef.current = split.chips;
    inputTextRef.current = split.freeText;
    fullQueryRef.current = composeInboxQuery(split.chips, split.freeText);
    setQueryChips(split.chips);
    setInputText(split.freeText);
    setCursorPos(split.freeText.length);
  }, []);

  // Keep chips + inputText in sync with URL navigation (Back/Forward, presets, views, chip removal),
  // without disrupting active typing when the composed query already matches the URL.
  useEffect(() => {
    if (fullQueryRef.current.trim() === state.q.trim()) return;
    setQueryFromRaw(state.q);
  }, [state.q, setQueryFromRaw]);

  const commitState = useCallback(
    (next: Partial<InboxSearchState>, opts?: { replace?: boolean }) => {
      const merged: InboxSearchState = {
        q: next.q !== undefined ? next.q : state.q,
        scope: next.scope ?? scopeForQuery(state.scope, next.q ?? state.q),
        group: next.group !== undefined ? next.group : state.group,
        sort: next.sort !== undefined ? next.sort : state.sort,
        page: next.page !== undefined ? next.page : state.page,
      };
      void navigate({
        to: "/inbox",
        search: toInboxUrlSearch(merged) as never,
        replace: opts?.replace ?? false,
      });
    },
    [navigate, state.group, state.sort, state.page, state.q, state.scope],
  );

  const isTyping = fullQuery.trim() !== state.q.trim();
  // Debounce free-form typing into URL + search API so rapid typing stays crisp.
  useEffect(() => {
    if (!isTyping || trayOpen) return;
    const id = window.setTimeout(() => {
      commitState({ q: fullQuery, page: 1 }, { replace: true });
    }, 180);
    return () => window.clearTimeout(id);
  }, [isTyping, fullQuery, commitState, trayOpen]);

  // The tabs remember where Clear should return, even after a reload.
  const historySearch = isDecisionSearch(state.q);
  const doneSearch = parseInboxQuery(state.q).filters.is.includes("done");
  const searchScope = historySearch ? "all" : state.scope;
  const matchCan = useMemo(
    () => matchActions(state.q, searchScope),
    [state.q, searchScope],
  );
  const searchQuery = useInboxSearch(
    {
      q: state.q,
      scope: searchScope,
      group: state.group,
      sort: state.sort,
      page: state.page,
      limit: INBOX_SEARCH_DEFAULT_LIMIT,
    },
    true,
  );
  const presets = INBOX_PRESETS.filter(
    (p) => p.scope === (state.scope === "updates" ? "updates" : "needs_you"),
  );
  const presetCounts = useInboxPresetCounts(
    presets,
    state.scope === "needs_you",
  );
  const savedFiltersQuery = useInboxSavedFilters(true);
  const createFilter = useCreateInboxFilter();
  const updateFilter = useUpdateInboxFilter();
  const deleteFilter = useDeleteInboxFilter();
  const bulkTriage = useInboxBulkTriage();
  const queryClient = useQueryClient();
  const savedFilters = useMemo(
    () =>
      savedFiltersQuery.isError ? [] : (savedFiltersQuery.data?.filters ?? []),
    [savedFiltersQuery.isError, savedFiltersQuery.data?.filters],
  );
  const activeSavedFilter = useMemo(
    () => findActiveSavedFilter(state.q, savedFilters, activeFilterId),
    [state.q, savedFilters, activeFilterId],
  );
  const activeSavedFilterRef = useRef(activeSavedFilter);
  activeSavedFilterRef.current = activeSavedFilter;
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
    () => getAutocompleteContext(inputText, cursorPos),
    [inputText, cursorPos],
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
      scope: searchScope,
    },
    acOpen && (acCtx.mode === "root" || activeFacetKind === "from"),
  );

  const pageFacets = useInboxFacets(
    {
      kind: "page",
      q: activeFacetKind === "page" ? debouncedFacetNeedle : "",
      scope: searchScope,
    },
    acOpen && (acCtx.mode === "root" || activeFacetKind === "page"),
  );

  const folderFacets = useInboxFacets(
    {
      kind: "folder",
      q: activeFacetKind === "folder" ? debouncedFacetNeedle : "",
      scope: searchScope,
    },
    acOpen && activeFacetKind === "folder",
  );

  const projectFacets = useInboxFacets(
    {
      kind: "project",
      q: activeFacetKind === "project" ? debouncedFacetNeedle : "",
      scope: searchScope,
    },
    acOpen && activeFacetKind === "project",
  );

  const { leftOptions, rightOptions, allOptions, facetsLoading } =
    useMemo(() => {
      const staticOpts = getStaticSuggestions(acCtx);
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
      if (activeFacetKind === "project") {
        const pending = isFacetDebouncing || projectFacets.isFetching;
        const dyn = pending
          ? []
          : (projectFacets.data?.facets ?? []).map((f) =>
              facetOption("project", f, acCtx.negated, "right"),
            );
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
      isFacetDebouncing,
      fromFacets.data,
      fromFacets.isFetching,
      pageFacets.data,
      pageFacets.isFetching,
      folderFacets.data,
      folderFacets.isFetching,
      projectFacets.data,
      projectFacets.isFetching,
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
        filterDraftSeqRef.current += 1;
        deleteReqSeqRef.current += 1;
        pendingFocusRestoreRef.current = null;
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

  // Close Sort popover on outside pointer down.
  useEffect(() => {
    if (!sortOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        sortWrapRef.current &&
        e.target instanceof Node &&
        !sortWrapRef.current.contains(e.target)
      ) {
        setSortOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [sortOpen]);

  // Focus inline Save filter form on open, and restore focus to its opener button on Escape/Cancel.
  useEffect(() => {
    if (filterDialog !== null) {
      filterNameInputRef.current?.focus();
      return;
    }
    const opener = pendingFocusRestoreRef.current;
    if (!opener) return;
    pendingFocusRestoreRef.current = null;
    const target =
      opener.kind === "save-query"
        ? (saveQueryBtnRef.current ?? savedTriggerRef.current)
        : opener.kind === "open-save-form"
          ? (openSaveFormBtnRef.current ?? savedTriggerRef.current)
          : (editFilterBtnRefs.current.get(opener.id) ??
            savedTriggerRef.current);
    target?.focus();
  }, [filterDialog]);

  const parsedLocal = useMemo(() => parseInboxQuery(fullQuery), [fullQuery]);
  const currentPresetId = useMemo(() => activePresetId(state), [state]);

  // Auto-open away drawer if the user explicitly filters for agent:away.
  const explicitlyAway = parsedLocal.filters.agent.includes("away");
  const effectiveAwayOpen = awayOpen || explicitlyAway;

  const recipient = useContinuationRecipient(searchQuery.isError ? null : me);
  const visible = useMemo(
    () => visibleResults(searchQuery.data, recipient),
    [searchQuery.data, recipient],
  );
  const { data, stage, notice } = useTrayAnswers(visible);
  useRestoreInboxScroll(!!data && !searchQuery.isPlaceholderData);
  const items = data?.items ?? [];
  const selectedIds = useMemo(
    () =>
      matchSelection
        ? new Set(
            items
              .filter((i) => !matchSelection.excluded.has(i.id))
              .map((i) => i.id),
          )
        : pageSelectedIds,
    [matchSelection, pageSelectedIds, items],
  );
  selectedIdsRef.current = selectedIds;
  const splitMeta = data?.splitLiveAway;
  const splitEnabled = splitMeta?.enabled === true;

  const liveItems = useMemo(
    () =>
      splitEnabled ? items.filter((it) => it.liveBucket !== "away") : items,
    [items, splitEnabled],
  );
  const awayItems = useMemo(
    () => (splitEnabled ? items.filter((it) => it.liveBucket === "away") : []),
    [items, splitEnabled],
  );

  const livePageGroups: InboxSearchPageGroup[] = useMemo(() => {
    if (state.group !== "page") return [];
    if (!splitEnabled && data?.groups) return data.groups;
    return buildPageGroups(
      liveItems,
      splitEnabled ? "live" : null,
      data?.groups,
    );
  }, [state.group, splitEnabled, data?.groups, liveItems]);

  const awayPageGroups: InboxSearchPageGroup[] = useMemo(() => {
    if (state.group !== "page" || !splitEnabled || awayItems.length === 0) {
      return [];
    }
    return buildPageGroups(awayItems, "away", data?.groups);
  }, [state.group, splitEnabled, awayItems, data?.groups]);

  // Flat list of currently visible rows for j/k/Enter keyboard navigation and Select-All.
  const visibleRows: InboxSearchItem[] = useMemo(() => {
    if (state.group === "page") {
      const out: InboxSearchItem[] = [];
      for (const g of livePageGroups) {
        if (isSingletonPageGroup(g) || expandedGroups.has(g.key)) {
          out.push(...g.items);
        }
      }
      if (splitEnabled && effectiveAwayOpen) {
        for (const g of awayPageGroups) {
          if (isSingletonPageGroup(g) || expandedGroups.has(g.key)) {
            out.push(...g.items);
          }
        }
      }
      return out;
    }
    if (splitEnabled) {
      return effectiveAwayOpen ? [...liveItems, ...awayItems] : liveItems;
    }
    return items;
  }, [
    state.group,
    livePageGroups,
    awayPageGroups,
    expandedGroups,
    splitEnabled,
    effectiveAwayOpen,
    liveItems,
    awayItems,
    items,
  ]);

  const isPlaceholder = searchQuery.isPlaceholderData;
  const triageDisabled = isPlaceholder || matchWrite !== null;
  const anchor = useRef<string | null>(null);
  const interaction = useRef(0);

  // #5708: offered once every loaded row is ticked and more rows match.
  const mayOfferMatch =
    !matchSelection &&
    !historySearch &&
    !isTyping &&
    !triageDisabled &&
    !!data &&
    items.length > 0 &&
    items.every((i) => selectedIds.has(i.id)) &&
    (data.hasMore || data.page > 1 || data.total > items.length);
  // The list's total may be a floor; ask for the exact one only when needed.
  const matchCount = useInboxSearch(
    {
      q: state.q,
      scope: searchScope,
      group: "date",
      page: 1,
      limit: 1,
      exactTotal: true,
    },
    mayOfferMatch || matchSelection !== null || reselect !== null,
  );
  const exactTotal =
    !matchCount.isError &&
    !matchCount.isPlaceholderData &&
    matchCount.data?.totalExact === true
      ? matchCount.data.total
      : null;
  const offerTotal =
    mayOfferMatch && exactTotal !== null && exactTotal > items.length
      ? exactTotal
      : null;

  const clearSelection = useCallback((opts?: { keepNotice?: boolean }) => {
    setMatchSelection(null);
    selectedIdsRef.current = new Set();
    setSelectedIds(new Set());
    setSnoozeTarget(null);
    anchor.current = null;
    interaction.current++;
    if (!opts?.keepNotice) setBulkNotice(null);
  }, []);

  // A new view or account drops the all-matching selection. Paging keeps it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset when the view changes
  useEffect(() => {
    matchView.current++;
    setMatchSelection(null);
    setMatchWrite(null);
    setReselect(null);
  }, [state.q, state.scope, state.group, state.sort, userId]);
  useEffect(() => {
    if (isTyping) setMatchSelection(null);
  }, [isTyping]);
  // The matching set changed, or we lost sight of it: start again.
  useEffect(() => {
    if (!matchSelection || matchCount.isFetching) return;
    // A result or recovery notice still says what happened.
    if (exactTotal !== matchSelection.total)
      clearSelection({ keepNotice: true });
  }, [matchSelection, exactTotal, matchCount.isFetching, clearSelection]);

  useEffect(() => {
    if (!reselect || matchCount.isFetching) return;
    setReselect(null);
    // No fresh total: leave the notice, so it can be tried again.
    if (exactTotal === null || exactTotal <= reselect.size) return;
    setBulkNotice(null);
    setMatchSelection({ total: exactTotal, excluded: reselect });
  }, [reselect, exactTotal, matchCount.isFetching]);

  const setExcluded = useCallback(
    (excluded: Set<string>) => {
      if (!matchSelection) return;
      if (excluded.size > INBOX_BULK_EXCLUDED_MAX_ITEMS) {
        setBulkNotice({
          kind: "info",
          message: `You can untick up to ${INBOX_BULK_EXCLUDED_MAX_ITEMS} rows.`,
        });
      } else if (excluded.size >= matchSelection.total) clearSelection();
      else setMatchSelection({ total: matchSelection.total, excluded });
    },
    [matchSelection, clearSelection],
  );

  // Reset focused row & selection when query/scope/page/group changes so stale IDs are never triaged.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset when inbox search state changes
  useEffect(() => {
    focusedRowIdRef.current = null;
    setFocusedRowId(null);
    anchor.current = null;
    interaction.current++;
    selectedIdsRef.current = new Set();
    setSelectedIds(new Set());
    setSnoozeTarget(null);
    setBulkNotice(null);
  }, [state.q, state.scope, state.group, state.page, state.sort]);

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

  // Close Snooze popover on outside pointer down or when bulk selection empties.
  useEffect(() => {
    if (!snoozeTarget) return;
    if (
      snoozeTarget.kind === "bulk" &&
      !matchSelection &&
      selectedIds.size === 0
    ) {
      setSnoozeTarget(null);
      return;
    }
    const onPointerDown = (e: PointerEvent) => {
      if (
        !(
          e.target instanceof Element &&
          e.target.closest("[data-inbox-snooze-wrap], [data-inbox-snooze-menu]")
        )
      ) {
        setSnoozeTarget(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [snoozeTarget, selectedIds.size, matchSelection]);

  const visibleRowIds = useMemo(
    () => visibleRows.map((r) => r.id),
    [visibleRows],
  );
  const toggleRowSelect = useCallback(
    (id: string, shift = false) => {
      if (triageDisabled) return;
      interaction.current++;
      setBulkNotice(null);
      const start =
        shift && anchor.current ? visibleRowIds.indexOf(anchor.current) : -1;
      const end = visibleRowIds.indexOf(id);
      const range =
        start < 0 || end < 0
          ? [id]
          : visibleRowIds.slice(Math.min(start, end), Math.max(start, end) + 1);
      if (matchSelection) {
        const excluded = new Set(matchSelection.excluded);
        const tick = excluded.has(id);
        for (const rowId of range) {
          if (tick) excluded.delete(rowId);
          else excluded.add(rowId);
        }
        anchor.current = id;
        setExcluded(excluded);
        return;
      }
      const next = new Set(selectedIdsRef.current);
      const remove = next.has(id);
      for (const rowId of range) {
        if (remove) next.delete(rowId);
        else next.add(rowId);
      }
      if (next.size > INBOX_BULK_MAX_ITEMS) {
        setBulkNotice({
          kind: "info",
          message: `You can select up to ${INBOX_BULK_MAX_ITEMS} items per bulk action.`,
        });
        return;
      }
      anchor.current = id;
      selectedIdsRef.current = next;
      setSelectedIds(next);
    },
    [triageDisabled, visibleRowIds, matchSelection, setExcluded],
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
    anchor.current = null;
    interaction.current++;
    setBulkNotice(null);
    // With rows excluded, the header goes back to just this page.
    if (matchSelection) {
      if (matchSelection.excluded.size === 0) {
        clearSelection();
        return;
      }
      setMatchSelection(null);
    } else if (allVisibleSelected) {
      setSelectedIds(new Set());
      setSnoozeTarget(null);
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
  }, [
    triageDisabled,
    allVisibleSelected,
    visibleRowIds,
    matchSelection,
    clearSelection,
  ]);

  const togglePageGroupSelect = useCallback(
    (groupItems: readonly InboxSearchItem[]) => {
      if (triageDisabled) return;
      anchor.current = null;
      interaction.current++;
      setBulkNotice(null);
      const ids = groupItems.map((it) => it.id);
      if (matchSelection) {
        const excluded = new Set(matchSelection.excluded);
        const untick = ids.every((id) => !excluded.has(id));
        for (const id of ids) {
          if (untick) excluded.add(id);
          else excluded.delete(id);
        }
        setExcluded(excluded);
        return;
      }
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
    [triageDisabled, matchSelection, setExcluded],
  );

  // Bind confirmation to the exact selection and eligible subset, including
  // loaded rows in a collapsed page group. A refresh can change either.
  const withdrawIds = matchSelection
    ? []
    : items
        .filter(
          (i) => selectedIds.has(i.id) && i.kind === "ask" && i.canWithdraw,
        )
        .map((i) => i.id);
  const withdrawKey = JSON.stringify([[...selectedIds], withdrawIds]);
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const confirmingWithdraw = !triageDisabled && confirmKey === withdrawKey;
  const withdrawButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const questionId = useId();
  const impactId = useId();
  useEffect(() => {
    if (confirmingWithdraw) cancelButton.current?.focus();
    else {
      setConfirmKey(null);
      if (restoreFocus.current) withdrawButton.current?.focus();
      restoreFocus.current = false;
    }
  }, [confirmingWithdraw]);
  const cancelWithdraw = useCallback(() => {
    restoreFocus.current = true;
    setConfirmKey(null);
  }, []);

  const undoMatch = useCallback(
    (
      action: "done" | "unread" | "unsnooze",
      ids: string[],
      undoItems: InboxSearchItem[],
      selection: MatchSelection,
    ) => {
      const view = matchView.current;
      setMatchWrite({ status: "pending", count: ids.length });
      let updated = 0;
      let skipped = 0;
      async function undo() {
        for (let i = 0; i < ids.length; i += INBOX_BULK_MAX_ITEMS) {
          const itemIds = ids.slice(i, i + INBOX_BULK_MAX_ITEMS);
          const res = await bulkTriage.mutateAsync({
            action,
            itemIds,
            undoItems,
          });
          updated += res.updated;
          skipped += res.skipped;
        }
      }
      void undo().then(
        () => {
          if (view !== matchView.current) return;
          setMatchWrite(null);
          setMatchSelection(selection);
          setBulkNotice({
            kind: "info",
            match: true,
            message: recoveryResult(action, updated, skipped),
          });
        },
        (err) => {
          if (view !== matchView.current) {
            toast({ title: formatBulkError(err), tone: "danger" });
            return;
          }
          // Earlier batches are confirmed: say so.
          const confirmed = updated
            ? `${recoveryResult(action, updated, skipped)} `
            : "";
          if (!isRefusal(err)) {
            setMatchWrite({
              status: "unknown",
              message: `${confirmed}Status unknown.`,
            });
            return;
          }
          setMatchWrite(null);
          setBulkNotice({
            kind: "error",
            match: true,
            message: confirmed
              ? `${confirmed}The rest could not be ${action === "unread" ? "reopened" : "undone"}.`
              : formatBulkError(err),
          });
        },
      );
    },
    [bulkTriage],
  );

  // #5708: the same view the list shows, minus the unticked ids.
  const runMatchAction = useCallback(
    (action: InboxBulkBody["action"], snoozePreset?: BulkSnoozePreset) => {
      const selection = matchSelection;
      if (
        !selection ||
        action === "mute_source" ||
        action === "withdraw" ||
        action === "unsnooze"
      )
        return;
      const target = {
        matchQuery: { q: state.q, scope: searchScope },
        ...(selection.excluded.size
          ? { excludedIds: [...selection.excluded] }
          : {}),
      };
      const body: InboxBulkBody =
        action === "snooze"
          ? {
              action,
              until: snoozePreset ?? "1h",
              timeZone: browserTimeZone(),
              ...target,
            }
          : { action, ...target };
      const loaded = items.filter((i) => !selection.excluded.has(i.id));
      const view = matchView.current;
      clearSelection();
      setMatchWrite({
        status: "pending",
        count: selection.total - selection.excluded.size,
      });
      void bulkTriage
        .mutateAsync({ ...body, localIds: loaded.map((i) => i.id) })
        .then(
          (res) => {
            const { message, again } = matchResult(res, state.q);
            if (view !== matchView.current) {
              toast({ title: message, tone: "neutral" });
              return;
            }
            setMatchWrite(null);
            const inverse = inverseAction(action);
            const ids = res.updatedIds ?? [];
            setBulkNotice({
              kind: "info",
              match: true,
              message,
              ...(inverse && ids.length
                ? {
                    onUndo: () => undoMatch(inverse, ids, loaded, selection),
                    // Read state isn't restored, so it isn't an Undo.
                    ...(inverse === "unread"
                      ? { undoLabel: "Reopen as unread" }
                      : {}),
                  }
                : {}),
              ...(again
                ? { onSelectAgain: () => setReselect(selection.excluded) }
                : {}),
            });
          },
          (err) => {
            if (view !== matchView.current) {
              toast({ title: formatBulkError(err), tone: "danger" });
              return;
            }
            // Never replay a write we can't vouch for.
            if (!isRefusal(err)) {
              setMatchWrite({ status: "unknown" });
              return;
            }
            setMatchWrite(null);
            setMatchSelection(selection);
            setBulkNotice({
              kind: "error",
              match: true,
              message: refusalMessage(err),
            });
          },
        );
    },
    [
      matchSelection,
      state.q,
      searchScope,
      items,
      clearSelection,
      bulkTriage,
      undoMatch,
    ],
  );

  const refreshAfterUnknown = () => {
    const view = matchView.current;
    invalidateAllInbox(queryClient, true);
    void searchQuery.refetch().then((res) => {
      if (view === matchView.current && !res.isError) setMatchWrite(null);
    });
  };

  const runBulkAction = useCallback(
    (
      action: InboxBulkBody["action"],
      snoozePreset?: BulkSnoozePreset,
      explicitIds?: string[],
    ) => {
      if (triageDisabled) return;
      if (matchSelection && !explicitIds) {
        runMatchAction(action, snoozePreset);
        return;
      }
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
      } else {
        body = { action, itemIds: targetIds };
      }

      const serial = ++interaction.current;
      const previous = selectedIdsRef.current;
      const remaining = new Set(previous);
      for (const id of targetIds) remaining.delete(id);
      selectedIdsRef.current = remaining;
      setMatchSelection(null);
      setSelectedIds(remaining);
      anchor.current = null;
      setSnoozeTarget(null);
      const focused = focusedRowIdRef.current;
      const request = bulkTriage.mutateAsync(body);
      if (action === "withdraw") {
        setConfirmKey(null);
        setBulkNotice({
          kind: "info",
          withdrawal: "pending",
          message: `Withdrawing ${askCount(targetIds.length)}`,
        });
      } else if (action === "snooze") {
        const undoItems = data?.items.filter((item) =>
          targetIds.includes(item.id),
        );
        const preset = SNOOZE_PRESET_OPTIONS.find(
          (o) => o.value === snoozePreset,
        );
        const label = preset
          ? preset.label.startsWith("In ")
            ? `Snoozed for ${preset.label.slice(3)}`
            : `Snoozed until ${preset.label}`
          : "Snoozed";
        setBulkNotice({
          kind: "info",
          message: `${label} · ${targetIds.length} ${targetIds.length === 1 ? "item" : "items"}`,
          onUndo: () => {
            // An early Undo must follow this exact write, even across other batches.
            void request.then(
              (res) => {
                const ids = res.updatedIds ?? (res.skipped ? [] : targetIds);
                if (!res.updated || !ids.length) return;
                // Don't reset selection or replace a newer batch's notice.
                void bulkTriage
                  .mutateAsync({ action: "unsnooze", itemIds: ids, undoItems })
                  .then(
                    (result) => {
                      if (result.skipped)
                        toast({
                          title: `Woke ${result.updated} of ${ids.length} items.`,
                          tone: "neutral",
                        });
                    },
                    (error) =>
                      toast({ title: formatBulkError(error), tone: "danger" }),
                  );
              },
              () => {},
            ); // The original request reports its own error below.
          },
        });
      } else setBulkNotice(null);

      // mutateAsync keeps callbacks for every overlapping batch.
      void request.then(
        (res) => {
          if (action === "withdraw") {
            const skipped = res.skipped;
            const message =
              (res.updated ? `${askCount(res.updated)} withdrawn.` : "") +
              (skipped
                ? (res.updated ? " " : "") +
                  (skipped === 1
                    ? "One ask couldn’t be withdrawn. It’s still selected."
                    : `${skipped} asks couldn’t be withdrawn. They’re still selected.`)
                : "");
            if (serial !== interaction.current) {
              toast({
                title: skipped
                  ? `${res.updated} withdrawn, ${skipped} skipped.`
                  : message,
                tone: "neutral",
              });
              return;
            }
            if (skipped) {
              const restored = new Set(previous);
              for (const id of res.updatedIds ?? []) restored.delete(id);
              selectedIdsRef.current = restored;
              setSelectedIds(restored);
            }
            setBulkNotice({
              kind: "info",
              withdrawal: skipped ? "partial" : "success",
              message,
            });
            return;
          }
          if (!res.skipped && res.updated) return;
          const message =
            res.updated === 0
              ? `No items updated (${res.skipped} already handled or skipped).`
              : `Updated ${res.updated} ${res.updated === 1 ? "item" : "items"}; ${res.skipped} skipped.`;
          if (serial !== interaction.current) {
            toast({ title: message, tone: "neutral" });
            return;
          }
          if (focused && !focusedRowIdRef.current) {
            focusedRowIdRef.current = focused;
            setFocusedRowId(focused);
          }
          setBulkNotice((previous) => ({
            kind: "info",
            message,
            ...(res.updatedIds?.length && previous?.onUndo
              ? { onUndo: previous.onUndo }
              : {}),
          }));
        },
        (err) => {
          const message = formatBulkError(err);
          if (serial !== interaction.current) {
            toast({ title: message, tone: "danger" });
            return;
          }
          selectedIdsRef.current = previous;
          setSelectedIds(previous);
          if (action === "withdraw") {
            const n = targetIds.length;
            setBulkNotice({
              kind: "error",
              withdrawal: "error",
              retryIds: targetIds,
              message: `Couldn’t withdraw ${askCount(n)}. ${n === 1 ? "The ask is" : `All ${n} are`} back in your Inbox.`,
            });
          } else setBulkNotice({ kind: "error", message });
        },
      );
    },
    [triageDisabled, bulkTriage, data, matchSelection, runMatchAction],
  );

  const handleRowTriage = useCallback(
    (action: "done" | "unread", id: string) => {
      runBulkAction(action, undefined, [id]);
    },
    [runBulkAction],
  );

  const handleRowUnsnooze = useCallback(
    (id: string) => {
      runBulkAction("unsnooze", undefined, [id]);
    },
    [runBulkAction],
  );

  const handleToggleRowSnooze = useCallback(
    (itemId: string) => {
      if (triageDisabled) return;
      setAcOpen(false);
      setSavedOpen(false);
      setShortcutsOpen(false);
      setSnoozeTarget((curr) =>
        curr?.kind === "row" && curr.itemId === itemId
          ? null
          : { kind: "row", itemId },
      );
    },
    [triageDisabled],
  );

  const handleSelectRowSnooze = useCallback(
    (preset: BulkSnoozePreset, itemId: string) => {
      runBulkAction("snooze", preset, [itemId]);
    },
    [runBulkAction],
  );

  const handleToggleGroupSnooze = useCallback(
    (groupKey: string, groupItems: readonly InboxSearchItem[]) => {
      if (triageDisabled) return;
      setAcOpen(false);
      setSavedOpen(false);
      setShortcutsOpen(false);
      const itemIds = groupItems.map((it) => it.id);
      setSnoozeTarget((curr) =>
        curr?.kind === "group" && curr.groupKey === groupKey
          ? null
          : { kind: "group", groupKey, itemIds },
      );
    },
    [triageDisabled],
  );

  const openCreateFilter = useCallback(
    (opener: "save-query" | "open-save-form") => {
      filterDraftSeqRef.current += 1;
      const nextDialogId = ++filterDialogIdRef.current;
      deleteReqSeqRef.current += 1;
      filterDialogOpenerRef.current = { kind: opener };
      pendingFocusRestoreRef.current = null;
      setAcOpen(false);
      setSnoozeTarget(null);
      setShortcutsOpen(false);
      setConfirmDeleteId(null);
      setSavedOpen(true);
      setFilterDialog({ mode: "create", dialogId: nextDialogId });
      setFilterName("");
      setFilterQuery(fullQueryRef.current.trim());
      setFilterPin(true);
      setFilterError(null);
    },
    [],
  );

  const openEditFilter = useCallback(
    (filter: InboxSavedFilter) => {
      const initialPin = pinnedFilterSet.has(filter.id);
      filterDraftSeqRef.current += 1;
      const nextDialogId = ++filterDialogIdRef.current;
      deleteReqSeqRef.current += 1;
      filterDialogOpenerRef.current = { kind: "edit", id: filter.id };
      pendingFocusRestoreRef.current = null;
      setAcOpen(false);
      setSnoozeTarget(null);
      setShortcutsOpen(false);
      setConfirmDeleteId(null);
      setSavedOpen(true);
      setFilterDialog({
        mode: "edit",
        filter,
        initialPin,
        dialogId: nextDialogId,
      });
      setFilterName(filter.name);
      setFilterQuery(filter.query);
      setFilterPin(initialPin);
      setFilterError(null);
    },
    [pinnedFilterSet],
  );

  const closeFilterDialog = useCallback((restoreFocus = false) => {
    filterDraftSeqRef.current += 1;
    pendingFocusRestoreRef.current = restoreFocus
      ? filterDialogOpenerRef.current
      : null;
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

    const submitDraftSeq = filterDraftSeqRef.current;
    const submitDialogId = filterDialog.dialogId;
    setSavingDialogId(submitDialogId);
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
            parseInboxQuery(stateQRef.current).canonical
          ) {
            setActiveFilterId(created.id);
          }
          if (filterDraftSeqRef.current === submitDraftSeq) {
            pendingFocusRestoreRef.current = null;
            setFilterDialog(null);
            setFilterName("");
            setFilterError(null);
          }
        },
        onError: (err) => {
          if (filterDraftSeqRef.current === submitDraftSeq) {
            setFilterError(
              formatFilterError(err, "Couldn't save filter. Try again."),
            );
          }
        },
        onSettled: () => {
          setSavingDialogId((curr) => (curr === submitDialogId ? null : curr));
        },
      });
      return;
    }

    const patchParsed = InboxSavedFilterPatchBodySchema.safeParse({
      name: parsed.data.name,
      query: parsed.data.query,
    });
    if (!patchParsed.success) {
      setSavingDialogId((curr) => (curr === submitDialogId ? null : curr));
      setFilterError(
        patchParsed.error.issues[0]?.message ??
          "Enter a valid filter name and query.",
      );
      return;
    }

    const targetId = filterDialog.filter.id;
    const shouldPin = filterPin;
    const pinChangedInEdit = shouldPin !== filterDialog.initialPin;
    const pinSeqAtSubmit = pinToggleSeqRef.current.get(targetId) ?? 0;
    updateFilter.mutate(
      { id: targetId, body: patchParsed.data },
      {
        onSuccess: (updated) => {
          if (
            pinChangedInEdit &&
            (pinToggleSeqRef.current.get(updated.id) ?? 0) === pinSeqAtSubmit
          ) {
            updatePinnedIds((prev) =>
              shouldPin
                ? prev.includes(updated.id)
                  ? prev
                  : [...prev, updated.id]
                : prev.filter((x) => x !== updated.id),
            );
          }
          if (
            activeSavedFilterRef.current?.id === updated.id &&
            updated.query !== stateQRef.current.trim()
          ) {
            setActiveFilterId(updated.id);
            setQueryFromRaw(updated.query);
            commitState({ q: updated.query, page: 1 });
          }
          if (filterDraftSeqRef.current === submitDraftSeq) {
            pendingFocusRestoreRef.current = null;
            setFilterDialog(null);
            setFilterError(null);
          }
        },
        onError: (err) => {
          if (filterDraftSeqRef.current === submitDraftSeq) {
            setFilterError(
              formatFilterError(err, "Couldn't update filter. Try again."),
            );
          }
        },
        onSettled: () => {
          setSavingDialogId((curr) => (curr === submitDialogId ? null : curr));
        },
      },
    );
  };

  const handleOpenDeleteConfirm = (id: string) => {
    deleteReqSeqRef.current += 1;
    setConfirmDeleteId(id);
  };

  const handleCancelDeleteConfirm = () => {
    deleteReqSeqRef.current += 1;
    setConfirmDeleteId(null);
  };

  const handleConfirmDeleteFilter = (id: string) => {
    if (deleteFilter.isPending) return;
    const reqSeq = ++deleteReqSeqRef.current;
    deleteFilter.mutate(id, {
      onSuccess: () => {
        setConfirmDeleteId((curr) =>
          curr === id && deleteReqSeqRef.current === reqSeq ? null : curr,
        );
        setActiveFilterId((prev) => (prev === id ? null : prev));
        updatePinnedIds((prev) => prev.filter((x) => x !== id));
        setFilterDialog((curr) => {
          if (curr?.mode === "edit" && curr.filter.id === id) {
            filterDraftSeqRef.current += 1;
            pendingFocusRestoreRef.current = null;
            setFilterError(null);
            return null;
          }
          return curr;
        });
      },
      onError: (err) => {
        setConfirmDeleteId((curr) =>
          curr === id && deleteReqSeqRef.current === reqSeq ? null : curr,
        );
        setBulkNotice({
          kind: "error",
          message: formatFilterError(err, "Couldn't delete saved filter."),
        });
      },
    });
  };

  const handleSelectSavedFilter = (filter: InboxSavedFilter) => {
    filterDraftSeqRef.current += 1;
    deleteReqSeqRef.current += 1;
    pendingFocusRestoreRef.current = null;
    setAcOpen(false);
    setSnoozeTarget(null);
    setShortcutsOpen(false);
    setSavedOpen(false);
    setFilterDialog(null);
    setConfirmDeleteId(null);
    setActiveFilterId(filter.id);
    setQueryFromRaw(filter.query);
    commitState({ q: filter.query, page: 1 });
  };

  const applyOption = useCallback(
    (opt: AutocompleteOption) => {
      const { nextValue, nextCursor } = applyAutocompleteInsertion(
        inputTextRef.current,
        acCtx,
        opt.insertion,
        !opt.keepOpen,
      );
      setActiveFilterId(null);
      setAcActiveIdx(0);
      if (!opt.keepOpen) {
        const promoted = promoteCompletedQualifiers(
          queryChipsRef.current,
          nextValue,
          "all",
        );
        const nextFull = composeInboxQuery(promoted.chips, promoted.freeText);
        queryChipsRef.current = promoted.chips;
        inputTextRef.current = promoted.freeText;
        fullQueryRef.current = nextFull;
        setQueryChips(promoted.chips);
        setInputText(promoted.freeText);
        setCursorPos(promoted.freeText.length);
        setAcOpen(false);
        commitState({ q: nextFull, page: 1 });
        requestAnimationFrame(() => {
          const el = searchInputRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(
              promoted.freeText.length,
              promoted.freeText.length,
            );
          }
        });
      } else {
        inputTextRef.current = nextValue;
        fullQueryRef.current = composeInboxQuery(
          queryChipsRef.current,
          nextValue,
        );
        setInputText(nextValue);
        setCursorPos(nextCursor);
        setAcOpen(true);
        requestAnimationFrame(() => {
          const el = searchInputRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(nextCursor, nextCursor);
          }
        });
      }
    },
    [acCtx, commitState],
  );

  const handleRemoveChip = useCallback(
    (idx: number) => {
      const nextChips = queryChipsRef.current.filter((_, i) => i !== idx);
      const nextFull = composeInboxQuery(nextChips, inputTextRef.current);
      queryChipsRef.current = nextChips;
      fullQueryRef.current = nextFull;
      setActiveFilterId(null);
      setQueryChips(nextChips);
      commitState({ q: nextFull, page: 1 });
    },
    [commitState],
  );

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (
      e.key === "Backspace" &&
      queryChipsRef.current.length > 0 &&
      (e.currentTarget.selectionStart ?? 0) === 0 &&
      (e.currentTarget.selectionEnd ?? 0) === 0
    ) {
      e.preventDefault();
      handleRemoveChip(queryChipsRef.current.length - 1);
      return;
    }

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
      const promoted = promoteCompletedQualifiers(
        queryChipsRef.current,
        inputTextRef.current,
        "all",
      );
      const nextFull = composeInboxQuery(promoted.chips, promoted.freeText);
      if (promoted.promoted || promoted.freeText !== inputTextRef.current) {
        queryChipsRef.current = promoted.chips;
        inputTextRef.current = promoted.freeText;
        fullQueryRef.current = nextFull;
        setQueryChips(promoted.chips);
        setInputText(promoted.freeText);
        setCursorPos(promoted.freeText.length);
      }
      if (
        parseInboxQuery(nextFull).canonical !==
        parseInboxQuery(state.q).canonical
      ) {
        setActiveFilterId(null);
      }
      commitState({ q: nextFull, page: 1 });
    }
  };

  // Global keyboard shortcuts: / focuses search, ? toggles shortcuts popover, j/k moves row focus, x selects, e marks done, h snoozes, Enter opens, Escape clears.
  useEffect(() => {
    if (trayOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;

      if (confirmingWithdraw) {
        if (e.key === "Escape") cancelWithdraw();
        return;
      }
      if (e.key === "Escape") {
        if (snoozeOpen) {
          const returnBulkSnoozeFocus = snoozeTarget?.kind === "bulk";
          setSnoozeTarget(null);
          if (returnBulkSnoozeFocus) bulkSnoozeBtnRef.current?.focus();
          return;
        }
        if (shortcutsOpen) {
          setShortcutsOpen(false);
          return;
        }
        if (filterDialog) {
          closeFilterDialog(true);
          return;
        }
        if (confirmDeleteId) {
          deleteReqSeqRef.current += 1;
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

      if (e.key !== "Enter") {
        if (
          !shortcutsEnabled ||
          e.isComposing ||
          !["?", "/", "j", "k", "x", "e", "h"].includes(e.key)
        )
          return;
        if (shortcutsBlocked(e.target)) return;
      }

      // Suppress global Inbox shortcuts (including / and ?) whenever a popover or inline form is open.
      if (
        savedOpen ||
        filterDialog !== null ||
        shortcutsOpen ||
        snoozeOpen ||
        acOpen
      ) {
        return;
      }

      if (e.key === "?") {
        e.preventDefault();
        setShortcutsOpen(true);
        return;
      }

      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
        setAcOpen(true);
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

      // Historical decision IDs are search results, not triage targets.
      if ((historySearch || doneSearch) && (e.key === "e" || e.key === "h"))
        return;
      if (e.key === "e") {
        if (e.repeat || triageDisabled) return;
        if (matchSelection) {
          e.preventDefault();
          if (matchCan.done) runBulkAction("done");
          return;
        }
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
        const allTargetsAreAsks = targetIds.every((id) => {
          const it = visibleRows.find((i) => i.id === id);
          return it?.kind === "ask";
        });
        if (allTargetsAreAsks) return;
        e.preventDefault();
        runBulkAction("done", undefined, targetIds);
        return;
      }

      if (e.key === "h") {
        if (e.repeat || triageDisabled) return;
        if (matchSelection && !matchCan.snooze) return;
        if (matchSelection || selectedIdsRef.current.size > 0) {
          e.preventDefault();
          setSnoozeTarget({ kind: "bulk" });
          requestAnimationFrame(() => snoozeFirstItemRef.current?.focus());
          return;
        }
        const row = focusedRowIdRef.current
          ? visibleRows.find((r) => r.id === focusedRowIdRef.current)
          : undefined;
        if (!row) return;
        e.preventDefault();
        setSelectedIds(new Set([row.id]));
        setSnoozeTarget({ kind: "bulk" });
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
        if (!tray.open(row)) {
          const href = resolveItemHref(row);
          void navigate(serverReview(href) ?? { href });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    visibleRows,
    trayOpen,
    tray.open,
    historySearch,
    doneSearch,
    navigate,
    confirmingWithdraw,
    cancelWithdraw,
    snoozeOpen,
    snoozeTarget?.kind,
    shortcutsEnabled,
    shortcutsOpen,
    savedOpen,
    acOpen,
    filterDialog,
    confirmDeleteId,
    closeFilterDialog,
    toggleRowSelect,
    runBulkAction,
    triageDisabled,
    matchSelection,
    matchCan,
  ]);

  const handleSelectView = (scope: InboxSearchScope) => {
    setAcOpen(false);
    setSavedOpen(false);
    setShortcutsOpen(false);
    setSortOpen(false);
    setSnoozeTarget(null);
    setActiveFilterId(null);
    const q = queryForTab(fullQuery);
    setQueryFromRaw(q);
    commitState({ scope, q, page: 1, sort: "newest" });
  };

  const handleSelectPreset = (presetId: string) => {
    const preset = INBOX_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setAcOpen(false);
    setSavedOpen(false);
    setShortcutsOpen(false);
    setSnoozeTarget(null);
    setActiveFilterId(null);
    const q = currentPresetId === preset.id ? "" : preset.query;
    setQueryFromRaw(q);
    commitState({ scope: preset.scope, q, page: 1 });
  };

  const listLabel = "Inbox items";

  const handleGroupChange = (group: InboxSearchGroup) => {
    if (group === state.group) return;
    setExpandedGroups(new Set());
    commitState({ group, page: 1 });
  };

  const handleSortChange = (sort: InboxSearchSort) => {
    setSortOpen(false);
    if (sort === state.sort) return;
    commitState({ sort, page: 1 });
  };

  const handleClearQuery = () => {
    setActiveFilterId(null);
    setQueryFromRaw("");
    setAcOpen(false);
    commitState({
      q: "",
      scope: state.scope === "all" ? "needs_you" : state.scope,
      page: 1,
    });
  };

  const handleOnlyLive = () => {
    const next = applyOnlyLiveQuery(fullQueryRef.current);
    setActiveFilterId(null);
    setQueryFromRaw(next);
    setAcOpen(false);
    commitState({ scope: "needs_you", q: next, page: 1 });
  };

  const toggleGroupExpand = (key: string) => {
    setExpandedGroups((prev) => {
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
    if (!isOutOfRangePage || trayOpen) return;
    commitState({ page: maxValidPage }, { replace: true });
  }, [isOutOfRangePage, maxValidPage, commitState, trayOpen]);

  const displayPage = data?.page ?? state.page;
  const rawStartIdx =
    total === 0 || items.length === 0 ? 0 : (displayPage - 1) * pageSize + 1;
  const rawEndIdx =
    total === 0 || items.length === 0
      ? 0
      : Math.min(total, (displayPage - 1) * pageSize + items.length);
  const startIdx = rawStartIdx > rawEndIdx ? rawEndIdx : rawStartIdx;
  const endIdx = rawEndIdx;
  // The input leads the URL by 180 ms. Even an empty response for the
  // committed URL isn't final while the user is composing another query.
  const isSearching =
    isTyping ||
    isPlaceholder ||
    (searchQuery.isFetching && !searchQuery.isPending);
  const memoryProposalItem = useMemoryProposalInboxItem();
  const isBusy = isSearching || searchQuery.isPending || isOutOfRangePage;
  const showSkeleton = isOutOfRangePage || (items.length === 0 && isBusy);
  const hasSettledEmpty = !isBusy && !searchQuery.isError && items.length === 0;
  const showMemoryBatch =
    state.scope === "needs_you" &&
    !historySearch &&
    (!state.q.trim() || currentPresetId === "approvals") &&
    memoryProposalItem.active;
  const memoryBatchCount = showMemoryBatch ? memoryProposalItem.count : 0;
  const canPrev = state.page > 1 && !hasSettledEmpty;
  const canNext = !isOutOfRangePage && total > 0 && data?.hasMore === true;
  const warnings = data?.parsed.warnings ?? parsedLocal.warnings;

  // The Updates total includes read rows. Only /me counts unread notices
  // across every page, excluding machine failures.
  const viewCountFor = (id: "needs_you" | "updates") => {
    if (id === "updates") return me?.inbox?.unreadUpdates;
    if (
      state.scope === id &&
      !state.q.trim() &&
      data &&
      data.scope === id &&
      !searchQuery.isPlaceholderData
    )
      return data.total + memoryProposalItem.count;
    return me?.inbox?.needsYou !== undefined
      ? me.inbox.needsYou + memoryProposalItem.count
      : memoryProposalItem.count > 0
        ? memoryProposalItem.count
        : undefined;
  };

  const allPillCount = viewCountFor("needs_you");

  const presetCountFor = (presetId: string): number | undefined => {
    const extra =
      presetId === "approvals" && !historySearch ? memoryProposalItem.count : 0;
    if (
      currentPresetId === presetId &&
      data &&
      !searchQuery.isPlaceholderData
    ) {
      return data.total + extra;
    }
    const base = presetCounts[presetId];
    return base !== undefined ? base + extra : extra > 0 ? extra : undefined;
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
  const hasSelection = matchSelection !== null || selectedIds.size > 0;
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    if (!isPhone || !bulkBarEl) {
      wrap.style.removeProperty("--oa-ib-bulk-h");
      return;
    }
    const sync = () => {
      const h = Math.ceil(bulkBarEl.getBoundingClientRect().height);
      if (h > 0) wrap.style.setProperty("--oa-ib-bulk-h", `${h}px`);
    };
    sync();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(sync);
    ro.observe(bulkBarEl);
    return () => ro.disconnect();
  }, [isPhone, bulkBarEl]);
  const keepCount = selectedIds.size - withdrawIds.length;
  const selectedAllAsks =
    selectedIds.size > 0 &&
    [...selectedIds].every((id) => {
      const it = items.find((i) => i.id === id);
      return it?.kind === "ask";
    });
  const hasActiveQuery = queryChips.length > 0 || inputText.trim().length > 0;
  const isFilterSaving = createFilter.isPending || updateFilter.isPending;
  const isCurrentDraftSaving =
    isFilterSaving &&
    filterDialog !== null &&
    savingDialogId === filterDialog.dialogId;
  const allPresetActive =
    currentPresetId === null &&
    activeSavedFilter === null &&
    state.q.trim().length === 0;
  const bulkSnoozeOpen = snoozeTarget?.kind === "bulk";
  const hasSnoozeableSelection = matchSelection
    ? matchCan.snooze
    : items.some((i) => selectedIds.has(i.id) && isSnoozeTarget(i));
  const handleSnoozeMenuKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        e.key !== "ArrowDown" &&
        e.key !== "ArrowUp" &&
        e.key !== "Home" &&
        e.key !== "End"
      ) {
        return;
      }
      const menuItems = [
        ...e.currentTarget.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]:not(:disabled)',
        ),
      ];
      if (menuItems.length === 0) return;
      e.preventDefault();
      const idx = menuItems.indexOf(
        document.activeElement as HTMLButtonElement,
      );
      const nextIdx =
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? menuItems.length - 1
            : e.key === "ArrowDown"
              ? (idx + 1 + menuItems.length) % menuItems.length
              : (idx - 1 + menuItems.length) % menuItems.length;
      menuItems[nextIdx]?.focus();
    },
    [],
  );
  const bulkSnoozeMenu =
    hasSnoozeableSelection && bulkSnoozeOpen ? (
      <div
        id={snoozeMenuId}
        role="menu"
        aria-label="Snooze duration"
        data-inbox-snooze-menu=""
        className={`oa-ib-snooze-menu${isPhone ? " oa-ib-snooze-menu-bulk" : ""}`}
        onKeyDown={handleSnoozeMenuKeyDown}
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
    ) : null;

  const shownNotice:
    | (NonNullable<typeof bulkNotice> & { busy?: boolean; refresh?: boolean })
    | null =
    matchWrite?.status === "pending"
      ? {
          kind: "info",
          match: true,
          message: matchProgress(matchWrite.count),
          busy: true,
        }
      : matchWrite?.status === "unknown"
        ? {
            kind: "error",
            match: true,
            message: matchWrite.message ?? "Status unknown.",
            busy: true,
            refresh: true,
          }
        : bulkNotice;
  const matchBannerTotal = matchSelection?.total ?? offerTotal;
  const matchBanner =
    matchBannerTotal !== null && !confirmingWithdraw ? (
      <MatchBanner
        total={matchBannerTotal}
        pageCount={selectedIds.size}
        excluded={matchSelection ? matchSelection.excluded.size : null}
        noun={matchNoun(state.q, searchScope)}
        clearRef={matchClearRef}
        onSelectAll={() => {
          interaction.current++;
          setSnoozeTarget(null);
          setBulkNotice(null);
          setMatchSelection({ total: matchBannerTotal, excluded: new Set() });
          requestAnimationFrame(() => matchClearRef.current?.focus());
        }}
        onClear={() => {
          clearSelection();
          wrapRef.current
            ?.querySelector<HTMLInputElement>("[data-inbox-select-all]")
            ?.focus();
        }}
      />
    ) : null;

  const renderInboxRow = (item: InboxSearchItem, groupedChild = false) => {
    const rowSnoozeOpen =
      snoozeTarget?.kind === "row" && snoozeTarget.itemId === item.id;
    return (
      <InboxRow
        key={item.id}
        item={item}
        groupedChild={groupedChild}
        focused={item.id === focusedRowId}
        selected={selectedIds.has(item.id)}
        selectDisabled={triageDisabled}
        snoozeMenuOpen={rowSnoozeOpen}
        snoozeMenuId={`${snoozeMenuId}-row-${item.id}`}
        snoozeFirstItemRef={(el) => {
          if (rowSnoozeOpen) snoozeFirstItemRef.current = el;
        }}
        onToggleSelect={toggleRowSelect}
        onTriage={handleRowTriage}
        onUnsnooze={handleRowUnsnooze}
        onToggleSnooze={handleToggleRowSnooze}
        onSelectSnooze={handleSelectRowSnooze}
        onOpenHref={openHref}
        onPrefetch={tray.prefetch}
        onClickProject={(label) => {
          // Project aliases and spelling variants can already match this label.
          const key = locationKey(label);
          if (parsedLocal.filters.project.some((p) => locationKey(p) === key)) {
            commitState({ q: fullQuery, page: 1 });
            return;
          }
          const nextChips = [
            ...queryChips,
            { label: formatQualifierToken("project", label), negated: false },
          ];
          setQueryChips(nextChips);
          const nextFull = composeInboxQuery(nextChips, inputText);
          commitState({ q: nextFull, page: 1 });
        }}
        rowRef={(el) => {
          if (el) rowRefs.current.set(item.id, el);
          else rowRefs.current.delete(item.id);
        }}
      />
    );
  };

  const renderPageGroups = (
    groups: readonly InboxSearchPageGroup[],
    listAriaLabel: string,
  ) => {
    type Segment =
      | { kind: "singletons"; key: string; items: InboxSearchItem[] }
      | { kind: "group"; group: InboxSearchPageGroup };
    const segments: Segment[] = [];
    for (const grp of groups) {
      if (grp.items.length === 0) continue;
      if (isSingletonPageGroup(grp)) {
        const single = grp.items[0] as InboxSearchItem;
        const prev = segments[segments.length - 1];
        if (prev && prev.kind === "singletons") {
          prev.items.push(single);
        } else {
          segments.push({
            kind: "singletons",
            key: `single:${single.id}`,
            items: [single],
          });
        }
      } else {
        segments.push({ kind: "group", group: grp });
      }
    }

    return segments.map((seg) => {
      if (seg.kind === "singletons") {
        return (
          <ul
            key={seg.key}
            className="oa-ib-list oa-ib-grp-flat-list"
            aria-label={listAriaLabel}
          >
            {seg.items.map((item) => renderInboxRow(item, false))}
          </ul>
        );
      }
      const grp = seg.group;
      const expanded = expandedGroups.has(grp.key);
      const collapsed = !expanded;
      const pageTitle = grp.artifact?.title ?? "General";
      const allAway = grp.items.every(
        (it) => it.liveBucket === "away" && rowPresence(it) === "away",
      );
      const hasAsks = grp.items.some((it) => it.kind === "ask");
      const allAsks = grp.items.every((it) => it.kind === "ask");
      const loadedCount = grp.items.length;
      const totalInGroup = Math.max(grp.totalInGroup, loadedCount);
      const isPartialGroup = totalInGroup > loadedCount;
      const loadedNoun = loadedCount === 1 ? "item" : "items";
      const grpSelectedCount = grp.items.filter((it) =>
        selectedIds.has(it.id),
      ).length;
      const grpAllSelected =
        loadedCount > 0 && grpSelectedCount === loadedCount;
      const grpSomeSelected =
        grpSelectedCount > 0 && grpSelectedCount < loadedCount;
      const grpSnoozeOpen =
        snoozeTarget?.kind === "group" && snoozeTarget.groupKey === grp.key;
      const grpSnoozeMenuId = `${snoozeMenuId}-grp-${grp.key}`;
      const grpItemIds = grp.items.map((it) => it.id);
      const firstItem = grp.items[0];
      const firstActorName = firstItem?.actor
        ? askerLabel(firstItem.actor)
        : null;
      const firstHarnessLabel = firstItem?.agentHarness
        ? harnessDisplayName(firstItem.agentHarness)
        : null;
      const firstAgentLabel = firstActorName
        ? `${firstActorName}${firstHarnessLabel ? ` (${firstHarnessLabel})` : ""}`
        : null;
      const firstAge = agoText(firstItem?.createdAt ?? grp.latestAt);
      const stateHint = expanded ? "expanded" : "collapsed";
      const groupSubtitle = [firstAgentLabel, firstAge, stateHint]
        .filter(Boolean)
        .join(" · ");
      const partialActionTitle = isPartialGroup
        ? `Applies to the ${loadedCount} of ${totalInGroup} items loaded on this page`
        : undefined;
      return (
        <section
          key={grp.key}
          data-inbox-page-group={grp.key}
          data-collapsed={collapsed ? "true" : undefined}
          className="oa-ib-grp"
          aria-label={pageTitle}
        >
          <div
            className={`oa-ib-grp-head${grpSnoozeOpen ? " snooze-open" : ""}`}
          >
            <TriCheckbox
              checked={grpAllSelected}
              indeterminate={grpSomeSelected}
              disabled={triageDisabled}
              ariaLabel={
                isPartialGroup
                  ? `Select ${loadedCount} loaded ${loadedNoun} in ${pageTitle}`
                  : `Select all items in ${pageTitle}`
              }
              dataAttr={{ "data-inbox-group-checkbox": grp.key }}
              onChange={() => togglePageGroupSelect(grp.items)}
            />
            <div className="oa-ib-grp-main">
              <div className="oa-ib-grp-title-line">
                <button
                  type="button"
                  aria-expanded={expanded}
                  className="oa-ib-grp-toggle"
                  onClick={() => toggleGroupExpand(grp.key)}
                >
                  <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
                  <FileText
                    size={14}
                    aria-hidden="true"
                    className="flex-none text-[var(--oa-accent-fg)]"
                  />
                  <span className="oa-ib-grp-title">{pageTitle}</span>
                </button>
                <span
                  className={`oa-ib-pill ${hasAsks ? "oa-ib-pill-acc" : "oa-ib-pill-muted"}`}
                  title={
                    isPartialGroup
                      ? `Showing ${loadedCount} of ${totalInGroup} items on this page`
                      : undefined
                  }
                >
                  {isPartialGroup
                    ? `${loadedCount} of ${totalInGroup} items`
                    : `${totalInGroup} ${totalInGroup === 1 ? "item" : "items"}`}
                </span>
                {grp.folder && (
                  <span className="oa-ib-pill oa-ib-pill-muted">
                    {grp.folder.name}
                  </span>
                )}
                {allAway && splitMeta?.enabled && (
                  <span className="oa-ib-pill oa-ib-pill-muted">
                    Away (&gt;{splitMeta.staleDays}d)
                  </span>
                )}
              </div>
              <div
                className="oa-ib-grp-sub"
                data-inbox-group-subtitle={grp.key}
              >
                {groupSubtitle}
              </div>
            </div>
            <div className="oa-ib-grp-actions">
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
              {grp.items.some(isSnoozeTarget) && (
                <div className="oa-ib-snooze-wrap" data-inbox-snooze-wrap="">
                  <button
                    type="button"
                    data-inbox-group-snooze={grp.key}
                    className="oa-ib-btn oa-ib-btn-xs"
                    disabled={triageDisabled}
                    aria-haspopup="menu"
                    aria-expanded={grpSnoozeOpen}
                    aria-controls={grpSnoozeOpen ? grpSnoozeMenuId : undefined}
                    aria-label={
                      isPartialGroup
                        ? `Snooze ${loadedCount} loaded ${loadedNoun} in ${pageTitle}`
                        : `Snooze all in ${pageTitle}`
                    }
                    title={partialActionTitle}
                    onClick={() => handleToggleGroupSnooze(grp.key, grp.items)}
                  >
                    {isPartialGroup
                      ? `Snooze ${loadedCount} shown`
                      : "Snooze all"}
                  </button>
                  {grpSnoozeOpen && (
                    <div
                      id={grpSnoozeMenuId}
                      role="menu"
                      aria-label="Snooze duration"
                      data-inbox-snooze-menu=""
                      className="oa-ib-snooze-menu oa-ib-snooze-menu-right"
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
                          onClick={() =>
                            runBulkAction("snooze", opt.value, grpItemIds)
                          }
                        >
                          <span>{opt.label}</span>
                          <span className="oa-ib-snooze-sub">{opt.detail}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {!historySearch && !doneSearch && !allAsks && (
                <button
                  type="button"
                  data-inbox-group-done={grp.key}
                  className="oa-ib-btn oa-ib-btn-xs"
                  disabled={triageDisabled}
                  aria-label={
                    isPartialGroup
                      ? `Mark ${loadedCount} loaded ${loadedNoun} done in ${pageTitle}`
                      : `Done all in ${pageTitle}`
                  }
                  title={partialActionTitle}
                  onClick={() => runBulkAction("done", undefined, grpItemIds)}
                >
                  {isPartialGroup ? `Done ${loadedCount} shown` : "Done all"}
                </button>
              )}
            </div>
          </div>
          {expanded && (
            <ul className="oa-ib-list">
              {grp.items.map((item) => renderInboxRow(item, true))}
            </ul>
          )}
        </section>
      );
    });
  };

  // #4515: on phones Saved filters joins the title row; on desktop it sits
  // at the right of the tab bar.
  const savedFiltersControl = (
    <div className="oa-ib-saved-wrap" ref={savedWrapRef}>
      <button
        ref={savedTriggerRef}
        type="button"
        className="oa-ib-saved-trigger"
        data-inbox-saved-trigger=""
        aria-expanded={savedOpen}
        aria-controls={savedOpen ? savedPopoverId : undefined}
        onClick={() => {
          setAcOpen(false);
          setShortcutsOpen(false);
          setSnoozeTarget(null);
          setSavedOpen((open) => {
            if (open) {
              filterDraftSeqRef.current += 1;
              deleteReqSeqRef.current += 1;
              pendingFocusRestoreRef.current = null;
              setFilterDialog(null);
              setFilterError(null);
              setConfirmDeleteId(null);
            }
            return !open;
          });
        }}
      >
        <Bookmark size={12} aria-hidden="true" />
        <span className="oa-ib-mob-sr">Saved filters</span>
        {savedFiltersQuery.data && (
          <span
            className={`oa-ib-tab-badge${savedFilters.length === 0 ? " oa-ib-mob-hide" : ""}`}
            data-inbox-saved-count=""
          >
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
                          onClick={handleCancelDeleteConfirm}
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
                          pinned ? "Unpin from preset bar" : "Pin to preset bar"
                        }
                        onClick={() => togglePinFilter(f.id)}
                      >
                        {pinned ? "★" : "☆"}
                      </button>
                      <button
                        ref={(el) => {
                          if (el) editFilterBtnRefs.current.set(f.id, el);
                          else editFilterBtnRefs.current.delete(f.id);
                        }}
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
                        onClick={() => handleOpenDeleteConfirm(f.id)}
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
                    closeFilterDialog(true);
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
                  disabled={isCurrentDraftSaving}
                  value={filterName}
                  onChange={(e) => {
                    filterDraftSeqRef.current += 1;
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
                  disabled={isCurrentDraftSaving}
                  value={filterQuery}
                  onChange={(e) => {
                    filterDraftSeqRef.current += 1;
                    setFilterQuery(e.currentTarget.value);
                    if (filterError) setFilterError(null);
                  }}
                />
                <label className="oa-ib-saved-pin-check">
                  <input
                    type="checkbox"
                    data-inbox-save-pin=""
                    disabled={isCurrentDraftSaving}
                    checked={filterPin}
                    onChange={(e) => {
                      filterDraftSeqRef.current += 1;
                      setFilterPin(e.currentTarget.checked);
                    }}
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
                    disabled={isCurrentDraftSaving}
                    onClick={() => closeFilterDialog(true)}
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
                ref={openSaveFormBtnRef}
                type="button"
                className="oa-ib-saved-new-btn"
                data-inbox-open-save-form=""
                onClick={() => openCreateFilter("open-save-form")}
              >
                + Save current filter
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div
      ref={wrapRef}
      className={`oa-ib-wrap${hasSelection ? " has-selection" : ""}`}
      data-inbox-page=""
      data-inbox-search-v2=""
    >
      {tray.target ? (
        <InboxTray
          target={tray.target}
          rows={visibleRows}
          ready={!!data && !isPlaceholder}
          onAnswer={stage}
          notice={notice}
        />
      ) : (
        notice
      )}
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
              aria-label="Group: Date"
              aria-pressed={state.group === "date"}
              className={state.group === "date" ? "active" : undefined}
              onClick={() => handleGroupChange("date")}
            >
              <span>
                <span className="oa-ib-mob-hide">Group: </span>
                Date
              </span>
            </button>
            <button
              type="button"
              data-inbox-group="page"
              aria-label="Group: Page"
              aria-pressed={state.group === "page"}
              className={state.group === "page" ? "active" : undefined}
              onClick={() => handleGroupChange("page")}
            >
              <span>
                <span className="oa-ib-mob-hide">Group: </span>
                Page
              </span>
            </button>
          </div>

          <div className="oa-ib-sort-wrap" ref={sortWrapRef}>
            <button
              type="button"
              className={`oa-ib-sort-trigger${state.sort !== "newest" ? " accent" : ""}`}
              data-inbox-sort-trigger=""
              aria-haspopup="listbox"
              aria-expanded={sortOpen}
              aria-label={`Sort: ${sortLabel(state.sort)}`}
              onClick={() => {
                setAcOpen(false);
                setSavedOpen(false);
                setShortcutsOpen(false);
                setSnoozeTarget(null);
                setSortOpen((o) => !o);
              }}
            >
              <ArrowDownUp size={13} aria-hidden="true" />
              <span className="oa-ib-sort-label oa-ib-mob-hide">
                Sort: {sortLabel(state.sort)}
              </span>
              <span className="oa-ib-sort-label oa-ib-mob-only">
                {sortShortLabel(state.sort)}
              </span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
            {sortOpen && (
              <div
                role="listbox"
                aria-label="Sort order"
                data-inbox-sort-menu=""
                className="oa-ib-sort-menu"
              >
                {SORT_OPTIONS.map((opt) => {
                  const active = state.sort === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-inbox-sort-option={opt.value}
                      className={`oa-ib-sort-item${active ? " active" : ""}`}
                      onClick={() => handleSortChange(opt.value)}
                    >
                      <span className="oa-ib-sort-check">
                        {active ? "✓" : ""}
                      </span>
                      <span className="oa-ib-sort-opt-body">
                        <span className="oa-ib-sort-opt-label">
                          {opt.label}
                          {opt.isDefault && (
                            <span className="oa-ib-sort-default-badge">
                              Default
                            </span>
                          )}
                        </span>
                        <span className="oa-ib-sort-opt-sub">
                          {opt.sublabel}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {isPhone && savedFiltersControl}

          {shortcutsEnabled && (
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
                  setSnoozeTarget(null);
                  setSortOpen(false);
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
          )}
        </div>
      </div>

      {/* Row 2: Hairline TabStrip (Needs you / Updates) + Saved Filters Popover */}
      <InboxTabBar
        scope={state.scope}
        needsYouCount={viewCountFor("needs_you")}
        updatesCount={viewCountFor("updates")}
        allInbox={searchScope === "all"}
        onSelect={handleSelectView}
      >
        {isPhone ? null : savedFiltersControl}
      </InboxTabBar>

      {/* Row 3: Distinct Flat Filter Bar with Funnel Icon, Contextual Save & Autocomplete */}
      <div className="oa-ib-filter-zone" ref={searchWrapRef}>
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: clicking bar wrapper focuses the inner combobox input */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: click delegates focus to inner input */}
        <div
          className="oa-ib-filter-bar"
          data-searching={isSearching || undefined}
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
          {queryChips.length > 0 && (
            <span className="oa-ib-tok-inline" data-inbox-token-strip="">
              {(() => {
                const seen = new Map<string, number>();
                return queryChips.map((chip, i) => {
                  const count = (seen.get(chip.label) ?? 0) + 1;
                  seen.set(chip.label, count);
                  return (
                    <span
                      key={`${chip.label}#${count}`}
                      data-inbox-token={chip.label}
                      className={`oa-ib-tok${chip.negated ? " neg" : ""}`}
                    >
                      <span className="oa-ib-tok-text">{chip.label}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${chip.label}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemoveChip(i);
                          searchInputRef.current?.focus();
                        }}
                      >
                        ×
                      </button>
                    </span>
                  );
                });
              })()}
            </span>
          )}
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
            value={inputText}
            placeholder={
              historySearch
                ? "Refine search"
                : queryChips.length > 0
                  ? "Add filter or search…"
                  : "Search Inbox"
            }
            onFocus={(e) => {
              setSavedOpen(false);
              setShortcutsOpen(false);
              setSnoozeTarget(null);
              setCursorPos(e.currentTarget.selectionStart ?? inputText.length);
              setAcOpen(true);
            }}
            onBlur={(e) => {
              const leavingWrap =
                !e.relatedTarget ||
                !(e.relatedTarget instanceof Node) ||
                !searchWrapRef.current?.contains(e.relatedTarget);
              if (leavingWrap) {
                setAcOpen(false);
              }
              const promoted = promoteCompletedQualifiers(
                queryChipsRef.current,
                inputTextRef.current,
                "all",
              );
              if (
                promoted.promoted ||
                promoted.freeText !== inputTextRef.current
              ) {
                const nextFull = composeInboxQuery(
                  promoted.chips,
                  promoted.freeText,
                );
                queryChipsRef.current = promoted.chips;
                inputTextRef.current = promoted.freeText;
                fullQueryRef.current = nextFull;
                setQueryChips(promoted.chips);
                setInputText(promoted.freeText);
                setCursorPos(promoted.freeText.length);
              }
            }}
            onChange={(e) => {
              const val = e.currentTarget.value;
              setActiveFilterId(null);
              const promoted = promoteCompletedQualifiers(
                queryChipsRef.current,
                val,
                "trailing-space",
              );
              if (promoted.promoted) {
                const nextFull = composeInboxQuery(
                  promoted.chips,
                  promoted.freeText,
                );
                queryChipsRef.current = promoted.chips;
                inputTextRef.current = promoted.freeText;
                fullQueryRef.current = nextFull;
                setQueryChips(promoted.chips);
                setInputText(promoted.freeText);
                setCursorPos(promoted.freeText.length);
                setAcOpen(true);
                commitState({ q: nextFull, page: 1 }, { replace: true });
                return;
              }
              inputTextRef.current = val;
              fullQueryRef.current = composeInboxQuery(
                queryChipsRef.current,
                val,
              );
              setInputText(val);
              setCursorPos(e.currentTarget.selectionStart ?? val.length);
              setAcOpen(true);
            }}
            onClick={(e) => {
              e.stopPropagation();
              setCursorPos(e.currentTarget.selectionStart ?? inputText.length);
            }}
            onKeyUp={(e) => {
              if (
                e.key === "ArrowLeft" ||
                e.key === "ArrowRight" ||
                e.key === "Home" ||
                e.key === "End"
              ) {
                setCursorPos(
                  e.currentTarget.selectionStart ?? inputText.length,
                );
              }
            }}
            onKeyDown={handleInputKeyDown}
          />
          <div className="oa-ib-filter-actions">
            {isSearching && (
              <span
                data-inbox-search-spinner=""
                className="oa-ib-search-spinner"
                aria-hidden="true"
              />
            )}
            {!hasActiveQuery ? (
              shortcutsEnabled && (
                <span className="oa-ib-kbd oa-ib-mob-hide" aria-hidden="true">
                  /
                </span>
              )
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
                  ref={saveQueryBtnRef}
                  type="button"
                  data-inbox-save-query=""
                  className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-primary"
                  title="Save current filter"
                  onClick={(e) => {
                    e.stopPropagation();
                    openCreateFilter("save-query");
                  }}
                >
                  Save filter
                </button>
              </>
            )}
          </div>
        </div>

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
                      : activeFacetKind === "project"
                        ? "Live Projects"
                        : "Live Facets (Agents · Pages · Folders)"}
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
        {state.scope !== "updates" && (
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
        )}

        {presets.map((preset) => {
          const active = currentPresetId === preset.id;
          const cnt =
            state.scope === "updates" ? undefined : presetCountFor(preset.id);
          const muted = !active && cnt === 0;
          return (
            <button
              key={preset.id}
              type="button"
              data-inbox-preset={preset.id}
              aria-pressed={active}
              title={
                preset.id === "approvals"
                  ? "High-stakes asks authorizing a deploy, delete, share, public change, or prod rollout"
                  : undefined
              }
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

      {shownNotice && (
        <NoticeSlot pin={isPhone && !!shownNotice.match}>
          <div
            ref={bulkBanner}
            role={shownNotice.kind === "error" ? "alert" : "status"}
            data-inbox-bulk-error={
              shownNotice.kind === "error" ? "" : undefined
            }
            data-inbox-bulk-notice={shownNotice.kind}
            className={`oa-ib-bulk-banner ${shownNotice.kind}`}
            data-withdrawal={shownNotice.withdrawal}
          >
            {shownNotice.withdrawal === "pending" && (
              <Clock size={12} aria-hidden="true" />
            )}
            <span>{shownNotice.message}</span>
            {shownNotice.onUndo && (
              <button
                type="button"
                className="oa-ib-btn oa-ib-btn-xs"
                onClick={() => {
                  shownNotice.onUndo?.();
                  setBulkNotice(null);
                }}
              >
                {shownNotice.undoLabel ?? "Undo"}
              </button>
            )}
            {shownNotice.onSelectAgain && (
              <button
                type="button"
                className="oa-ib-btn oa-ib-btn-xs"
                disabled={triageDisabled || reselect !== null}
                onClick={shownNotice.onSelectAgain}
              >
                Select all again
              </button>
            )}
            {shownNotice.refresh && (
              <button
                type="button"
                className="oa-ib-btn oa-ib-btn-xs"
                onClick={refreshAfterUnknown}
              >
                Refresh Inbox
              </button>
            )}
            {shownNotice.withdrawal !== "pending" && !shownNotice.busy && (
              <div className="oa-ib-bulk-banner-actions">
                {shownNotice.retryIds && (
                  <button
                    type="button"
                    className="oa-ib-btn oa-ib-btn-xs"
                    disabled={triageDisabled}
                    onClick={() => {
                      const ids = withdrawIds.filter((id) =>
                        shownNotice.retryIds?.includes(id),
                      );
                      setBulkNotice(null);
                      setSelectedIds(new Set(ids));
                      if (ids.length) setConfirmKey(JSON.stringify([ids, ids]));
                    }}
                  >
                    Retry
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Dismiss"
                  className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost"
                  onClick={() => setBulkNotice(null)}
                >
                  {shownNotice.withdrawal ? (
                    <X size={14} aria-hidden="true" />
                  ) : (
                    "Dismiss"
                  )}
                </button>
              </div>
            )}
          </div>
        </NoticeSlot>
      )}

      {/* Row 5: Single Clean List Container */}
      <div
        className="oa-ib-list-box"
        data-inbox-scope={searchScope}
        data-history={historySearch || undefined}
      >
        {/* Integrated List Toolbar (swaps in-place for bulk triage) */}
        <div
          className={`oa-ib-list-toolbar${showSkeleton || hasSettledEmpty ? " oa-ib-list-head" : ""}${hasSelection ? " bulk-active" : ""}`}
          data-inbox-triage-bar=""
        >
          <div className="oa-ib-toolbar-left" data-inbox-summary="">
            <div className="oa-ib-select-all">
              {showSkeleton ? (
                <span
                  className="oa-ib-sk-check oa-ib-shimmer"
                  aria-hidden="true"
                />
              ) : (
                <TriCheckbox
                  checked={
                    matchSelection
                      ? matchSelection.excluded.size === 0
                      : allVisibleSelected
                  }
                  indeterminate={
                    matchSelection
                      ? matchSelection.excluded.size > 0
                      : someVisibleSelected
                  }
                  disabled={visibleRowIds.length === 0 || triageDisabled}
                  ariaLabel="Select all visible items"
                  dataAttr={{ "data-inbox-select-all": "" }}
                  onChange={toggleSelectAll}
                />
              )}
              {hasSelection ? (
                <span className="oa-ib-mob-select-lbl">
                  {allVisibleSelected ? "All visible selected" : "Select all"}
                </span>
              ) : showSkeleton ? (
                <span>
                  {isSearching ? "Searching inbox..." : "Loading inbox..."}
                </span>
              ) : isSearching ? (
                <span role="status">Updating results...</span>
              ) : historySearch && searchQuery.isError ? (
                <span>Search unavailable</span>
              ) : hasSettledEmpty ? (
                <span>
                  {showMemoryBatch
                    ? `${memoryBatchCount} waiting`
                    : state.q.trim() || state.scope !== "needs_you"
                      ? "0 results"
                      : "0 waiting"}
                </span>
              ) : historySearch ||
                (state.scope === "updates" && !canPrev && !canNext) ? (
                <span>
                  {total} {total === 1 ? "result" : "results"}
                </span>
              ) : total === 0 ? (
                <span>{showMemoryBatch ? "1 waiting" : "0 items"}</span>
              ) : (
                <span>
                  Showing {startIdx}-{endIdx} of {total}
                  {showMemoryBatch && " · 1 private memory batch"}
                  {state.sort !== "newest" &&
                    ` · sorted by ${sortLabel(state.sort)}`}
                  {splitMeta?.enabled && (
                    <span className="oa-ib-mob-hide">
                      {` · ${splitMeta.liveCount} in main list, ${splitMeta.awayCount} in drawer`}
                    </span>
                  )}
                </span>
              )}
            </div>

            {confirmingWithdraw && (
              <div
                ref={setBulkBarEl}
                className="oa-ib-bulk-bar oa-ib-confirm"
                role="toolbar"
                aria-label="Bulk triage actions"
                data-inbox-bulk-bar=""
              >
                <div className="oa-ib-confirm-copy">
                  <strong id={questionId}>
                    Withdraw {askCount(withdrawIds.length)}?
                  </strong>
                  <span id={impactId}>
                    {keepCount > 0 &&
                      `${keepCount} ${keepCount === 1 ? "item stays" : "items stay"} selected. `}
                    This can’t be undone.
                  </span>
                </div>
                <div className="oa-ib-confirm-actions">
                  <button
                    type="button"
                    className="oa-ib-btn oa-ib-btn-xs oa-ib-confirm-danger"
                    data-inbox-bulk-confirm=""
                    aria-describedby={`${questionId} ${impactId}`}
                    onClick={() =>
                      runBulkAction("withdraw", undefined, withdrawIds)
                    }
                  >
                    Withdraw
                  </button>
                  <button
                    ref={cancelButton}
                    type="button"
                    className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost"
                    onClick={cancelWithdraw}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
            {hasSelection && !confirmingWithdraw && (
              <div
                ref={setBulkBarEl}
                className="oa-ib-bulk-bar"
                role="toolbar"
                aria-label="Bulk triage actions"
                data-inbox-bulk-bar=""
              >
                <strong className="oa-ib-bulk-cnt" data-inbox-bulk-count="">
                  {matchSelection
                    ? `${matchSelection.excluded.size === 0 ? "All " : ""}${(matchSelection.total - matchSelection.excluded.size).toLocaleString("en-US")}`
                    : selectedIds.size.toLocaleString("en-US")}{" "}
                  selected
                </strong>
                <div className="oa-ib-bulk-strip" data-inbox-bulk-strip="">
                  {(matchSelection
                    ? matchCan.done
                    : !historySearch && !doneSearch && !selectedAllAsks) && (
                    <button
                      type="button"
                      data-inbox-bulk-done=""
                      className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-primary"
                      disabled={triageDisabled}
                      onClick={() => runBulkAction("done")}
                    >
                      <Check
                        size={12}
                        className="oa-ib-mob-hide"
                        aria-hidden="true"
                      />
                      <span>Done</span>
                    </button>
                  )}
                  {!historySearch && doneSearch && (
                    <button
                      type="button"
                      data-inbox-bulk-unread=""
                      className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-primary"
                      disabled={triageDisabled}
                      onClick={() => runBulkAction("unread")}
                    >
                      Mark unread
                    </button>
                  )}
                  {!historySearch && !doneSearch && (
                    <button
                      type="button"
                      data-inbox-bulk-read=""
                      className="oa-ib-btn oa-ib-btn-xs"
                      disabled={triageDisabled}
                      onClick={() => runBulkAction("read")}
                    >
                      Mark read
                    </button>
                  )}
                  {hasSnoozeableSelection && (
                    <div
                      className="oa-ib-snooze-wrap"
                      data-inbox-snooze-wrap=""
                    >
                      <button
                        ref={bulkSnoozeBtnRef}
                        type="button"
                        data-inbox-bulk-snooze=""
                        aria-label="Snooze"
                        title="Snooze"
                        className="oa-ib-btn oa-ib-btn-xs oa-ib-bulk-icon"
                        aria-haspopup="menu"
                        aria-expanded={bulkSnoozeOpen}
                        aria-controls={
                          bulkSnoozeOpen ? snoozeMenuId : undefined
                        }
                        disabled={triageDisabled}
                        onClick={() => {
                          if (triageDisabled) return;
                          setSnoozeTarget((curr) => {
                            if (curr?.kind === "bulk") return null;
                            requestAnimationFrame(() =>
                              snoozeFirstItemRef.current?.focus(),
                            );
                            return { kind: "bulk" };
                          });
                        }}
                      >
                        <Clock size={isPhone ? 16 : 12} aria-hidden="true" />
                        <span className="oa-ib-mob-sr">Snooze</span>
                      </button>
                      {!isPhone && bulkSnoozeMenu}
                    </div>
                  )}
                  {!historySearch && !matchSelection && (
                    <button
                      type="button"
                      data-inbox-bulk-mute=""
                      aria-label="Mute source"
                      title="Mute source"
                      className="oa-ib-btn oa-ib-btn-xs oa-ib-bulk-icon"
                      disabled={triageDisabled}
                      onClick={() => runBulkAction("mute_source")}
                    >
                      <BellOff size={isPhone ? 16 : 12} aria-hidden="true" />
                      <span className="oa-ib-mob-sr">Mute source</span>
                    </button>
                  )}
                  {withdrawIds.length > 0 && (
                    <button
                      ref={withdrawButton}
                      type="button"
                      data-inbox-bulk-withdraw=""
                      aria-label="Withdraw selected asks"
                      className="oa-ib-btn oa-ib-btn-xs"
                      disabled={triageDisabled}
                      onClick={() => {
                        setSnoozeTarget(null);
                        setBulkNotice(null);
                        setConfirmKey(withdrawKey);
                      }}
                    >
                      Withdraw
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  data-inbox-bulk-clear=""
                  aria-label="Clear selection"
                  title="Clear selection"
                  className="oa-ib-btn oa-ib-btn-xs oa-ib-btn-ghost oa-ib-bulk-icon oa-ib-bulk-clear"
                  disabled={triageDisabled}
                  onClick={() => clearSelection()}
                >
                  <X size={16} className="oa-ib-mob-only" aria-hidden="true" />
                  <span className="oa-ib-mob-sr">Clear</span>
                </button>
                {isPhone && bulkSnoozeMenu}
                {isPhone && matchBanner}
              </div>
            )}
          </div>

          <div
            className="oa-ib-toolbar-right"
            hidden={hasSelection && !canNext && !canPrev}
          >
            {searchScope === "all" ? (
              <span className="oa-ib-all-scope">All Inbox</span>
            ) : showSkeleton ? (
              <span>{state.group === "page" ? "Page" : "Date"} · All</span>
            ) : hasSettledEmpty ? (
              showMemoryBatch ? (
                <span>Private</span>
              ) : (
                <span>Settled</span>
              )
            ) : isSearching && !canPrev && !canNext ? (
              <span className="oa-ib-search-label">Searching…</span>
            ) : state.scope === "updates" && !canPrev && !canNext ? (
              <strong>Updates</strong>
            ) : (
              <nav className="oa-ib-pager" aria-label="Pagination controls">
                <span className="oa-ib-mono" data-inbox-page-label="">
                  {total === 0 || startIdx === 0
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
            )}
          </div>
          {isSearching && (
            <div className="oa-ib-refine-bar" aria-hidden="true" />
          )}
        </div>
        {!isPhone && matchBanner}

        {/* Results Stream inside Single Flat Box */}
        <div
          className="oa-ib-stream-host"
          data-inbox-stream=""
          aria-busy={isBusy || undefined}
        >
          {searchQuery.isError && !isTyping ? (
            <div role="alert" data-inbox-error="" className="oa-ib-state-body">
              {historySearch ? (
                <>
                  <h3>Couldn’t load results</h3>
                  <p>Your search is still here.</p>
                </>
              ) : (
                <p>Couldn't load Inbox.</p>
              )}
              <button
                type="button"
                className="oa-ib-btn oa-ib-btn-xs"
                onClick={() => void searchQuery.refetch()}
              >
                {historySearch ? "Retry" : "Try again"}
              </button>
            </div>
          ) : showSkeleton ? (
            <InboxSkeleton phone={isPhone} />
          ) : hasSettledEmpty && !showMemoryBatch ? (
            <InboxEmpty
              query={state.q.trim()}
              scope={state.scope}
              historySearch={historySearch}
              onClear={handleClearQuery}
            />
          ) : (
            <>
              {showMemoryBatch && (
                <MemoryProposalInboxCard item={memoryProposalItem} />
              )}
              {state.group === "page"
                ? renderPageGroups(livePageGroups, listLabel)
                : liveItems.length > 0 && (
                    <ul
                      className="oa-ib-list"
                      aria-label={listLabel}
                      data-inbox-live-list=""
                    >
                      {liveItems.map((item) => renderInboxRow(item, false))}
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
                      {state.group === "page" ? (
                        renderPageGroups(
                          awayPageGroups,
                          "Away or stale agent items",
                        )
                      ) : (
                        <ul
                          className="oa-ib-list"
                          aria-label="Away or stale agent items"
                        >
                          {awayItems.map((item) => renderInboxRow(item, false))}
                        </ul>
                      )}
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
        !showSkeleton &&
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

      <StickyTopBar
        title={(compact) => {
          const isAll = searchScope === "all";
          const isNeeds = !isAll && state.scope === "needs_you";
          const scopeLabel = isAll
            ? "All Inbox"
            : isNeeds
              ? "Needs you"
              : "Updates";
          const count = isAll
            ? data?.total
            : viewCountFor(isNeeds ? "needs_you" : "updates");
          const pillText = compact
            ? count !== undefined
              ? String(count)
              : null
            : count !== undefined
              ? `${scopeLabel} · ${count}`
              : scopeLabel;
          return (
            <span className="oa-sticky-title-group">
              <span className="oa-sticky-title">Inbox</span>
              {pillText && (
                <span
                  className={`oa-status-pill${isNeeds ? " accent" : ""}`}
                  data-sticky-inbox-pill=""
                >
                  {pillText}
                </span>
              )}
            </span>
          );
        }}
        controls={(compact) => {
          const sortMenu = (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={`libv2-btn${state.sort !== "newest" ? " libv2-btn-accent-soft" : ""}`}
                  data-sticky-inbox-sort=""
                  aria-label={`Sort: ${sortLabel(state.sort)}`}
                >
                  <span>
                    {compact
                      ? sortShortLabel(state.sort)
                      : `Sort: ${sortShortLabel(state.sort)}`}
                  </span>
                  <span aria-hidden="true" className="text-[10px] opacity-75">
                    ▾
                  </span>
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {SORT_OPTIONS.map((opt) => (
                  <DropdownMenuItem
                    key={opt.value}
                    data-sticky-inbox-sort-option={opt.value}
                    onSelect={() => handleSortChange(opt.value)}
                  >
                    <span className="flex w-full items-center justify-between gap-4">
                      <span>{opt.label}</span>
                      {state.sort === opt.value && (
                        <span aria-hidden="true">✓</span>
                      )}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          );
          if (compact) return sortMenu;
          return (
            <>
              {/* biome-ignore lint/a11y/useSemanticElements: segmented toggle button group */}
              <div
                className="libv2-seg"
                role="group"
                aria-label="Group by"
                data-sticky-inbox-group=""
              >
                <button
                  type="button"
                  className="libv2-seg-btn"
                  aria-pressed={state.group === "date"}
                  onClick={() => handleGroupChange("date")}
                >
                  Date
                </button>
                <button
                  type="button"
                  className="libv2-seg-btn"
                  aria-pressed={state.group === "page"}
                  onClick={() => handleGroupChange("page")}
                >
                  Page
                </button>
              </div>
              {sortMenu}
            </>
          );
        }}
      />
    </div>
  );
}
