import {
  AI_BYOK_FLAG,
  AI_CONNECTORS_FLAG,
  AI_FRONTIER_MODELS_FLAG,
  type AiModelCreditFamily,
  type ArtifactAgent,
  collectLibraryMultiWordCandidates,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_AGENT_NAME,
  HOSTED_AI_ASK_PROMPT_MAX,
  hostedAiModelIdOf,
  LIBRARY_PICTURES_MAX,
  type LibraryApprovalDecision,
  type LibraryAudience,
  type LibraryConnectorApproval,
  type LibraryDraftFormat,
  type LibrarySource,
  type LibraryThread,
  type LibraryThreadEntry,
  type LibraryThreadSend,
  type LibraryThreadSentTo,
  type LibraryThreadTarget,
  libraryAtomicBackspace,
  viewerPath,
} from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import {
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  Bot,
  Check,
  ChevronsUpDown,
  CircleAlert,
  CircleHelp,
  Clock,
  FileText,
  Folder,
  Lock,
  Pencil,
  Presentation,
  Search,
  Square,
  X,
} from "lucide-react";
import { Dialog } from "radix-ui";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { HostedAiModelBadge, HostedAiModelPicker } from "../../ai/HostedAiBits";
import { TurnCreditNotice } from "../../ai/TurnCreditNotice";
import {
  aiQk,
  getHostedAiModelOption,
  modelWeightOf,
  useAssistantDefaultModel,
} from "../../api/ai";
import { useEffectiveAssistantIdentity } from "../../api/assistantIdentity";
import { byokComposerCueText } from "../../api/byok";
import { ApiClientError } from "../../api/client";
import { errorCopy } from "../../api/errorCopy";
import {
  useForgetLibraryAvailability,
  useLibraryAudience,
  useLibraryAvailability,
} from "../../api/libraryAssistant";
import {
  decideThreadApproval,
  discardThreadDraft,
  earlierThread,
  isThreadDeniedError,
  libraryPictureUrl,
  libraryThreadQk,
  libraryThreadScopeQk,
  promoteThread,
  readThreadUpTo,
  requestLibraryPictureUpload,
  sendThreadMessage,
  stopThread,
  THREAD_SEND_TIMEOUT_MS,
  THREAD_STALL_TIMEOUT_MS,
  threadBusy,
  useLibraryThread,
} from "../../api/libraryThread";
import {
  clearAllLibraryThreadCaches,
  currentLibraryThreadCacheGeneration,
  libraryThreadCacheScope,
} from "../../api/libraryThreadCache";
import { mentionCreditLabel, useTurnCredits } from "../../api/personalCredits";
import { useBusAgents, useBusRoles } from "../../api/queries";
import { useFlag } from "../../api/useFlag";
import { useMe } from "../../auth/useMe";
import { canUseBus } from "../../bus/access";
import { ConnectorRecovery } from "../../connectors/Thread";
import { isExternalFileDrag } from "../../upload/fileDrag";
import { MentionMenu } from "../../viewer/comments/asks";
import { Markdown } from "../../viewer/comments/Markdown";
import { WhoIsNotified } from "../../viewer/comments/notifyMenu";
import {
  AttachButton,
  type Attached,
  AttachedThumbs,
  filesOf,
  PictureNotes,
  UploadStatus,
  usePictureAttachments,
} from "../../viewer/comments/pictures/drawer";
import { PictureThumbs } from "../../viewer/comments/pictures/view";
import { LIBRARY_PICTURE_WORDS } from "../../viewer/comments/pictures/words";
import { syncViewportVar } from "../../viewer/comments/viewport";
import { AppLink } from "../AppLink";
import {
  AssistantMark,
  AUDIENCE_WORDS,
  type LibraryDestination,
  useColumn,
  useKeyboardRoom,
} from "./LibraryAssistant";
import { LibraryConnectorApprovalCard } from "./LibraryConnectorApprovalCard";
import { DraftBody, FORMAT_LABEL } from "./LibraryDraftPreview";
import { LibraryMentionMirror } from "./LibraryMentionMirror";
import {
  buildEffectiveMentionPool,
  buildLibraryMentionPool,
  type DismissedLibraryMention,
  formatInlineMention,
  insertInlineMention,
  type LibrarySelRange,
  libraryMentionToken,
  matchLibraryMentionPool,
  mentionExclusionToken,
  pruneReplyScopes,
  recipientExclusionToken,
  replaceLibraryMentionToken,
  resolveComposerRecipients,
  shiftDismissedMentions,
} from "./libraryRecipients";
import { useComposerAutoGrow } from "./useComposerAutoGrow";
import "./libraryAssistant.css";
import "./libraryThread.css";

type OptimisticPicture = {
  id: string;
  src: string;
  alt?: string;
  isObjectUrl?: boolean;
};

/** A message on its way, stopped locally, or one that failed before the server showed it. */
type Outgoing = {
  key: number;
  text: string;
  to?: LibraryThreadTarget;
  targets?: LibraryThreadTarget[];
  excluded?: LibraryThreadTarget[];
  extra?: Partial<LibraryThreadSend>;
  /** Optimistic local preview thumbnails while the send is in flight or failed locally. */
  pictures?: OptimisticPicture[];
  /** Highest server seq known when this send started (for matching GET-before-202 & abort reconciliation). */
  baseMaxSeq: number;
  /** Server entry id once POST /messages returned 202 (held until reflected in thread.entries). */
  serverId?: string;
  serverStatus?: string;
  /** True while reconciling an aborted in-flight send with POST /stop + GET /thread. */
  reconciling?: boolean;
  stopped?: boolean;
  failed?: string;
};

const LIBRARY_PUT_HEADERS = { "X-OA-Request": "1" } as const;

function revokeOutgoingPictures(items: readonly Outgoing[]) {
  for (const item of items) {
    for (const p of item.pictures ?? []) {
      if (p.isObjectUrl) URL.revokeObjectURL(p.src);
    }
  }
}

function samePeerTarget(
  a: { name: string; namespace?: string },
  b: { name: string; namespace?: string },
): boolean {
  return (
    a.name.toLowerCase() === b.name.toLowerCase() &&
    (a.namespace ?? "") === (b.namespace ?? "")
  );
}

/** Match an outgoing item against a newly arrived server user entry (seq > baseMaxSeq). */
function matchesServerEntry(
  m: Pick<
    Outgoing,
    "text" | "to" | "targets" | "baseMaxSeq" | "extra" | "pictures"
  >,
  e: LibraryThreadEntry,
): boolean {
  if (e.role !== "user" || e.seq <= m.baseMaxSeq || e.body !== m.text) {
    return false;
  }
  const expectedPicIds =
    m.extra?.pictures?.map((p) => p.pictureId) ??
    m.pictures?.map((p) => p.id) ??
    [];
  const actualPicIds = e.pictures?.map((p) => p.id) ?? [];
  if (
    expectedPicIds.length !== actualPicIds.length ||
    expectedPicIds.some((id, i) => id !== actualPicIds[i])
  ) {
    return false;
  }
  if (m.to) {
    const expected = m.to;
    return (
      e.sentTo?.length === 1 &&
      e.sentTo.some((s) => samePeerTarget(s, expected))
    );
  }
  if (m.targets?.length) {
    if (!e.sentTo || e.sentTo.length !== m.targets.length) return false;
    const used = new Set<number>();
    for (const t of m.targets) {
      const idx = e.sentTo.findIndex(
        (s, i) => !used.has(i) && samePeerTarget(s, t),
      );
      if (idx === -1) return false;
      used.add(idx);
    }
    return true;
  }
  return true;
}
type Card =
  | { kind: "draft" }
  | {
      kind: "answer";
      entryId: string;
      title: string;
      content: string;
      sources: LibrarySource[];
    };

/** Mirrors the server's `answerPage`: sources are appended only for private destinations. */
const answerPreviewContent = (
  body: string,
  sources: readonly LibrarySource[],
  audience: LibraryAudience | null | undefined,
) => {
  if (audience !== "private" || sources.length === 0) return body;
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const links = sources.map(
    (s) => `- [${s.title.replace(/[[\]]/g, "")}](${origin}${viewerPath(s.id)})`,
  );
  return `${body}\n\n## Sources\n\n${links.join("\n")}`;
};

/** Merge previously seen rows with the latest window, keeping rows contiguous without drops. */
function mergeHistory(
  prev: readonly LibraryThreadEntry[],
  fresh: readonly LibraryThreadEntry[],
): { entries: LibraryThreadEntry[]; reset: boolean } {
  if (fresh.length === 0) return { entries: [], reset: true };
  if (prev.length === 0) return { entries: [...fresh], reset: false };
  const freshBySeq = new Map(fresh.map((e) => [e.seq, e]));
  const maxFresh = Math.max(...fresh.map((e) => e.seq));
  const minFresh = Math.min(...fresh.map((e) => e.seq));
  const maxPrev = Math.max(...prev.map((e) => e.seq));
  // Different id at the same seq, or seq shrank -> conversation was erased & restarted.
  if (
    maxFresh < maxPrev ||
    prev.some((e) => {
      const n = freshBySeq.get(e.seq);
      return n !== undefined && n.id !== e.id;
    })
  ) {
    return { entries: [...fresh], reset: true };
  }
  const older = prev.filter((e) => e.seq < minFresh);
  // New window jumped completely past everything we saw -> re-anchor so Show earlier reaches skipped rows.
  if (older.length > 0 && minFresh > maxPrev) {
    return { entries: [...fresh], reset: true };
  }
  const freshIds = new Set(fresh.map((e) => e.id));
  return {
    entries: [...older.filter((e) => !freshIds.has(e.id)), ...fresh],
    reset: false,
  };
}

const FOLLOW_UP = "Make it shorter";

const dayLabel = (iso: string) => {
  const d = new Date(iso);
  const now = new Date();
  const days = Math.round(
    (new Date(now.toDateString()).getTime() -
      new Date(d.toDateString()).getTime()) /
      86_400_000,
  );
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
};

const later = (from: string | undefined, to: string) => {
  if (!from) return null;
  const min = Math.round((Date.parse(to) - Date.parse(from)) / 60_000);
  if (min < 1) return "just now";
  const [n, unit] =
    min < 60
      ? [min, "minute"]
      : min < 1_440
        ? [Math.round(min / 60), "hour"]
        : [Math.round(min / 1_440), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"} later`;
};

/** A reply sits under the message it answers, even when a follow-up is queued. */
const inOrder = (entries: readonly LibraryThreadEntry[]) =>
  [...entries].sort(
    (a, b) =>
      (a.replyTo ?? a.seq) - (b.replyTo ?? b.seq) ||
      Number(!!a.replyTo) - Number(!!b.replyTo) ||
      a.seq - b.seq,
  );

/** A search that opened nothing and cites nothing found nothing. */
const foundNothing = (e: LibraryThreadEntry) =>
  e.role === "assistant" &&
  !e.drafted &&
  !e.made &&
  !e.connectorPrompt &&
  !e.sources?.length &&
  !!e.steps?.some((s) => s.startsWith("Searched")) &&
  !e.steps.some((s) => s.startsWith("Read"));

const nowStep = (step: string) =>
  step.replace(/^Searched/, "Searching").replace(/^Read/, "Reading");

/** Scroll a failed-message alert row cleanly into view with zero subpixel clip. */
function revealFailedRow(el: HTMLDivElement | null, row: HTMLDivElement) {
  if (el && el.lastElementChild === row) {
    el.scrollTop = el.scrollHeight;
  }
  row.scrollIntoView?.({ block: "nearest" });
  if (!el || el.scrollHeight <= el.clientHeight) return;
  const tRect = el.getBoundingClientRect();
  const rRect = row.getBoundingClientRect();
  if (rRect.height <= 0 || tRect.height <= 0) return;
  const pad = Math.min(
    8,
    Math.max(0, Math.floor((tRect.height - rRect.height) / 2)),
  );
  if (rRect.top < tRect.top + pad) {
    el.scrollTop = Math.max(
      0,
      Math.floor(el.scrollTop - (tRect.top + pad - rRect.top)),
    );
  } else if (rRect.bottom > tRect.bottom - pad) {
    el.scrollTop = Math.min(
      el.scrollHeight - el.clientHeight,
      Math.ceil(el.scrollTop + (rRect.bottom - (tRect.bottom - pad))),
    );
  }
}

type LibraryThreadAssistantProps = {
  destination: LibraryDestination;
  docs: boolean;
  slides: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hidden: boolean;
  selectedPages?: { id: string; title: string }[];
  sendTimeoutMs?: number;
  stallTimeoutMs?: number;
};

export function LibraryThreadAssistant(props: LibraryThreadAssistantProps) {
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const scopeKey = libraryThreadCacheScope(me)?.key ?? "none";
  return <LibraryThreadAssistantInner key={scopeKey} {...props} />;
}

function LibraryThreadAssistantInner({
  destination,
  docs,
  slides,
  open,
  onOpenChange,
  hidden,
  selectedPages,
  sendTimeoutMs = THREAD_SEND_TIMEOUT_MS,
  stallTimeoutMs = THREAD_STALL_TIMEOUT_MS,
}: LibraryThreadAssistantProps) {
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const hosted = me?.instance.hosted === true;
  const canManageBilling =
    hosted && (me?.user.role === "owner" || me?.user.role === "admin");
  const tier = me?.instance.billing?.tier ?? "free";
  const isPaidPlan = tier === "solo" || tier === "team" || tier === "business";
  const byokFlagOn = useFlag(AI_BYOK_FLAG);
  const frontierOn = useFlag(AI_FRONTIER_MODELS_FLAG);
  const avail = useLibraryAvailability();
  const byok = byokFlagOn ? (avail?.byok ?? null) : null;
  const defaultModel = useAssistantDefaultModel(
    open && hosted && !byok && frontierOn,
  );
  const [overrideModel, setOverrideModel] =
    useState<AiModelCreditFamily | null>(null);
  const overrideModelRef = useRef<AiModelCreditFamily | null>(null);
  const setComposerOverrideModel = useCallback(
    (next: AiModelCreditFamily | null) => {
      overrideModelRef.current = next;
      setOverrideModel(next);
    },
    [],
  );
  const candidateModel =
    frontierOn && hosted && !byok
      ? (overrideModel ?? defaultModel.family)
      : "deepseek";
  const selectedModelFamily: AiModelCreditFamily =
    !frontierOn ||
    (!isPaidPlan && getHostedAiModelOption(candidateModel).paidOnly)
      ? "deepseek"
      : candidateModel;
  const identity = useEffectiveAssistantIdentity();
  const displayHandle = identity?.displayHandle ?? HOSTED_AI_AGENT_HANDLE;
  const ownerFirst = (me?.user.name ?? "").trim().split(/\s+/)[0] || "you";
  const headerSubLabel = byok
    ? byokComposerCueText(byok)
    : hosted
      ? "Built-in assistant"
      : "Self-hosted AI";
  const forget = useForgetLibraryAvailability();
  const column = useColumn();
  const credits = useTurnCredits(me, canManageBilling, open && !byok);
  const blocked = !byok && credits.blocked;

  const qc = useQueryClient();
  const router = useRouter({ warn: false });
  const connectorsOn = useFlag(AI_CONNECTORS_FLAG);
  const libraryReturnTo =
    typeof window !== "undefined"
      ? `${window.location.pathname}${window.location.search}` || "/"
      : "/";
  const scope = libraryThreadCacheScope(me);
  const scopeKey = scope?.key ?? null;
  const scopeQk = libraryThreadScopeQk(scopeKey);

  const [q, setQ] = useState("");
  const [caret, setCaret] = useState(0);
  const selRef = useRef<LibrarySelRange>({ start: 0, end: 0 });
  const syncSel = useCallback((el: HTMLTextAreaElement) => {
    selRef.current = { start: el.selectionStart, end: el.selectionEnd };
  }, []);
  const [dismissedMentions, setDismissedMentions] = useState<
    DismissedLibraryMention[]
  >([]);
  const [activeMentionOpt, setActiveMentionOpt] = useState(0);
  const mentionMenuId = useId();
  const composeRef = useRef<HTMLFormElement>(null);
  const pics = usePictureAttachments(
    requestLibraryPictureUpload,
    LIBRARY_PICTURE_WORDS,
    LIBRARY_PUT_HEADERS,
    LIBRARY_PICTURES_MAX,
  );
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const [outgoing, setOutgoing] = useState<Outgoing[]>([]);
  const outgoingRef = useRef<Outgoing[]>([]);
  outgoingRef.current = outgoing;
  const [stopping, setStopping] = useState(false);
  const [retryInFlight, setRetryInFlight] = useState(false);
  const [autoStoppingCount, setAutoStoppingCount] = useState(0);
  const [discarding, setDiscarding] = useState(false);
  const [creating, setCreating] = useState<LibraryDraftFormat | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [failedNotice, setFailedNotice] = useState<number | null>(null);
  const [stalledEntryId, setStalledEntryId] = useState<string | null>(null);
  const [handledStallIds, setHandledStallIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [fallbackStalled, setFallbackStalled] = useState(false);
  const [retained, setRetained] = useState<LibraryThreadEntry[]>([]);
  const [noEarlier, setNoEarlier] = useState(false);
  const [approvingByEntry, setApprovingByEntry] = useState<
    Record<string, LibraryApprovalDecision>
  >({});
  const [approvalErrors, setApprovalErrors] = useState<Record<string, string>>(
    {},
  );
  const [approvalResuming, setApprovalResuming] = useState(false);

  const cachedThread = qc.getQueryData<LibraryThread>(scopeQk);
  const knownServerIds = new Set<string>([
    ...retained.map((e) => e.id),
    ...(cachedThread?.entries.map((e) => e.id) ?? []),
  ]);
  const waitingForServerSync =
    approvalResuming ||
    outgoing.some(
      (m) =>
        !!m.serverId &&
        !m.failed &&
        !m.stopped &&
        !knownServerIds.has(m.serverId),
    );
  const query = useLibraryThread(me !== null, waitingForServerSync);
  const denied = isThreadDeniedError(query.error);
  const thread = denied ? undefined : query.data;
  const isPlaceholder = !denied && query.isPlaceholderData;
  const liveThread = isPlaceholder ? undefined : thread;
  const isAutoStopping = autoStoppingCount > 0;
  const [answer, setAnswer] = useState<Extract<
    Card,
    { kind: "answer" }
  > | null>(null);
  const [dismissedFolder, setDismissedFolder] = useState<string | null>(null);
  const folderOff =
    !!destination.folderId && dismissedFolder === destination.folderId;
  const [dismissedPageIds, setDismissedPageIds] = useState<string[]>([]);
  const selectedIdsKey = (selectedPages ?? []).map((p) => p.id).join("\0");
  useEffect(() => {
    const currentIds = new Set(
      selectedIdsKey ? selectedIdsKey.split("\0") : [],
    );
    setDismissedPageIds((prev) => {
      const kept = prev.filter((id) => currentIds.has(id));
      return kept.length === prev.length ? prev : kept;
    });
  }, [selectedIdsKey]);
  const activePages = (selectedPages ?? [])
    .filter((p) => !dismissedPageIds.includes(p.id))
    .slice(0, 5);
  const [replyScopes, setReplyScopes] = useState<
    ReadonlyMap<string, LibraryThreadTarget>
  >(() => new Map());
  const [excludedRecipients, setExcludedRecipients] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const canReadBus = open && !denied && canUseBus(me);
  const busAgentsQ = useBusAgents(canReadBus);
  const busRolesQ = useBusRoles(canReadBus);
  const mentionPool = useMemo(
    () =>
      buildLibraryMentionPool(
        busRolesQ.data?.roles,
        busAgentsQ.data?.agents,
        identity,
      ),
    [busRolesQ.data?.roles, busAgentsQ.data?.agents, identity],
  );
  const multiWordCandidates = useMemo(
    () =>
      collectLibraryMultiWordCandidates(
        busRolesQ.data?.roles,
        busAgentsQ.data?.agents,
      ),
    [busRolesQ.data?.roles, busAgentsQ.data?.agents],
  );
  const effectiveMultiWordCandidates = useMemo(() => {
    const extra = [...replyScopes.values()]
      .map((s) => s.name)
      .filter((n) => n.includes(" "));
    if (extra.length === 0) return multiWordCandidates;
    return [...new Set([...multiWordCandidates, ...extra])];
  }, [multiWordCandidates, replyScopes]);
  const effectiveMentionPool = useMemo(
    () =>
      buildEffectiveMentionPool(
        mentionPool,
        q,
        replyScopes,
        effectiveMultiWordCandidates,
      ),
    [mentionPool, q, replyScopes, effectiveMultiWordCandidates],
  );
  const composerRecipients = useMemo(
    () =>
      resolveComposerRecipients({
        q,
        pool: mentionPool,
        excluded: excludedRecipients,
        multiWordCandidates: effectiveMultiWordCandidates,
        replyScopes,
        assistantIdentity: identity,
      }),
    [
      q,
      mentionPool,
      excludedRecipients,
      effectiveMultiWordCandidates,
      replyScopes,
      identity,
    ],
  );
  const targetingPeer = composerRecipients.targetingPeer;
  const toggleRecipient = useCallback(
    (key: string) => {
      const token =
        key === HOSTED_AI_AGENT_KEY
          ? HOSTED_AI_AGENT_KEY
          : (() => {
              const entry = effectiveMentionPool.find((e) => e.key === key);
              return entry ? recipientExclusionToken(entry) : key;
            })();
      setExcludedRecipients((prev) => {
        const next = new Set(prev);
        if (next.has(token)) next.delete(token);
        else next.add(token);
        return next;
      });
    },
    [effectiveMentionPool],
  );
  const [agreed, setAgreed] = useState<string | null>(null);
  const [picked, setPicked] = useState<LibraryDraftFormat | null>(null);
  const nextKey = useRef(0);
  const sentContext = useRef(
    new Map<string, LibraryThreadSend["context"] | undefined>(),
  );
  const postSentOutcomes = useRef(new Map<string, LibraryThreadSentTo[]>());
  const sendControllers = useRef(new Map<number, AbortController>());
  const sendAbortReasons = useRef(new Map<number, "stop" | "timeout">());
  const sendTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const retryInFlightRef = useRef(false);
  const stopPromiseRef = useRef<Promise<void> | null>(null);
  const allEntriesRef = useRef<LibraryThreadEntry[]>([]);
  const hadRetainedRef = useRef(false);
  const stalledRowRef = useRef<HTMLDivElement | null>(null);
  const starterDraftRef = useRef<{
    starterText: string;
    priorDraft: string;
  } | null>(null);
  const composerRef = useRef({
    q: "",
    replyScopeCount: 0,
    excludedCount: 0,
    picCount: 0,
  });
  composerRef.current = {
    q,
    replyScopeCount: replyScopes.size,
    excludedCount: excludedRecipients.size,
    picCount: pics.items.length,
  };

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const timer of sendTimers.current.values()) clearTimeout(timer);
      sendTimers.current.clear();
      for (const controller of sendControllers.current.values()) {
        controller.abort();
      }
      sendControllers.current.clear();
      sendAbortReasons.current.clear();
      revokeOutgoingPictures(outgoingRef.current);
    };
  }, []);
  const deniedRef = useRef(denied);
  deniedRef.current = denied;
  const requestEpochRef = useRef(0);
  const prevScopeKey = useRef(scopeKey);
  const scopeSwitched = prevScopeKey.current !== scopeKey;
  const currentScopeRef = useRef(scopeKey);
  currentScopeRef.current = scopeKey;

  const isSameEpoch = useCallback(
    (reqScope: string | null, reqEpoch: number) =>
      mountedRef.current &&
      currentScopeRef.current === reqScope &&
      requestEpochRef.current === reqEpoch,
    [],
  );

  const isStaleRequest = useCallback(
    (reqScope: string | null, reqGen: number, reqEpoch: number) =>
      !isSameEpoch(reqScope, reqEpoch) ||
      deniedRef.current ||
      reqGen !== currentLibraryThreadCacheGeneration(),
    [isSameEpoch],
  );

  const clearSendTracking = useCallback((key: number) => {
    const timer = sendTimers.current.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      sendTimers.current.delete(key);
    }
    sendControllers.current.delete(key);
    sendAbortReasons.current.delete(key);
  }, []);

  const clearPics = pics.clear;
  const resetPanelState = useCallback(() => {
    requestEpochRef.current += 1;
    pendingPrepend.current = null;
    failedRows.current.clear();
    sentContext.current.clear();
    postSentOutcomes.current.clear();
    for (const timer of sendTimers.current.values()) clearTimeout(timer);
    sendTimers.current.clear();
    for (const controller of sendControllers.current.values()) {
      controller.abort();
    }
    sendControllers.current.clear();
    sendAbortReasons.current.clear();
    revokeOutgoingPictures(outgoingRef.current);
    clearPics();
    retryInFlightRef.current = false;
    stopPromiseRef.current = null;
    allEntriesRef.current = [];
    hadRetainedRef.current = false;
    starterDraftRef.current = null;
    composerRef.current = {
      q: "",
      replyScopeCount: 0,
      excludedCount: 0,
      picCount: 0,
    };
    setQ("");
    setCaret(0);
    selRef.current = { start: 0, end: 0 };
    setDismissedMentions([]);
    setActiveMentionOpt(0);
    setComposerOverrideModel(null);
    setReplyScopes(new Map());
    setExcludedRecipients(new Set());
    setDismissedFolder(null);
    setDismissedPageIds([]);
    setRetained([]);
    setNoEarlier(false);
    setAnswer(null);
    setAgreed(null);
    setPicked(null);
    setOutgoing([]);
    setStopping(false);
    setRetryInFlight(false);
    setAutoStoppingCount(0);
    setDiscarding(false);
    setCreating(null);
    setFailure(null);
    setFailedNotice(null);
    setStalledEntryId(null);
    setHandledStallIds(new Set());
    setFallbackStalled(false);
  }, [clearPics, setComposerOverrideModel]);

  /** Track a best-effort server stop + refresh so Retry / new sends wait for it first. */
  const runTrackedAutoStop = useCallback(
    (
      afterRefresh?: (freshEntries: readonly LibraryThreadEntry[]) => void,
      guard?: { scope: string | null; gen: number; epoch: number },
      onRelease?: () => void,
    ) => {
      const reqScope = guard ? guard.scope : currentScopeRef.current;
      const reqGen = guard ? guard.gen : currentLibraryThreadCacheGeneration();
      const reqEpoch = guard ? guard.epoch : requestEpochRef.current;
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return Promise.resolve();
      const prev = stopPromiseRef.current;
      setAutoStoppingCount((c) => c + 1);
      const task = (async () => {
        if (prev) await prev.catch(() => {});
        if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
        await stopThread().catch(() => {});
        if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
        await qc.invalidateQueries({ queryKey: libraryThreadQk });
        if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
        const latest =
          qc.getQueryData<LibraryThread>(libraryThreadScopeQk(reqScope))
            ?.entries ?? [];
        afterRefresh?.(latest);
      })().finally(() => {
        if (isSameEpoch(reqScope, reqEpoch)) {
          setAutoStoppingCount((c) => Math.max(0, c - 1));
          onRelease?.();
        }
        if (stopPromiseRef.current === task) {
          stopPromiseRef.current = null;
        }
      });
      stopPromiseRef.current = task;
      return task;
    },
    [qc, isSameEpoch, isStaleRequest],
  );

  useEffect(() => {
    if (prevScopeKey.current === scopeKey) return;
    prevScopeKey.current = scopeKey;
    resetPanelState();
  }, [scopeKey, resetPanelState]);

  // Immediately clear local state if a 401/403/404 denial arrives.
  useEffect(() => {
    if (!denied) return;
    resetPanelState();
  }, [denied, resetPanelState]);

  // Never leave a drag overlay visible when switching to a bus agent target.
  useEffect(() => {
    if (targetingPeer) {
      dragDepth.current = 0;
      setDragging(false);
    }
  }, [targetingPeer]);

  // Keep seen rows across 50-row window shifts, and reset cleanly on erase or gap.
  // Never wipe active/unsynced outgoing sends if an intermediate stale GET returns empty.
  useEffect(() => {
    if (!thread || isPlaceholder || denied) return;
    if (thread.empty) {
      if (hadRetainedRef.current) {
        hadRetainedRef.current = false;
        setStalledEntryId(null);
        setHandledStallIds(new Set());
        setFallbackStalled(false);
        setOutgoing((o) => {
          revokeOutgoingPictures(o.filter((m) => m.stopped));
          return o.filter((m) => !m.stopped);
        });
      }
      setRetained([]);
      setNoEarlier(false);
      setAnswer(null);
      setAgreed(null);
      setPicked(null);
      sentContext.current.clear();
      postSentOutcomes.current.clear();
      return;
    }
    setRetained((prev) => {
      const merged = mergeHistory(prev, thread.entries);
      hadRetainedRef.current = merged.entries.length > 0;
      if (merged.reset) {
        setNoEarlier(false);
        setAnswer(null);
        setAgreed(null);
        setPicked(null);
        setStalledEntryId(null);
        setHandledStallIds(new Set());
        setFallbackStalled(false);
      }
      return merged.entries;
    });
  }, [thread, isPlaceholder, denied]);

  const refresh = () => qc.invalidateQueries({ queryKey: libraryThreadQk });
  const spent = () => {
    void qc.invalidateQueries({ queryKey: ["ai", "personal-credits"] });
    void qc.invalidateQueries({ queryKey: aiQk.credits });
  };
  const refusedHere = (err: unknown) => {
    if (isThreadDeniedError(err)) {
      clearAllLibraryThreadCaches();
      void qc.cancelQueries({ queryKey: libraryThreadQk });
      qc.removeQueries({ queryKey: libraryThreadQk });
      resetPanelState();
      onOpenChange(false);
      void forget();
      return true;
    }
    return false;
  };

  const fail = (err: unknown, fallback: string) => {
    if (refusedHere(err)) return;
    if (err instanceof ApiClientError && err.status >= 500) {
      setFailure(fallback);
      return;
    }
    setFailure(errorCopy(err, fallback));
  };

  const send = async (
    text: string,
    extra?: Partial<LibraryThreadSend>,
    opts: {
      fromComposer?: boolean;
      retryKey?: number;
      isRetry?: boolean;
      optimisticPictures?: OptimisticPicture[];
    } = {},
  ): Promise<void> => {
    const rawDraft = text;
    const prompt = text.trim();
    const fromComposer = opts.fromComposer ?? false;
    const prevReplyScopes = fromComposer
      ? new Map(replyScopes)
      : new Map<string, LibraryThreadTarget>();
    const prevExcluded = fromComposer
      ? new Set(excludedRecipients)
      : new Set<string>();
    const resolvedTo = extra?.to;
    const resolvedTargets =
      extra?.targets ??
      (fromComposer && !resolvedTo
        ? composerRecipients.explicitTargets
        : undefined);
    const resolvedExcluded =
      extra?.excluded ??
      (fromComposer && (resolvedTo || resolvedTargets?.length)
        ? composerRecipients.explicitExcluded
        : undefined);
    let attachedItems: Attached[] = [];
    let pictureRefs = extra?.pictures;
    let optimisticPictures = opts.optimisticPictures;
    if (fromComposer) {
      if (!pics.ready) return;
      if (composerRecipients.noRecipient) return;
      if (targetingPeer && pics.items.length > 0) return;
      if (!prompt && pics.refs.length === 0) return;
    } else if (
      !prompt &&
      !(pictureRefs && pictureRefs.length > 0) &&
      !extra?.retryEntryId
    ) {
      return;
    }
    if (blocked) return;
    const reqScope = scopeKey;
    const reqGen = currentLibraryThreadCacheGeneration();
    const reqEpoch = requestEpochRef.current;
    if (opts.isRetry) {
      if (retryInFlightRef.current || stopping || stopPromiseRef.current) {
        return;
      }
      retryInFlightRef.current = true;
      setRetryInFlight(true);
    }
    if (fromComposer && pics.items.length > 0) {
      attachedItems = pics.take();
      pictureRefs = attachedItems.flatMap((x) =>
        x.status === "done" && x.pictureId ? [{ pictureId: x.pictureId }] : [],
      );
      optimisticPictures = attachedItems.flatMap((x) =>
        x.status === "done" && x.pictureId
          ? [
              {
                id: x.pictureId,
                src: x.preview,
                alt: x.name,
                isObjectUrl: true,
              },
            ]
          : [],
      );
    }
    const key = nextKey.current++;
    const hasExplicitContext = extra !== undefined && "context" in extra;
    const ctxFolder = hasExplicitContext
      ? extra.context?.folderId
      : destination.folderId && !folderOff
        ? destination.folderId
        : undefined;
    const ctxPages = hasExplicitContext
      ? extra.context?.pageIds
      : !extra?.format && activePages.length > 0
        ? activePages.map((p) => p.id)
        : undefined;
    const context =
      ctxFolder || ctxPages?.length
        ? {
            ...(ctxFolder ? { folderId: ctxFolder } : {}),
            ...(ctxPages?.length ? { pageIds: ctxPages } : {}),
          }
        : undefined;
    const targetsAssistant =
      !resolvedTo &&
      !resolvedTargets?.length &&
      !(fromComposer && targetingPeer);
    const outgoingOverride =
      !opts.isRetry && extra?.model === undefined && targetsAssistant
        ? overrideModelRef.current
        : null;
    const effectiveOverrideFamily: AiModelCreditFamily | null =
      outgoingOverride !== null &&
      frontierOn &&
      hosted &&
      !byok &&
      (isPaidPlan || !getHostedAiModelOption(outgoingOverride).paidOnly)
        ? outgoingOverride
        : null;
    const sendModel =
      extra?.model ??
      (effectiveOverrideFamily !== null
        ? hostedAiModelIdOf(effectiveOverrideFamily)
        : undefined);
    const storedExtra: Partial<LibraryThreadSend> = {
      ...extra,
      ...(sendModel ? { model: sendModel } : {}),
      context,
      ...(pictureRefs?.length ? { pictures: pictureRefs } : {}),
    };
    const baseMaxSeq = allEntriesRef.current.reduce(
      (max, e) => Math.max(max, e.seq),
      0,
    );
    setFailure(null);
    setStalledEntryId(null);
    setFallbackStalled(false);
    setOutgoing((o) => [
      ...(opts.retryKey !== undefined
        ? o.filter((m) => m.key !== opts.retryKey)
        : o),
      {
        key,
        text: prompt,
        ...(resolvedTo ? { to: resolvedTo } : {}),
        ...(resolvedTargets?.length ? { targets: resolvedTargets } : {}),
        ...(resolvedExcluded?.length ? { excluded: resolvedExcluded } : {}),
        extra: storedExtra,
        ...(optimisticPictures?.length ? { pictures: optimisticPictures } : {}),
        baseMaxSeq,
      },
    ]);
    if (outgoingOverride !== null) {
      setComposerOverrideModel(null);
    }
    if (fromComposer) {
      starterDraftRef.current = null;
      setQ("");
      setCaret(0);
      selRef.current = { start: 0, end: 0 };
      setDismissedMentions([]);
      setActiveMentionOpt(0);
      setReplyScopes(new Map());
      setExcludedRecipients(new Set());
      composerRef.current = {
        q: "",
        replyScopeCount: 0,
        excludedCount: 0,
        picCount: 0,
      };
    }
    setAnswer(null);
    setPicked(null);
    const controller = new AbortController();
    sendControllers.current.set(key, controller);
    const timer = setTimeout(() => {
      if (!sendControllers.current.has(key)) return;
      sendAbortReasons.current.set(key, "timeout");
      controller.abort();
    }, sendTimeoutMs);
    sendTimers.current.set(key, timer);
    try {
      // Wait for any in-flight automatic stall stopThread() to finish so it cannot
      // race and cancel this newly dispatched send on the server.
      if (stopPromiseRef.current) {
        await stopPromiseRef.current;
        if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
        if (controller.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
      }
      const sent = await sendThreadMessage(
        {
          ...extra,
          prompt,
          ...(sendModel ? { model: sendModel } : {}),
          ...(pictureRefs?.length ? { pictures: pictureRefs } : {}),
          ...(context ? { context } : { context: undefined }),
          ...(resolvedTo ? { to: resolvedTo } : {}),
          ...(resolvedTargets?.length ? { targets: resolvedTargets } : {}),
          ...(resolvedExcluded?.length ? { excluded: resolvedExcluded } : {}),
        },
        controller.signal,
      );
      clearSendTracking(key);
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      if (sent?.id) {
        sentContext.current.set(sent.id, context);
        if (sent.sentTo?.length) {
          postSentOutcomes.current.set(sent.id, sent.sentTo);
        }
        const alreadyVisible =
          allEntriesRef.current.some((e) => e.id === sent.id) ||
          (qc
            .getQueryData<LibraryThread>(scopeQk)
            ?.entries.some((e) => e.id === sent.id) ??
            false);
        if (alreadyVisible) {
          setOutgoing((o) => {
            revokeOutgoingPictures(o.filter((m) => m.key === key));
            return o.filter((m) => m.key !== key);
          });
        } else {
          setOutgoing((o) =>
            o.map((m) =>
              m.key === key
                ? { ...m, serverId: sent.id, serverStatus: sent.status }
                : m,
            ),
          );
        }
      }
      await refresh();
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      if (!sent?.id) {
        setOutgoing((o) => {
          revokeOutgoingPictures(o.filter((m) => m.key === key));
          return o.filter((m) => m.key !== key);
        });
      } else {
        const freshHasId =
          qc
            .getQueryData<LibraryThread>(scopeQk)
            ?.entries.some((e) => e.id === sent.id) ?? false;
        if (freshHasId) {
          setOutgoing((o) => {
            revokeOutgoingPictures(o.filter((m) => m.key === key));
            return o.filter((m) => m.key !== key);
          });
        }
      }
    } catch (err) {
      const abortReason = sendAbortReasons.current.get(key);
      clearSendTracking(key);
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      if (abortReason === "stop") {
        // stop() owns reconciliation of stopped outgoing items.
        setOutgoing((o) =>
          o.map((m) => (m.key === key ? { ...m, stopped: true } : m)),
        );
        return;
      }
      if (abortReason === "timeout") {
        const message = "Taking too long to send. Your message is kept.";
        setOutgoing((o) =>
          o.map((m) =>
            m.key === key ? { ...m, failed: message, reconciling: true } : m,
          ),
        );
        setFailedNotice(key);
        // Best-effort stop & refresh in case the server actually accepted the timed-out POST.
        void runTrackedAutoStop(
          (freshEntries) => {
            const matched = freshEntries.find((e) =>
              matchesServerEntry(
                {
                  text: prompt,
                  ...(resolvedTo ? { to: resolvedTo } : {}),
                  ...(resolvedTargets?.length
                    ? { targets: resolvedTargets }
                    : {}),
                  baseMaxSeq,
                  extra: storedExtra,
                  pictures: optimisticPictures,
                },
                e,
              ),
            );
            if (matched) {
              setOutgoing((o) => {
                revokeOutgoingPictures(o.filter((m) => m.key === key));
                return o.filter((m) => m.key !== key);
              });
              const isPeerEntry =
                matched.status === "sent" || (matched.sentTo?.length ?? 0) > 0;
              if (
                !isPeerEntry &&
                matched.status !== "answered" &&
                matched.status !== "failed"
              ) {
                setHandledStallIds((prev) => {
                  const next = new Set(prev);
                  next.add(matched.id);
                  return next;
                });
                setStalledEntryId(matched.id);
              }
            } else {
              setOutgoing((o) =>
                o.map((m) =>
                  m.key === key ? { ...m, reconciling: false } : m,
                ),
              );
            }
          },
          undefined,
          () => {
            setOutgoing((o) =>
              o.map((m) =>
                m.key === key && m.reconciling
                  ? { ...m, reconciling: false }
                  : m,
              ),
            );
          },
        );
        return;
      }
      if (err instanceof Error && err.name === "AbortError") {
        return;
      }
      if (refusedHere(err)) {
        // refusedHere() already resets panel state (including clearing overrideModel)
        // and closes the drawer; never reintroduce a denied override after 401/403/404.
        setOutgoing((o) => {
          revokeOutgoingPictures(o.filter((m) => m.key === key));
          return o.filter((m) => m.key !== key);
        });
        return;
      }
      const fallback = "Couldn’t send. Your message is still here.";
      const message =
        err instanceof ApiClientError && err.status >= 500
          ? fallback
          : errorCopy(err, fallback);
      const untouched =
        fromComposer &&
        !composerRef.current.q &&
        composerRef.current.replyScopeCount === 0 &&
        composerRef.current.excludedCount === 0 &&
        composerRef.current.picCount === 0 &&
        overrideModelRef.current === null;
      if (untouched) {
        setQ(rawDraft);
        if (outgoingOverride !== null) {
          setComposerOverrideModel(outgoingOverride);
        }
        setReplyScopes(prevReplyScopes);
        setExcludedRecipients(prevExcluded);
        if (attachedItems.length > 0) pics.restore(attachedItems);
        composerRef.current = {
          q: rawDraft,
          replyScopeCount: prevReplyScopes.size,
          excludedCount: prevExcluded.size,
          picCount: attachedItems.length,
        };
        setOutgoing((o) => o.filter((m) => m.key !== key));
        setFailure(message);
      } else {
        // Keep the failed message and its original recipient/model isolated from newer composer text.
        setOutgoing((o) =>
          o.map((m) => (m.key === key ? { ...m, failed: message } : m)),
        );
        setFailedNotice(key);
      }
    } finally {
      if (opts.isRetry && isSameEpoch(reqScope, reqEpoch)) {
        retryInFlightRef.current = false;
        setRetryInFlight(false);
      }
      if (!isStaleRequest(reqScope, reqGen, reqEpoch)) spent();
    }
  };

  const stop = async () => {
    const reqScope = scopeKey;
    const reqGen = currentLibraryThreadCacheGeneration();
    const reqEpoch = requestEpochRef.current;
    setFailure(null);
    const hasConfirmedOutgoing = outgoing.some(
      (m) => !!m.serverId && !m.failed && !m.stopped,
    );
    const unconfirmedAborted = outgoing.filter(
      (m) => !m.serverId && !m.failed && !m.stopped,
    );
    const hasServerRun = threadBusy(liveThread) || hasConfirmedOutgoing;

    // Abort any in-flight POST /messages immediately so pending sends never wedge.
    for (const [key, controller] of sendControllers.current) {
      sendAbortReasons.current.set(key, "stop");
      const t = sendTimers.current.get(key);
      if (t !== undefined) {
        clearTimeout(t);
        sendTimers.current.delete(key);
      }
      controller.abort();
    }

    if (!hasServerRun) {
      if (unconfirmedAborted.length > 0) {
        const abortedKeys = new Set(unconfirmedAborted.map((m) => m.key));
        setOutgoing((o) =>
          o.map((m) =>
            abortedKeys.has(m.key)
              ? { ...m, stopped: true, reconciling: true }
              : m,
          ),
        );
        // Best-effort stop & reconcile in case the server had already accepted the aborted POST.
        await runTrackedAutoStop(
          (freshEntries) => {
            const usedEntryIds = new Set<string>();
            const matchedKeys = new Set<number>();
            for (const item of unconfirmedAborted) {
              const hit = freshEntries.find(
                (e) => !usedEntryIds.has(e.id) && matchesServerEntry(item, e),
              );
              if (hit) {
                usedEntryIds.add(hit.id);
                matchedKeys.add(item.key);
              }
            }
            setOutgoing((o) => {
              revokeOutgoingPictures(o.filter((m) => matchedKeys.has(m.key)));
              return o
                .filter((m) => !matchedKeys.has(m.key))
                .map((m) =>
                  abortedKeys.has(m.key) ? { ...m, reconciling: false } : m,
                );
            });
          },
          undefined,
          () => {
            setOutgoing((o) =>
              o.map((m) =>
                abortedKeys.has(m.key) && m.reconciling
                  ? { ...m, reconciling: false }
                  : m,
              ),
            );
          },
        );
      }
      return;
    }

    const abortedKeys = new Set(unconfirmedAborted.map((m) => m.key));
    if (abortedKeys.size > 0) {
      setOutgoing((o) =>
        o.map((m) =>
          abortedKeys.has(m.key)
            ? { ...m, stopped: true, reconciling: true }
            : m,
        ),
      );
    }

    setStopping(true);
    const prevStop = stopPromiseRef.current;
    let manualStopTask!: Promise<void>;
    manualStopTask = (async () => {
      if (prevStop) await prevStop.catch(() => {});
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      try {
        await stopThread();
        if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
        if (hasConfirmedOutgoing || abortedKeys.size > 0) {
          setOutgoing((o) =>
            o.map((m) =>
              (m.serverId || abortedKeys.has(m.key)) && !m.failed && !m.stopped
                ? { ...m, stopped: true }
                : m,
            ),
          );
        }
        await refresh();
        if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
        if (unconfirmedAborted.length > 0) {
          const freshEntries =
            qc.getQueryData<LibraryThread>(scopeQk)?.entries ?? [];
          const usedEntryIds = new Set<string>();
          const matchedKeys = new Set<number>();
          for (const item of unconfirmedAborted) {
            const hit = freshEntries.find(
              (e) => !usedEntryIds.has(e.id) && matchesServerEntry(item, e),
            );
            if (hit) {
              usedEntryIds.add(hit.id);
              matchedKeys.add(item.key);
            }
          }
          setOutgoing((o) => {
            revokeOutgoingPictures(o.filter((m) => matchedKeys.has(m.key)));
            return o
              .filter((m) => !matchedKeys.has(m.key))
              .map((m) =>
                abortedKeys.has(m.key) ? { ...m, reconciling: false } : m,
              );
          });
        }
      } catch (err) {
        if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
        if (abortedKeys.size > 0) {
          setOutgoing((o) =>
            o.map((m) =>
              abortedKeys.has(m.key) ? { ...m, reconciling: false } : m,
            ),
          );
        }
        fail(err, "Couldn’t stop. It is still running.");
      } finally {
        if (isSameEpoch(reqScope, reqEpoch)) setStopping(false);
        if (!isStaleRequest(reqScope, reqGen, reqEpoch)) spent();
        if (stopPromiseRef.current === manualStopTask) {
          stopPromiseRef.current = null;
        }
      }
    })();
    stopPromiseRef.current = manualStopTask;
    await manualStopTask;
  };

  const discard = async () => {
    setFailure(null);
    if (answer) return setAnswer(null);
    const current = thread?.draft;
    if (!current) return;
    const reqScope = scopeKey;
    const reqGen = currentLibraryThreadCacheGeneration();
    const reqEpoch = requestEpochRef.current;
    setDiscarding(true);
    try {
      await discardThreadDraft({
        draftId: current.id,
        draftRevision: current.revision,
      });
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      await refresh();
    } catch (err) {
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      if (
        err instanceof ApiClientError &&
        (err.details as { reason?: unknown } | undefined)?.reason ===
          "draft_changed"
      ) {
        setAgreed(null);
        await refresh();
        if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
        setFailure(
          errorCopy(err, "A newer draft arrived. Review it before discarding."),
        );
      } else {
        fail(err, "Couldn’t discard the draft. It is still here.");
      }
    } finally {
      if (isSameEpoch(reqScope, reqEpoch)) setDiscarding(false);
    }
  };

  const dest = {
    spaceId: destination.spaceId,
    folderId: destination.folderId,
  };
  const draft = discarding ? null : (thread?.draft ?? null);
  const visibleAnswer = denied || scopeSwitched ? null : answer;
  const card: Card | null = visibleAnswer ?? (draft ? { kind: "draft" } : null);
  const cardId = visibleAnswer ? visibleAnswer.entryId : draft?.id;
  const cardRev = visibleAnswer ? 0 : (draft?.revision ?? 0);
  const who = useLibraryAudience(
    dest,
    open && cardId && !destination.readOnly ? cardId : undefined,
  );
  const agreeKey =
    cardId && who.audience
      ? `${cardId}:${cardRev}:${visibleAnswer ? visibleAnswer.title : ""}:${destination.spaceId ?? ""}:${destination.folderId ?? ""}:${who.audience}`
      : null;
  const needsAgreement = !!who.audience && who.audience !== "private";
  const checked = agreeKey !== null && agreed === agreeKey;

  const create = async (
    format: LibraryDraftFormat,
    audience: LibraryAudience,
  ) => {
    if (!cardId) return;
    const reqScope = scopeKey;
    const reqGen = currentLibraryThreadCacheGeneration();
    const reqEpoch = requestEpochRef.current;
    const rev = answer ? undefined : draft?.revision;
    setFailure(null);
    setCreating(format);
    try {
      await promoteThread({
        ...(answer
          ? { entryId: cardId, title: answer.title }
          : { draftId: cardId, draftRevision: rev }),
        ...dest,
        audience,
      });
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void qc.invalidateQueries({ queryKey: ["folders"] });
      await refresh();
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      setAnswer(null);
    } catch (err) {
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      const details =
        err instanceof ApiClientError
          ? (err.details as { reason?: unknown; title?: unknown } | undefined)
          : undefined;
      const reason = details?.reason;
      if (reason === "audience_changed") {
        setAgreed(null);
        who.retry();
      } else if (reason === "draft_changed") {
        setAgreed(null);
        await refresh();
        if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
        setFailure(
          errorCopy(err, "A newer draft arrived. Review it before creating."),
        );
      } else if (reason === "title_changed") {
        setAgreed(null);
        if (typeof details?.title === "string") {
          setAnswer((prev) =>
            prev ? { ...prev, title: details.title as string } : prev,
          );
        }
        await refresh();
        if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
        setFailure(
          errorCopy(err, "The page title changed. Review it before creating."),
        );
      } else if (err instanceof ApiClientError && err.status === 401) {
        refusedHere(err);
      } else if (err instanceof ApiClientError && err.status >= 500) {
        setFailure("Couldn’t create the page.");
      } else {
        setFailure(errorCopy(err, "Couldn’t create the page."));
      }
    } finally {
      if (isSameEpoch(reqScope, reqEpoch)) setCreating(null);
    }
  };

  const visibleRetained = denied || scopeSwitched ? [] : retained;
  const rawOutgoing = denied || scopeSwitched ? [] : outgoing;
  const merged = thread
    ? isPlaceholder
      ? { entries: thread.entries, reset: false }
      : thread.empty
        ? { entries: [] as LibraryThreadEntry[], reset: true }
        : mergeHistory(visibleRetained, thread.entries)
    : { entries: visibleRetained, reset: false };
  const all = inOrder(merged.entries);
  allEntriesRef.current = all;
  const allIds = new Set(all.map((e) => e.id));

  // Suppress duplicate bubbles if GET /thread returns a newly committed entry
  // before POST /messages resolves (1-to-1 match against seq > baseMaxSeq).
  const matchedServerIdsForInflight = new Set<string>();
  const visibleOutgoing = rawOutgoing.filter((m) => {
    if (m.serverId && allIds.has(m.serverId)) return false;
    if (!m.serverId && !m.failed && (!m.stopped || m.reconciling)) {
      const hit = all.find(
        (e) =>
          !matchedServerIdsForInflight.has(e.id) && matchesServerEntry(m, e),
      );
      if (hit) {
        matchedServerIdsForInflight.add(hit.id);
        return false;
      }
    }
    return true;
  });
  const activeOutgoing = visibleOutgoing.filter((m) => !m.failed && !m.stopped);
  const running = all.find(
    (e) => e.status === "working" || e.status === "delivered",
  );
  const queuedEntries = all.filter((e) => e.status === "queued");
  const activeBusyEntry = running ?? queuedEntries[0] ?? null;
  const activeTargetStalled = activeBusyEntry
    ? stalledEntryId === activeBusyEntry.id ||
      handledStallIds.has(activeBusyEntry.id)
    : fallbackStalled;
  const serverBusy = threadBusy(liveThread) && !activeTargetStalled;
  const busy = activeOutgoing.length > 0 || (serverBusy && !stopping);
  // Keep Create, Discard, and Format locked through Stop + refresh, and if Stop fails.
  const turnActive = activeOutgoing.length > 0 || serverBusy || stopping;
  const canStop = busy && !stopping;
  const hasVisibleHistory =
    all.length > 0 || visibleOutgoing.length > 0 || !!draft;
  const loadingHistory =
    !hasVisibleHistory &&
    (denied
      ? query.isFetching
      : !thread
        ? query.isPending || query.isFetching
        : !!thread.empty && query.isFetching);
  const loadFailed = !hasVisibleHistory && query.isError && !query.isFetching;
  const mentionTokenMatch = useMemo(
    () => (!open || loadFailed ? null : libraryMentionToken(q, caret)),
    [open, loadFailed, q, caret],
  );
  const mentionQuery = mentionTokenMatch?.query ?? null;
  const mentionMenuOff =
    mentionTokenMatch !== null &&
    dismissedMentions.some((d) => d.at === mentionTokenMatch.start);
  const mentionLoadingBus =
    canReadBus && (busRolesQ.isPending || busAgentsQ.isPending);
  const mentionFound = useMemo(() => {
    if (mentionQuery === null || mentionMenuOff) return null;
    const matched = matchLibraryMentionPool(mentionPool, mentionQuery);
    if (matched === null) return null;
    if (matched.length > 0) return { matches: matched, loading: false };
    if (mentionQuery.trim() !== "" && mentionLoadingBus) {
      return { matches: matched, loading: true };
    }
    if (mentionQuery.trim() !== "") return { matches: matched, loading: false };
    return null;
  }, [mentionQuery, mentionMenuOff, mentionPool, mentionLoadingBus]);
  const mentionMatches = mentionFound?.matches ?? [];
  const mentionMenuOpen = mentionMatches.length > 0;
  const activeMentionIdx = mentionMenuOpen
    ? Math.min(activeMentionOpt, mentionMatches.length - 1)
    : 0;
  const unnamedCount = useMemo(
    () =>
      (busAgentsQ.data?.agents ?? []).filter(
        (a) => a.state === "live" && a.unnamed === true && !a.role,
      ).length,
    [busAgentsQ.data?.agents],
  );
  const dismissMention = useCallback(() => {
    if (mentionTokenMatch && !mentionMenuOff) {
      setDismissedMentions((cur) => [...cur, { at: mentionTokenMatch.start }]);
    }
  }, [mentionTokenMatch, mentionMenuOff]);
  const empty =
    !denied &&
    !isPlaceholder &&
    !query.isFetching &&
    !query.isError &&
    !!thread?.empty &&
    !hasVisibleHistory;
  const hasEarlier =
    !denied &&
    !isPlaceholder &&
    (!noEarlier || merged.reset) &&
    !!thread?.hasEarlier;

  // Prune outgoing entries once the server thread reflects their confirmed entry id
  // (also re-runs when serverId is populated after GET already included it).
  const syncedKey = all.map((e) => e.id).join("\0");
  const pendingServerIdsKey = outgoing
    .filter((m) => !!m.serverId)
    .map((m) => `${m.key}:${m.serverId}`)
    .join("\0");
  useEffect(() => {
    if (!syncedKey || !pendingServerIdsKey) return;
    const ids = new Set(syncedKey.split("\0"));
    setOutgoing((prev) => {
      const removed = prev.filter((m) => m.serverId && ids.has(m.serverId));
      if (removed.length === 0) return prev;
      revokeOutgoingPictures(removed);
      return prev.filter((m) => !m.serverId || !ids.has(m.serverId));
    });
  }, [syncedKey, pendingServerIdsKey]);

  // Clear client stall banner and handled stall ids once entries finish/fail or thread is idle.
  useEffect(() => {
    if (stalledEntryId) {
      const target = all.find((e) => e.id === stalledEntryId);
      if (
        !target ||
        target.status === "answered" ||
        target.status === "failed"
      ) {
        setStalledEntryId(null);
      }
    }
    if (handledStallIds.size > 0) {
      const byId = new Map(all.map((e) => [e.id, e]));
      let changed = false;
      const kept = new Set<string>();
      for (const id of handledStallIds) {
        const target = byId.get(id);
        if (
          target &&
          (target.status === "working" ||
            target.status === "delivered" ||
            target.status === "queued" ||
            id === stalledEntryId)
        ) {
          kept.add(id);
        } else {
          changed = true;
        }
      }
      if (changed) setHandledStallIds(kept);
    }
    if (
      fallbackStalled &&
      (thread?.status === "answered" || thread?.status === "failed")
    ) {
      setFallbackStalled(false);
    }
  }, [all, stalledEntryId, handledStallIds, fallbackStalled, thread]);

  // Stall escape hatch (#6025): if a confirmed send, running turn, queued-only
  // snapshot, or fallback busy state shows zero progress past stallTimeoutMs,
  // surface a clear error with Retry and stop it once per run ID.
  const confirmedOutgoingSig = activeOutgoing
    .filter((m) => !!m.serverId)
    .map((m) => `${m.key}:${m.serverId}:${m.serverStatus ?? ""}`)
    .join("|");
  const queuedSig = queuedEntries.map((e) => e.id).join(",");
  const activeServerTargetId =
    !stopping && serverBusy
      ? activeBusyEntry
        ? !handledStallIds.has(activeBusyEntry.id)
          ? activeBusyEntry.id
          : null
        : !fallbackStalled
          ? "__fallback__"
          : null
      : null;
  const progressSignature =
    activeServerTargetId === "__fallback__"
      ? `fallback:${thread?.status ?? ""}:${thread?.steps.join("\0") ?? ""}`
      : activeServerTargetId && activeBusyEntry
        ? `run:${activeBusyEntry.id}:${activeBusyEntry.status ?? ""}:${thread?.steps.join("\0") ?? ""}:q:${queuedSig}`
        : confirmedOutgoingSig
          ? `sync:${confirmedOutgoingSig}`
          : null;
  const confirmedOutgoingKeys = activeOutgoing
    .filter((m) => !!m.serverId)
    .map((m) => m.key);
  const confirmedOutgoingKeysRef = useRef<number[]>([]);
  confirmedOutgoingKeysRef.current = confirmedOutgoingKeys;

  useEffect(() => {
    if (!progressSignature) return;
    const timerScope = scopeKey;
    const timerGen = currentLibraryThreadCacheGeneration();
    const timerEpoch = requestEpochRef.current;
    const guard = { scope: timerScope, gen: timerGen, epoch: timerEpoch };
    const timer = setTimeout(() => {
      if (isStaleRequest(timerScope, timerGen, timerEpoch)) return;
      if (activeServerTargetId === "__fallback__") {
        setFallbackStalled(true);
        void runTrackedAutoStop(undefined, guard);
        return;
      }
      if (activeServerTargetId) {
        setHandledStallIds((prev) => {
          const next = new Set(prev);
          next.add(activeServerTargetId);
          return next;
        });
        setStalledEntryId(activeServerTargetId);
        void runTrackedAutoStop(undefined, guard);
        return;
      }
      const stalledKeys = confirmedOutgoingKeysRef.current;
      if (stalledKeys.length > 0) {
        const keySet = new Set(stalledKeys);
        setOutgoing((o) =>
          o.map((m) =>
            keySet.has(m.key)
              ? {
                  ...m,
                  serverId: undefined,
                  serverStatus: undefined,
                  reconciling: true,
                  failed:
                    "This is taking longer than expected. Your message is kept.",
                }
              : m,
          ),
        );
        setFailedNotice(stalledKeys[stalledKeys.length - 1]);
        void runTrackedAutoStop(
          () => {
            setOutgoing((o) =>
              o.map((m) =>
                keySet.has(m.key) ? { ...m, reconciling: false } : m,
              ),
            );
          },
          guard,
          () => {
            setOutgoing((o) =>
              o.map((m) =>
                keySet.has(m.key) && m.reconciling
                  ? { ...m, reconciling: false }
                  : m,
              ),
            );
          },
        );
      }
    }, stallTimeoutMs);
    return () => clearTimeout(timer);
  }, [
    progressSignature,
    activeServerTargetId,
    stallTimeoutMs,
    scopeKey,
    isStaleRequest,
    runTrackedAutoStop,
  ]);

  const showEarlier = async () => {
    if (all.length === 0) return;
    const before = Math.min(...all.map((e) => e.seq));
    const reqScope = scopeKey;
    const reqGen = currentLibraryThreadCacheGeneration();
    const reqEpoch = requestEpochRef.current;
    try {
      const page = await earlierThread(before);
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      const el = trail.current;
      // Measure right before prepending so any intervening send/failure scroll is preserved.
      if (el) {
        pendingPrepend.current = { fromEnd: el.scrollHeight - el.scrollTop };
      }
      setRetained((now) => {
        const base =
          thread && !thread.empty
            ? mergeHistory(now, thread.entries).entries
            : now;
        const knownIds = new Set(base.map((e) => e.id));
        return [...page.entries.filter((e) => !knownIds.has(e.id)), ...base];
      });
      if (!page.hasEarlier) setNoEarlier(true);
    } catch (err) {
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      fail(err, "Couldn’t load earlier messages.");
    }
  };

  const trail = useRef<HTMLDivElement>(null);
  const pendingPrepend = useRef<{ fromEnd: number } | null>(null);
  const failedRows = useRef(new Map<number, HTMLDivElement>());
  const redraftActs = useRef<HTMLDivElement>(null);
  const prompt = useRef<HTMLTextAreaElement>(null);
  const [promptShown, setPromptShown] = useState(false);
  const setPrompt = useCallback((el: HTMLTextAreaElement | null) => {
    prompt.current = el;
    setPromptShown(!!el);
  }, []);
  const mirrorSyncRef = useRef<(() => void) | null>(null);
  const pendingCaretRef = useRef<number | null>(null);
  const close = useRef<HTMLButtonElement>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const keyboard = useKeyboardRoom(open, trail, prompt);
  const composerAutoGrow = useComposerAutoGrow({
    textareaRef: prompt,
    mounted: open && promptShown,
    value: q,
    keyboard,
    onLayoutSync: () => mirrorSyncRef.current?.(),
  });
  useLayoutEffect(() => {
    const pos = pendingCaretRef.current;
    if (pos === null) return;
    const ta = prompt.current;
    if (!ta || ta.value !== q) return;
    pendingCaretRef.current = null;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(pos, pos);
  }, [q]);
  const newest = thread?.entries.at(-1)?.seq;
  const newestStatus = thread?.entries.at(-1)?.status;
  const newestOutgoing = outgoing.at(-1)?.key;
  // The portal mounts the trail a commit after `open`.
  const [trailShown, setTrailShown] = useState(false);
  const setTrail = useCallback((el: HTMLDivElement | null) => {
    trail.current = el;
    setTrailShown(!!el);
  }, []);
  // Preserve viewport anchor synchronously when Show earlier messages prepends rows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: run when retained history updates
  useLayoutEffect(() => {
    const pending = pendingPrepend.current;
    if (!pending) return;
    pendingPrepend.current = null;
    const el = trail.current;
    if (el) el.scrollTop = el.scrollHeight - pending.fromEnd;
  }, [retained]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll to the newest part when the conversation changes
  useLayoutEffect(() => {
    pendingPrepend.current = null;
    const el = trail.current;
    if (el) el.scrollTop = el.scrollHeight;
    const body = el?.closest(".oa-lib-body");
    if (body && body.scrollHeight > body.clientHeight) {
      body.scrollTop = body.scrollHeight;
    }
    if (picked) redraftActs.current?.scrollIntoView?.({ block: "nearest" });
  }, [
    trailShown,
    who.audience,
    newest,
    newestStatus,
    thread?.status,
    thread?.steps.length,
    thread?.draft?.revision,
    outgoing.length,
    newestOutgoing,
    answer,
    picked,
    failure,
  ]);
  // #5999: marking an outgoing message failed does not change outgoing.length;
  // scroll its alert row (with Retry and Dismiss) cleanly into view once.
  useLayoutEffect(() => {
    if (failedNotice === null) return;
    pendingPrepend.current = null;
    const el = trail.current;
    const row = failedRows.current.get(failedNotice);
    if (row) {
      revealFailedRow(el, row);
    } else if (el) {
      el.scrollTop = el.scrollHeight;
      const body = el.closest(".oa-lib-body");
      if (body && body.scrollHeight > body.clientHeight) {
        body.scrollTop = body.scrollHeight;
      }
    }
  }, [failedNotice]);

  // #6025: scroll a stalled server turn's Retry row cleanly into view once.
  useLayoutEffect(() => {
    if (!stalledEntryId && !fallbackStalled) return;
    pendingPrepend.current = null;
    const el = trail.current;
    const row = stalledRowRef.current;
    if (row) {
      revealFailedRow(el, row);
    } else if (el) {
      el.scrollTop = el.scrollHeight;
      const body = el.closest(".oa-lib-body");
      if (body && body.scrollHeight > body.clientHeight) {
        body.scrollTop = body.scrollHeight;
      }
    }
  }, [stalledEntryId, fallbackStalled]);

  // Opening the panel reads the conversation. The dot goes at once.
  const unread = !isPlaceholder && !!thread?.unread;
  // biome-ignore lint/correctness/useExhaustiveDependencies: scopeKey tracks scopeQk identity
  useEffect(() => {
    if (!open || !unread || newest === undefined) return;
    qc.setQueryData<LibraryThread>(scopeQk, (t) =>
      t ? { ...t, unread: false } : t,
    );
    void readThreadUpTo(newest).catch(() => {});
  }, [open, unread, newest, qc, scopeKey]);

  const clearUnsentStarter = useCallback(() => {
    const active = starterDraftRef.current;
    if (active !== null && composerRef.current.q === active.starterText) {
      setQ(active.priorDraft);
      composerRef.current = {
        ...composerRef.current,
        q: active.priorDraft,
      };
    }
    starterDraftRef.current = null;
  }, []);

  useEffect(() => {
    if (!open) clearUnsentStarter();
  }, [open, clearUnsentStarter]);

  const pickMention = useCallback(
    (entry: ArtifactAgent) => {
      const ta = prompt.current;
      const focused = ta !== null && document.activeElement === ta;
      const startPos = focused ? ta.selectionStart : caret;
      const endPos = focused ? ta.selectionEnd : caret;
      const activeTok = mentionTokenMatch ?? libraryMentionToken(q, startPos);
      if (!activeTok) return;
      const {
        next,
        caret: nextCaret,
        insertedToken,
        replacedEnd,
      } = replaceLibraryMentionToken(q, activeTok.start, endPos, entry.name);
      starterDraftRef.current = null;
      composerRef.current = {
        ...composerRef.current,
        q: next,
      };
      setDismissedMentions((cur) => {
        const shifted = shiftDismissedMentions(q, next, nextCaret, cur, {
          start: activeTok.start,
          end: replacedEnd,
        }).filter((d) => d.at !== activeTok.start);
        return [...shifted, { at: activeTok.start, pick: insertedToken }];
      });
      setActiveMentionOpt(0);
      setCaret(nextCaret);
      selRef.current = { start: nextCaret, end: nextCaret };
      const exclToken = recipientExclusionToken({
        key: entry.key,
        name: entry.name,
      });
      setExcludedRecipients((prev) => {
        if (!prev.has(exclToken) && !prev.has(entry.key)) return prev;
        const updated = new Set(prev);
        updated.delete(exclToken);
        updated.delete(entry.key);
        return updated;
      });
      if (replyScopes.size > 0) {
        setReplyScopes((prev) =>
          pruneReplyScopes(next, prev, effectiveMultiWordCandidates),
        );
      }
      if (next !== q) {
        pendingCaretRef.current = nextCaret;
        setQ(next);
        if (failure) setFailure(null);
      } else if (ta) {
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(nextCaret, nextCaret);
      }
      syncViewportVar();
    },
    [
      caret,
      mentionTokenMatch,
      q,
      replyScopes.size,
      effectiveMultiWordCandidates,
      failure,
    ],
  );

  const fill = (text: string) => {
    starterDraftRef.current = null;
    composerRef.current = {
      ...composerRef.current,
      q: text,
    };
    setQ(text);
    setCaret(text.length);
    selRef.current = { start: text.length, end: text.length };
    setDismissedMentions([]);
    setActiveMentionOpt(0);
    prompt.current?.focus({ preventScroll: true });
    syncViewportVar();
  };
  const fillStarter = (text: string) => {
    const active = starterDraftRef.current;
    const priorDraft =
      active !== null && composerRef.current.q === active.starterText
        ? active.priorDraft
        : composerRef.current.q;
    starterDraftRef.current = { starterText: text, priorDraft };
    composerRef.current = {
      ...composerRef.current,
      q: text,
    };
    setQ(text);
    setCaret(text.length);
    selRef.current = { start: text.length, end: text.length };
    setDismissedMentions([]);
    setActiveMentionOpt(0);
    prompt.current?.focus({ preventScroll: true });
    syncViewportVar();
  };
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();
  const suggestSlides = slides
    ? "Create slides about recent changes"
    : "Make a page about recent changes";

  const viewOnly = `${
    destination.folderId
      ? "This folder"
      : destination.spaceId
        ? "This space"
        : "Your Library"
  } is view only.`;

  // What the latest turns offer: only the newest can be retried or saved.
  const lastAsked = [...all].reverse().find((e) => e.role === "user");
  const lastAnswer = [...all].reverse().find((e) => e.role !== "user");
  const lastDrafted = [...all].reverse().find((e) => e.drafted);

  const chips = [
    ...(destination.folderId && !folderOff && !loadFailed
      ? [
          {
            key: "folder",
            icon: <Folder aria-hidden="true" />,
            text: `${destination.label} folder`,
            remove: () => setDismissedFolder(destination.folderId ?? null),
          },
        ]
      : []),
    ...(!loadFailed
      ? activePages.map((p) => ({
          key: `page:${p.id}`,
          icon: <FileText aria-hidden="true" />,
          text: p.title,
          remove: () =>
            setDismissedPageIds((prev) =>
              prev.includes(p.id) ? prev : [...prev, p.id],
            ),
        }))
      : []),
  ];

  const draftCard = () => {
    if (!card) return null;
    const format = answer ? "doc" : (draft?.format ?? "doc");
    const title = answer ? answer.title : (draft?.title ?? "");
    const redraftTo = picked && picked !== format ? picked : null;
    const where = destination.readOnly
      ? "View only"
      : who.failed
        ? `${destination.label} · Access unavailable`
        : who.audience
          ? `${destination.label} · ${AUDIENCE_WORDS[who.audience][0]}`
          : destination.label;
    return (
      <div className="oa-lib-preview">
        <div className="oa-lib-row">
          <b>{title}</b>
          <small className="oa-lib-dim">
            Draft, not saved
            {!answer && (draft?.revision ?? 1) > 1 ? " · updated just now" : ""}
          </small>
          <select
            className="oa-lib-btn oa-lib-push"
            aria-label="Format"
            value={redraftTo ?? format}
            disabled={
              destination.readOnly || !!answer || turnActive || isPlaceholder
            }
            onChange={(e) => {
              setAgreed(null);
              setPicked(e.target.value as LibraryDraftFormat);
            }}
          >
            {[
              ...(docs ? (["doc"] as const) : []),
              "html" as const,
              ...(slides ? (["slides"] as const) : []),
            ].map((f) => (
              <option key={f} value={f}>
                {FORMAT_LABEL[f]}
              </option>
            ))}
          </select>
        </div>
        <DraftBody
          key={`${cardId}:${draft?.revision ?? 0}:${who.audience ?? ""}`}
          draft={
            answer
              ? {
                  format: "doc",
                  title,
                  content: answerPreviewContent(
                    answer.content,
                    answer.sources,
                    who.audience,
                  ),
                }
              : (draft as NonNullable<typeof draft>)
          }
        />
        {redraftTo ? (
          <div className="oa-lib-row oa-lib-acts" ref={redraftActs}>
            <small className="oa-lib-dim">
              {hosted
                ? byok
                  ? "Redrafting sends another request to your workspace key."
                  : "Redrafting uses another Assistant turn and may spend credits."
                : "Redrafting sends another request to your configured model."}
            </small>
            <button
              type="button"
              className="oa-lib-btn"
              onClick={() => setPicked(null)}
            >
              Keep {FORMAT_LABEL[format]}
            </button>
            <button
              type="button"
              className="oa-lib-btn oa-lib-solid oa-lib-push"
              disabled={blocked}
              onClick={() =>
                void send(`Redraft the draft as ${FORMAT_LABEL[redraftTo]}`, {
                  format: redraftTo,
                })
              }
            >
              Redraft as {FORMAT_LABEL[redraftTo]}
            </button>
          </div>
        ) : (
          <div className="oa-lib-row oa-lib-acts">
            <small className="oa-lib-dim">
              <Folder aria-hidden="true" /> {where}
            </small>
            {!destination.readOnly && who.failed && (
              <div className="oa-lib-access" role="alert">
                Couldn’t verify who can access this page.{" "}
                <button
                  type="button"
                  className="oa-lib-btn"
                  onClick={who.retry}
                >
                  Retry
                </button>
              </div>
            )}
            {!destination.readOnly && needsAgreement && who.audience && (
              <label className="oa-lib-access">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(e) =>
                    setAgreed(e.target.checked ? agreeKey : null)
                  }
                />
                I understand all {AUDIENCE_WORDS[who.audience][1]} members can
                access this page.
              </label>
            )}
            <button
              type="button"
              className="oa-lib-btn oa-lib-push"
              disabled={turnActive || discarding || !!creating || isPlaceholder}
              onClick={() => void discard()}
            >
              Discard
            </button>
            <button
              type="button"
              className="oa-lib-btn oa-lib-solid"
              disabled={
                destination.readOnly ||
                turnActive ||
                discarding ||
                !!creating ||
                isPlaceholder ||
                !who.audience ||
                (needsAgreement && !checked)
              }
              onClick={() => who.audience && void create(format, who.audience)}
            >
              Create {FORMAT_LABEL[format]}
            </button>
          </div>
        )}
      </div>
    );
  };

  const saveAsPage = (e: LibraryThreadEntry) => {
    const asked =
      typeof e.replyTo === "number"
        ? all.find((a) => a.role === "user" && a.seq === e.replyTo)
        : undefined;
    const line =
      (asked?.body ?? "Saved answer").split(/\r?\n/, 1)[0].trim() ||
      "Saved answer";
    const fallbackTitle =
      line.length <= 80 ? line : `${line.slice(0, 77).trim()}...`;
    const sources = (e.sources ?? []).filter(
      (s): s is LibrarySource => "id" in s,
    );
    setFailure(null);
    setAnswer({
      kind: "answer",
      entryId: e.id,
      title: e.saveTitle ?? fallbackTitle,
      content: e.body,
      sources,
    });
  };

  const saveButton = (e: LibraryThreadEntry, className: string) => (
    <button
      type="button"
      className={className}
      disabled={destination.readOnly}
      onClick={() => saveAsPage(e)}
    >
      <FileText aria-hidden="true" /> Save as page
    </button>
  );

  // Clear temporary approvalResuming flag once server thread reports busy or finishes.
  useEffect(() => {
    if (!approvalResuming) return;
    if (
      liveThread?.status === "working" ||
      liveThread?.status === "delivered" ||
      liveThread?.status === "answered" ||
      liveThread?.status === "failed"
    ) {
      setApprovalResuming(false);
    }
  }, [approvalResuming, liveThread?.status]);

  const handleApprovalDecision = useCallback(
    async (
      entryId: string,
      approval: LibraryConnectorApproval,
      decision: LibraryApprovalDecision,
    ) => {
      if (approvingByEntry[entryId]) return;
      const reqScope = scopeKey;
      const reqGen = currentLibraryThreadCacheGeneration();
      const reqEpoch = requestEpochRef.current;
      // Optimistic in-flight "Approving" state (never spoofs server confirmation).
      setApprovingByEntry((prev) => ({ ...prev, [entryId]: decision }));
      setApprovalErrors((prev) => {
        if (!(entryId in prev)) return prev;
        const next = { ...prev };
        delete next[entryId];
        return next;
      });
      try {
        const res = await decideThreadApproval({
          entryId,
          approvalId: approval.approvalId,
          connectorId: approval.connectorId,
          decision,
        });
        if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
        // Reconcile directly from the mutation response in onSuccess.
        const patchEntry = (list: readonly LibraryThreadEntry[]) =>
          list.map((item) =>
            item.id === entryId
              ? { ...item, connectorApproval: res.approval }
              : item,
          );
        qc.setQueryData<LibraryThread>(scopeQk, (prev) =>
          prev
            ? {
                ...prev,
                ...(res.resuming ? { status: "delivered" as const } : {}),
                entries: patchEntry(prev.entries),
              }
            : prev,
        );
        setRetained((prev) => patchEntry(prev));
        if (res.resuming) setApprovalResuming(true);
        if (
          res.resuming ||
          res.status === "chained" ||
          res.status === "denied"
        ) {
          void qc.invalidateQueries({ queryKey: scopeQk });
        }
      } catch (err) {
        if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
        // Roll back optimistic state cleanly and surface visible inline error feedback.
        const message =
          err instanceof ApiClientError && err.message
            ? err.message
            : errorCopy(err, "Couldn’t send your decision. Try again.");
        setApprovalErrors((prev) => ({ ...prev, [entryId]: message }));
        if (err instanceof ApiClientError && err.status === 409) {
          void qc.invalidateQueries({ queryKey: scopeQk });
        }
      } finally {
        setApprovingByEntry((prev) => {
          if (!(entryId in prev)) return prev;
          const next = { ...prev };
          delete next[entryId];
          return next;
        });
      }
    },
    [approvingByEntry, isStaleRequest, qc, scopeKey, scopeQk],
  );

  const entry = (e: LibraryThreadEntry) => {
    const saveable =
      docs &&
      !isPlaceholder &&
      e.saveable &&
      e === lastAnswer &&
      !busy &&
      !card &&
      !creating;
    if (e.made)
      return (
        <AppLink className="oa-lib-made" href={viewerPath(e.made.id)}>
          <FileText aria-hidden="true" />
          <span>
            <b>{e.made.title}</b>
            <small>
              {e.made.place ? `Created in ${e.made.place}` : "Created"} ·{" "}
              {AUDIENCE_WORDS[e.made.audience][0]}
            </small>
          </span>
          <ArrowUpRight aria-hidden="true" />
        </AppLink>
      );
    if (e.role === "agent") {
      const asked = [...all]
        .reverse()
        .find(
          (a) => a.seq < e.seq && a.sentTo?.some((s) => s.name === e.agent),
        );
      return (
        <div className="oa-lib-agent">
          <div className="oa-lib-agent-h">
            <span className="oa-lib-av" aria-hidden="true">
              {e.agent?.[0]?.toUpperCase()}
            </span>
            <b>{e.agent} replied</b>
            <small>{later(asked?.createdAt, e.createdAt)}</small>
          </div>
          <p>{e.body}</p>
          <div className="oa-lib-row">
            <button
              type="button"
              className="oa-lib-btn"
              title={
                e.agent
                  ? `Insert ${formatInlineMention(e.agent)} directly into the composer`
                  : undefined
              }
              onClick={() => {
                if (!e.agent) {
                  prompt.current?.focus({ preventScroll: true });
                  return;
                }
                const target: LibraryThreadTarget = e.agentNamespace
                  ? // Preserve exact sender namespace so replies never cross projects (#6043).
                    { name: e.agent, namespace: e.agentNamespace }
                  : (() => {
                      const matches = mentionPool.filter(
                        (p) =>
                          p.key !== HOSTED_AI_AGENT_KEY &&
                          p.name.toLowerCase() === e.agent?.toLowerCase(),
                      );
                      const uniqueMatch =
                        matches.length === 1 ? matches[0] : undefined;
                      return {
                        name: uniqueMatch?.name ?? e.agent,
                        ...(uniqueMatch?.namespace
                          ? { namespace: uniqueMatch.namespace }
                          : {}),
                      };
                    })();
                const { next, caret: nextCaret } = insertInlineMention(
                  q,
                  target.name,
                  effectiveMultiWordCandidates,
                );
                setReplyScopes((prev) => {
                  const updated = new Map(prev);
                  updated.set(target.name.toLowerCase(), target);
                  return updated;
                });
                const targetToken = mentionExclusionToken(target.name);
                setExcludedRecipients((prev) => {
                  if (!prev.has(targetToken)) return prev;
                  const updated = new Set(prev);
                  updated.delete(targetToken);
                  return updated;
                });
                setCaret(nextCaret);
                selRef.current = { start: nextCaret, end: nextCaret };
                setActiveMentionOpt(0);
                if (next !== q) {
                  pendingCaretRef.current = nextCaret;
                  setQ(next);
                  if (failure) setFailure(null);
                } else {
                  const ta = prompt.current;
                  if (ta) {
                    ta.focus({ preventScroll: true });
                    ta.setSelectionRange(nextCaret, nextCaret);
                  }
                }
                syncViewportVar();
              }}
            >
              Reply to {e.agent}
            </button>
            {docs && e.saveable && !card && saveButton(e, "oa-lib-btn")}
          </div>
        </div>
      );
    }
    if (e.role === "assistant") {
      const read = e.steps?.filter((s) => s.startsWith("Read")).length ?? 0;
      if (foundNothing(e)) {
        const asked = all.find((a) => a.seq === e.replyTo)?.body;
        return (
          <div className="oa-lib-none">
            <Markdown body={e.body} />
            {e.closestPage && (
              <>
                <small>Closest page</small>
                <a
                  href={viewerPath(e.closestPage.id)}
                  target="_blank"
                  rel="noopener"
                >
                  <BookOpen aria-hidden="true" />
                  <span>{e.closestPage.title}</span>
                  <ArrowUpRight aria-hidden="true" />
                </a>
              </>
            )}
            <div className="oa-lib-row">
              {e.searchTerm && (
                <button
                  type="button"
                  className="oa-lib-btn"
                  onClick={() => fill(`Search for ${e.searchTerm}`)}
                >
                  <Search aria-hidden="true" /> Search “{e.searchTerm}”
                </button>
              )}
              <button
                type="button"
                className="oa-lib-btn"
                onClick={() => fill("Ask ")}
              >
                <Bot aria-hidden="true" /> Ask an agent
              </button>
              {asked && (
                <button
                  type="button"
                  className="oa-lib-btn"
                  onClick={() => fill(`Draft a page about: ${asked}`)}
                >
                  <FileText aria-hidden="true" /> Draft this page
                </button>
              )}
            </div>
          </div>
        );
      }
      if (e.drafted && e !== lastDrafted && draft) {
        return (
          <div className="oa-lib-did">
            <FileText aria-hidden="true" /> Draft replaced by the one below
          </div>
        );
      }
      const parentAsk =
        typeof e.replyTo === "number"
          ? all.find((a) => a.role === "user" && a.seq === e.replyTo)
          : undefined;
      if (e.connectorApproval) {
        const approval = e.connectorApproval;
        const pendingDecision = approvingByEntry[e.id] ?? null;
        const inlineError = approvalErrors[e.id] ?? null;
        const retryText = approval.retryPrompt ?? parentAsk?.body;
        const showLeadIn =
          pendingDecision !== null || approval.state === "pending";
        return (
          <>
            {showLeadIn && e.body.trim() && (
              <div className="oa-lib-reply">
                <Markdown body={e.body} />
              </div>
            )}
            <LibraryConnectorApprovalCard
              approval={approval}
              pendingDecision={pendingDecision}
              inlineError={inlineError}
              onDecide={(decision) =>
                void handleApprovalDecision(e.id, approval, decision)
              }
              onRetry={
                retryText
                  ? () => {
                      void send(retryText);
                    }
                  : undefined
              }
            />
          </>
        );
      }
      const connectorSteps = (e.steps ?? []).filter(
        (s) => s.startsWith("Checked ") || s.startsWith("Completed "),
      );
      return (
        <>
          {read > 0 && (
            <div className="oa-lib-did">
              <Check aria-hidden="true" /> Read {read}{" "}
              {read === 1 ? "page" : "pages"}
            </div>
          )}
          {connectorSteps.length > 0 && (
            <ul className="oa-lib-steps">
              {connectorSteps.map((s) => (
                <li key={s}>
                  <Check aria-hidden="true" />
                  <span>{s}</span>
                </li>
              ))}
            </ul>
          )}
          {(identity || (frontierOn && hosted && !byok && e.model)) && (
            <div className="oa-lib-asst-turn-h">
              {identity && (
                <>
                  <AssistantMark avatar={identity.avatar} size="sm" />
                  <b>{displayHandle}</b>
                </>
              )}
              {frontierOn && hosted && !byok && e.model && (
                <HostedAiModelBadge hosted={hosted} model={e.model} />
              )}
            </div>
          )}
          <div className="oa-lib-reply">
            <Markdown body={e.body} />
            {e.sources?.map((s) =>
              "id" in s ? (
                <a
                  key={s.id}
                  href={viewerPath(s.id)}
                  target="_blank"
                  rel="noopener"
                >
                  <BookOpen aria-hidden="true" />
                  <span>{s.title}</span>
                  <ArrowUpRight aria-hidden="true" />
                </a>
              ) : null,
            )}
          </div>
          {connectorsOn && e.connectorPrompt && (
            <ConnectorRecovery
              prompt={e.connectorPrompt}
              returnTo={libraryReturnTo}
            />
          )}
          {parentAsk?.sentTo?.map((s) =>
            s.state === "delivered" ? (
              <div className="oa-lib-receipt" key={s.name}>
                <Check aria-hidden="true" />
                <span>Delivered to {s.name}</span>
              </div>
            ) : s.state === "queued" || s.state === "away" ? (
              <div className="oa-lib-away" key={s.name}>
                <Clock aria-hidden="true" />
                <span>{s.name} is away. They get it when they are back.</span>
              </div>
            ) : null,
          )}
          {e.sources?.some((s) => "gone" in s) && (
            <div className="oa-lib-gone">
              <Lock aria-hidden="true" />
              <span>A page you can no longer open</span>
            </div>
          )}
          {saveable && (
            <>
              {saveButton(e, "oa-lib-btn oa-lib-save")}
              {destination.readOnly && (
                <div className="oa-lib-meta">{viewOnly}</div>
              )}
            </>
          )}
        </>
      );
    }
    // The member's own message and what became of it.
    const isLast = e === lastAsked;
    const postSent = postSentOutcomes.current.get(e.id);
    const effectiveSentTo = (() => {
      const serverSent = e.sentTo ?? [];
      if (!postSent?.length) return serverSent;
      const merged = serverSent.map((s) => {
        if (s.state !== "pending") return s;
        const postUncertain = postSent.find(
          (p) => p.state === "uncertain" && samePeerTarget(p, s),
        );
        return postUncertain
          ? {
              ...s,
              state: "uncertain",
              ...(postUncertain.namespace
                ? { namespace: postUncertain.namespace }
                : {}),
              ...(postUncertain.error ? { error: postUncertain.error } : {}),
            }
          : s;
      });
      for (const p of postSent) {
        if (p.state !== "failed" && p.state !== "uncertain") continue;
        if (!merged.some((s) => samePeerTarget(s, p))) {
          merged.push(p);
        }
      }
      return merged;
    })();
    const isPeerEntry = e.status === "sent" || effectiveSentTo.length > 0;
    const isStalled = stalledEntryId === e.id && !isPeerEntry;
    const stopped =
      !isStalled &&
      !(fallbackStalled && !stalledEntryId) &&
      (e.status === "stopped" ||
        (stopping && (e === running || e.status === "queued")));
    const lastStopped = stopped && isLast && !busy;
    const sentShownOnReply =
      !!e.sentTo?.length &&
      all.some((r) => r.role === "assistant" && r.replyTo === e.seq);
    const entryPics = (e.pictures ?? []).map((p) => ({
      id: p.id,
      src: libraryPictureUrl(p.id),
      alt: p.alt,
    }));
    const imageOnly = entryPics.length > 0 && !e.body.trim();
    const retryServerEntry = (target: LibraryThreadEntry) => {
      const retryPics: OptimisticPicture[] | undefined = target.pictures?.length
        ? target.pictures.map((p) => ({
            id: p.id,
            src: libraryPictureUrl(p.id),
            alt: p.alt,
          }))
        : undefined;
      void send(
        target.body,
        {
          ...(sentContext.current.has(target.id)
            ? { context: sentContext.current.get(target.id) }
            : {}),
          ...(target.pictures?.length ? { retryEntryId: target.id } : {}),
        },
        { isRetry: true, optimisticPictures: retryPics },
      );
    };
    return (
      <>
        <div
          className={`oa-lib-bubble${
            imageOnly
              ? " oa-lib-bubble-image-only"
              : entryPics.length > 0
                ? " oa-lib-bubble-with-pics"
                : ""
          }`}
        >
          {entryPics.length > 0 && (
            <PictureThumbs
              pics={entryPics}
              who={{ name: "You", when: dayLabel(e.createdAt) }}
            />
          )}
          {e.body.trim() ? (
            entryPics.length > 0 ? (
              <span className="oa-lib-bubble-text">{e.body}</span>
            ) : (
              e.body
            )
          ) : null}
        </div>
        {!isStalled && !stopping && e.status === "delivered" && (
          <>
            <div className="oa-lib-receipt">
              <Check aria-hidden="true" />
              <span>Delivered</span>
            </div>
            <ul className="oa-lib-steps" role="status">
              <li className="now">
                <i className="oa-lib-spin" />
                <span>Working on it…</span>
              </li>
            </ul>
          </>
        )}
        {!isStalled && !stopping && e.status === "queued" && (
          <div className="oa-lib-receipt">
            <Clock aria-hidden="true" />
            <span>Queued. Goes next.</span>
          </div>
        )}
        {!isStalled && !stopping && e.status === "working" && (
          <ul className="oa-lib-steps" role="status">
            {(thread?.steps.length ? thread.steps : ["Working on it…"]).map(
              (s, i, list) => {
                const now = i === list.length - 1;
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: steps only append
                  <li key={i} className={now ? "now" : "done"}>
                    {now ? (
                      <i className="oa-lib-spin" />
                    ) : (
                      <Check aria-hidden="true" />
                    )}
                    <span>{now ? nowStep(s) : s}</span>
                  </li>
                );
              },
            )}
          </ul>
        )}
        {isStalled && (
          <div
            className="oa-lib-result"
            role="alert"
            ref={(el) => {
              stalledRowRef.current = el;
            }}
          >
            <CircleAlert aria-hidden="true" />
            <span>
              This is taking longer than expected. Your message is kept.
            </span>
            <button
              type="button"
              className="oa-lib-btn oa-lib-push"
              disabled={busy || retryInFlight || stopping || isAutoStopping}
              onClick={() => {
                setStalledEntryId(null);
                retryServerEntry(e);
              }}
            >
              Retry
            </button>
          </div>
        )}
        {!sentShownOnReply &&
          effectiveSentTo.map((s) =>
            s.state === "delivered" ? (
              <div
                className="oa-lib-receipt"
                key={`${s.namespace ?? ""}:${s.name}`}
              >
                <Check aria-hidden="true" />
                <span>Delivered to {s.name}</span>
              </div>
            ) : s.state === "queued" || s.state === "away" ? (
              <div
                className="oa-lib-away"
                key={`${s.namespace ?? ""}:${s.name}`}
              >
                <Clock aria-hidden="true" />
                <span>{s.name} is away. They get it when they are back.</span>
              </div>
            ) : s.state === "uncertain" ? (
              <div
                className="oa-lib-away"
                key={`${s.namespace ?? ""}:${s.name}`}
              >
                <CircleAlert aria-hidden="true" />
                <span>
                  {s.error ?? `Couldn't confirm delivery to @${s.name}.`}
                </span>
              </div>
            ) : s.state === "failed" ? (
              <div
                className="oa-lib-result"
                role="alert"
                key={`${s.namespace ?? ""}:${s.name}`}
              >
                <CircleAlert aria-hidden="true" />
                <span>{s.error ?? `Couldn't send to @${s.name}.`}</span>
                <button
                  type="button"
                  className="oa-lib-btn oa-lib-push"
                  disabled={retryInFlight || stopping || isAutoStopping}
                  onClick={() =>
                    void send(
                      e.body,
                      {
                        targets: [
                          {
                            name: s.name,
                            ...(s.namespace ? { namespace: s.namespace } : {}),
                          },
                        ],
                      },
                      { isRetry: true },
                    )
                  }
                >
                  Retry {s.name}
                </button>
              </div>
            ) : null,
          )}
        {lastStopped && (
          <div className="oa-lib-stopped">
            <Square aria-hidden="true" />
            <span>Stopped. Nothing was saved.</span>
            <button
              type="button"
              className="oa-lib-btn oa-lib-push"
              disabled={busy || retryInFlight || stopping || isAutoStopping}
              onClick={() => retryServerEntry(e)}
            >
              Try again
            </button>
          </div>
        )}
        {e.status === "failed" && (
          <div className="oa-lib-result" role="alert">
            <CircleAlert aria-hidden="true" />
            <span>
              {e.error ?? "Assistant couldn’t finish. Your message is kept."}
            </span>
            {isLast && (
              <button
                type="button"
                className="oa-lib-btn oa-lib-push"
                disabled={busy || retryInFlight || stopping || isAutoStopping}
                onClick={() => retryServerEntry(e)}
              >
                Retry
              </button>
            )}
          </div>
        )}
      </>
    );
  };

  let day = "";
  // The draft follows the reply that made it; otherwise it closes the thread.
  const cardAfter = answer
    ? answer.entryId
    : all.some((e) => e === lastDrafted)
      ? lastDrafted?.id
      : null;

  const pillState = busy ? "working" : liveThread?.unread ? "new reply" : null;

  const firstActiveOutgoingKey = activeOutgoing.find(
    (m) => !m.to && !m.targets?.length,
  )?.key;
  const hasRunningServerTurn =
    !!running &&
    stalledEntryId !== running.id &&
    !handledStallIds.has(running.id) &&
    !stopping;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          clearUnsentStarter();
          setAgreed(null);
          setPicked(null);
        }
        onOpenChange(next);
      }}
    >
      {!open && (
        <div className="oa-lib-space" style={column} data-library-assistant="">
          {(!hidden || activePages.length > 0) && (
            <button
              ref={pill}
              type="button"
              className="oa-lib-open"
              data-above-selection={
                hidden && activePages.length > 0 ? "" : undefined
              }
              aria-haspopup="dialog"
              aria-label={
                identity?.handle
                  ? pillState
                    ? `Open ${displayHandle}, ${pillState}`
                    : `Open ${displayHandle}`
                  : pillState
                    ? `Open Assistant, ${pillState}`
                    : "Open Assistant"
              }
              onClick={() => onOpenChange(true)}
            >
              <AssistantMark
                avatar={identity?.avatar}
                size={identity ? "22" : undefined}
              />
              {displayHandle}
              {pillState === "working" ? (
                <i className="oa-lib-spin" />
              ) : pillState ? (
                <i className="oa-lib-dot" />
              ) : (
                <ArrowUpRight aria-hidden="true" />
              )}
              <span className="oa-lib-rim" aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      <Dialog.Portal>
        <Dialog.Overlay className="oa-lib-veil" />
        <Dialog.Content
          className={`oa-lib-panel oa-lib-thread${dragging ? " is-drag" : ""}`}
          style={column}
          data-keyboard={keyboard || undefined}
          data-library-assistant-drop="true"
          aria-describedby={undefined}
          onDragEnter={(e) => {
            if (!isExternalFileDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            if (targetingPeer || loadFailed) return;
            dragDepth.current += 1;
            setDragging(true);
          }}
          onDragOver={(e) => {
            if (!isExternalFileDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
          }}
          onDragLeave={(e) => {
            e.stopPropagation();
            if (dragDepth.current > 0) {
              dragDepth.current -= 1;
              if (dragDepth.current === 0) setDragging(false);
            }
          }}
          onDrop={(e) => {
            dragDepth.current = 0;
            setDragging(false);
            if (!isExternalFileDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            const files = e.dataTransfer?.files ? filesOf(e.dataTransfer) : [];
            if (files.length && !targetingPeer && !loadFailed) {
              void pics.add(files);
            }
          }}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (prompt.current ?? close.current)?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            pill.current?.focus({ preventScroll: true });
          }}
          onInteractOutside={(e) => {
            if (
              (e.target as Element | null)?.closest?.(
                "[data-notify-menu], [data-mention-menu]",
              )
            ) {
              e.preventDefault();
            }
          }}
          onEscapeKeyDown={(e) => {
            // Escape closes open popovers, menus, or picture lightbox first.
            if (mentionFound) {
              e.preventDefault();
              dismissMention();
              return;
            }
            if (
              document.querySelector(".oa-lib-panel .oa-ai-mp-menu") ||
              document.querySelector("[data-notify-menu]") ||
              document.querySelector("[data-mention-menu]") ||
              document.querySelector("[data-lightbox]")
            )
              e.preventDefault();
          }}
        >
          <div className="oa-lib-body">
            <header>
              {identity ? (
                <>
                  <div className="oa-lib-header-id">
                    <AssistantMark
                      avatar={identity.avatar}
                      size="lg"
                      presenceDot
                    />
                    <div className="oa-lib-header-title">
                      <Dialog.Title asChild>
                        <h3>{displayHandle}</h3>
                      </Dialog.Title>
                      <small>
                        for {ownerFirst} · {headerSubLabel}
                      </small>
                    </div>
                  </div>
                  <div className="oa-lib-header-actions">
                    <AppLink
                      href="/settings/agents#assistant"
                      className="oa-lib-personalize-link"
                      title="Customize @handle and avatar"
                      onClick={() => onOpenChange(false)}
                    >
                      <Pencil aria-hidden="true" className="size-[11px]" />
                      <span>Personalize</span>
                    </AppLink>
                    <Dialog.Close asChild>
                      <button
                        ref={close}
                        type="button"
                        className="oa-lib-quiet"
                        aria-label="Close"
                      >
                        <X aria-hidden="true" />
                      </button>
                    </Dialog.Close>
                  </div>
                </>
              ) : (
                <>
                  <AssistantMark />
                  <Dialog.Title asChild>
                    <h3>{HOSTED_AI_AGENT_HANDLE}</h3>
                  </Dialog.Title>
                  <small>Library</small>
                  <Dialog.Close asChild>
                    <button
                      ref={close}
                      type="button"
                      className="oa-lib-quiet oa-lib-push"
                      aria-label="Close"
                    >
                      <X aria-hidden="true" />
                    </button>
                  </Dialog.Close>
                </>
              )}
            </header>
            <div className="oa-lib-trail" ref={setTrail} aria-live="polite">
              {loadingHistory && (
                <div className="oa-lib-loading" role="status" aria-busy="true">
                  <div className="oa-lib-loading-head">
                    <i className="oa-lib-spin" aria-hidden="true" />
                    <span>Loading conversation…</span>
                  </div>
                  <div className="oa-lib-skel" aria-hidden="true">
                    <div className="oa-lib-skel-bubble" />
                    <div className="oa-lib-skel-lines">
                      <span
                        className="oa-lib-skel-line"
                        style={{ width: "86%" }}
                      />
                      <span
                        className="oa-lib-skel-line"
                        style={{ width: "68%" }}
                      />
                    </div>
                  </div>
                </div>
              )}
              {loadFailed && (
                <div className="oa-lib-result" role="alert">
                  <CircleAlert aria-hidden="true" />
                  <span>Couldn’t load your conversation. Nothing is lost.</span>
                  <button
                    type="button"
                    className="oa-lib-btn oa-lib-push"
                    onClick={() => void query.refetch()}
                  >
                    Retry
                  </button>
                </div>
              )}
              {hasEarlier && (
                <button
                  type="button"
                  className="oa-lib-older"
                  onClick={() => void showEarlier()}
                >
                  Show earlier messages
                </button>
              )}
              {thread?.summarized && (
                <div className="oa-lib-fold">
                  Older messages are summarized for {displayHandle}. You can
                  still read them.
                </div>
              )}
              {all.map((e) => {
                const label = dayLabel(e.createdAt);
                const head = label !== day;
                day = label;
                return (
                  <Fragment key={e.id}>
                    {head && (
                      <div className="oa-lib-day">
                        <span>{label}</span>
                      </div>
                    )}
                    {entry(e)}
                    {cardAfter === e.id && !creating && draftCard()}
                  </Fragment>
                );
              })}
              {!cardAfter && !creating && draftCard()}
              {visibleOutgoing.map((m) => {
                const isLocallyStopped =
                  !!m.stopped || (stopping && !!m.serverId && !m.failed);
                const peerNames = m.to
                  ? [m.to.name]
                  : (m.targets?.map((t) => t.name) ?? []);
                const peerLabel = peerNames.join(", ");
                const isPending = !m.failed && !isLocallyStopped;
                const isLeadWorking =
                  isPending &&
                  peerNames.length === 0 &&
                  m.serverStatus !== "queued" &&
                  !hasRunningServerTurn &&
                  m.key === firstActiveOutgoingKey;
                return (
                  <Fragment key={m.key}>
                    <div
                      className={`oa-lib-bubble${
                        m.pictures?.length && !m.text
                          ? " oa-lib-bubble-image-only"
                          : m.pictures?.length
                            ? " oa-lib-bubble-with-pics"
                            : ""
                      }`}
                    >
                      {m.pictures?.length ? (
                        <PictureThumbs
                          pics={m.pictures}
                          who={{ name: "You", when: "Just now" }}
                        />
                      ) : null}
                      {m.text ? (
                        m.pictures?.length ? (
                          <span className="oa-lib-bubble-text">{m.text}</span>
                        ) : (
                          m.text
                        )
                      ) : null}
                    </div>
                    {peerLabel && (
                      <div className="oa-lib-receipt">
                        <Bot aria-hidden="true" />
                        <span>To {peerLabel}</span>
                      </div>
                    )}
                    {isPending && peerLabel && (
                      <ul className="oa-lib-steps" role="status">
                        <li className="now">
                          <i className="oa-lib-spin" />
                          <span>Sending to {peerLabel}…</span>
                        </li>
                      </ul>
                    )}
                    {isLeadWorking && (
                      <>
                        {m.serverStatus === "delivered" && (
                          <div className="oa-lib-receipt">
                            <Check aria-hidden="true" />
                            <span>Delivered</span>
                          </div>
                        )}
                        <ul className="oa-lib-steps" role="status">
                          <li className="now">
                            <i className="oa-lib-spin" />
                            <span>Working on it…</span>
                          </li>
                        </ul>
                      </>
                    )}
                    {isPending && peerNames.length === 0 && !isLeadWorking && (
                      <div className="oa-lib-receipt" role="status">
                        {m.serverStatus === "queued" ? (
                          <>
                            <Clock aria-hidden="true" />
                            <span>Queued. Goes next.</span>
                          </>
                        ) : (
                          <>
                            <i className="oa-lib-spin" />
                            <span>Sending…</span>
                          </>
                        )}
                      </div>
                    )}
                    {isLocallyStopped && (
                      <div className="oa-lib-stopped">
                        <Square aria-hidden="true" />
                        <span>Stopped. Nothing was saved.</span>
                        <button
                          type="button"
                          className="oa-lib-btn oa-lib-push"
                          disabled={
                            !!m.reconciling ||
                            busy ||
                            retryInFlight ||
                            stopping ||
                            isAutoStopping
                          }
                          onClick={() =>
                            void send(
                              m.text,
                              {
                                ...m.extra,
                                ...(m.to ? { to: m.to } : {}),
                                ...(m.targets?.length
                                  ? { targets: m.targets }
                                  : {}),
                                ...(m.excluded?.length
                                  ? { excluded: m.excluded }
                                  : {}),
                              },
                              {
                                retryKey: m.key,
                                isRetry: true,
                                optimisticPictures: m.pictures,
                              },
                            )
                          }
                        >
                          Try again
                        </button>
                      </div>
                    )}
                    {m.failed && (
                      <div
                        className="oa-lib-result"
                        role="alert"
                        ref={(el) => {
                          if (el) failedRows.current.set(m.key, el);
                          else failedRows.current.delete(m.key);
                        }}
                      >
                        <CircleAlert aria-hidden="true" />
                        <span>{m.failed}</span>
                        <button
                          type="button"
                          className="oa-lib-btn oa-lib-push"
                          disabled={
                            !!m.reconciling ||
                            retryInFlight ||
                            stopping ||
                            isAutoStopping
                          }
                          onClick={() =>
                            void send(
                              m.text,
                              {
                                ...m.extra,
                                ...(m.to ? { to: m.to } : {}),
                                ...(m.targets?.length
                                  ? { targets: m.targets }
                                  : {}),
                                ...(m.excluded?.length
                                  ? { excluded: m.excluded }
                                  : {}),
                              },
                              {
                                retryKey: m.key,
                                isRetry: true,
                                optimisticPictures: m.pictures,
                              },
                            )
                          }
                        >
                          Retry
                        </button>
                        <button
                          type="button"
                          className="oa-lib-btn"
                          onClick={() =>
                            setOutgoing((o) => {
                              revokeOutgoingPictures(
                                o.filter((x) => x.key === m.key),
                              );
                              return o.filter((x) => x.key !== m.key);
                            })
                          }
                        >
                          Dismiss
                        </button>
                      </div>
                    )}
                  </Fragment>
                );
              })}
              {serverBusy &&
                !stopping &&
                !running &&
                activeOutgoing.length === 0 && (
                  <ul className="oa-lib-steps" role="status">
                    <li className="now">
                      <i className="oa-lib-spin" />
                      <span>Working on it…</span>
                    </li>
                  </ul>
                )}
              {fallbackStalled && !stalledEntryId && (
                <div
                  className="oa-lib-result"
                  role="alert"
                  ref={(el) => {
                    stalledRowRef.current = el;
                  }}
                >
                  <CircleAlert aria-hidden="true" />
                  <span>
                    This is taking longer than expected. Your message is kept.
                  </span>
                  <button
                    type="button"
                    className="oa-lib-btn oa-lib-push"
                    disabled={
                      busy || retryInFlight || stopping || isAutoStopping
                    }
                    onClick={() => {
                      setFallbackStalled(false);
                      if (lastAsked) {
                        const retryPics: OptimisticPicture[] | undefined =
                          lastAsked.pictures?.length
                            ? lastAsked.pictures.map((p) => ({
                                id: p.id,
                                src: libraryPictureUrl(p.id),
                                alt: p.alt,
                              }))
                            : undefined;
                        void send(
                          lastAsked.body,
                          {
                            ...(sentContext.current.has(lastAsked.id)
                              ? {
                                  context: sentContext.current.get(
                                    lastAsked.id,
                                  ),
                                }
                              : {}),
                            ...(lastAsked.pictures?.length
                              ? { retryEntryId: lastAsked.id }
                              : {}),
                          },
                          { isRetry: true, optimisticPictures: retryPics },
                        );
                      } else {
                        void query.refetch();
                      }
                    }}
                  >
                    Retry
                  </button>
                </div>
              )}
              {empty && pics.items.length === 0 && !failure && (
                <>
                  <button
                    type="button"
                    className="oa-lib-suggest"
                    onMouseDown={keepFocus}
                    onClick={() => fillStarter("What changed recently?")}
                  >
                    <CircleHelp aria-hidden="true" />
                    <span>What changed recently?</span>
                    <ArrowUpRight aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="oa-lib-suggest"
                    onMouseDown={keepFocus}
                    onClick={() => fillStarter(suggestSlides)}
                  >
                    <Presentation aria-hidden="true" />
                    <span>{suggestSlides}</span>
                    <ArrowUpRight aria-hidden="true" />
                  </button>
                </>
              )}
              {creating && (
                <div className="oa-lib-result" role="status">
                  <Clock aria-hidden="true" />
                  <span>
                    Creating {FORMAT_LABEL[creating]} in {destination.label}…
                  </span>
                </div>
              )}
              {failure && (
                <div className="oa-lib-result" role="alert">
                  <CircleAlert aria-hidden="true" />
                  <span>{failure}</span>
                </div>
              )}
            </div>
            {draft && (draft.revision ?? 1) === 1 && !answer && !busy && !q && (
              <div className="oa-lib-next">
                <button
                  type="button"
                  className="oa-lib-suggest"
                  onMouseDown={keepFocus}
                  onClick={() => fill(FOLLOW_UP)}
                >
                  <ArrowUp aria-hidden="true" />
                  <span>{FOLLOW_UP}</span>
                </button>
              </div>
            )}
            {!byok && (
              <div className="oa-lib-notice">
                <TurnCreditNotice credits={credits} refused={false} />
              </div>
            )}
            <form
              ref={composeRef}
              className={`oa-lib-compose${dragging ? " is-drag-active" : ""}`}
              onBlur={(e) => {
                const related = e.relatedTarget;
                if (e.currentTarget.contains(related)) return;
                if (document.getElementById(mentionMenuId)?.contains(related))
                  return;
                dismissMention();
              }}
              onSubmit={(e) => {
                e.preventDefault();
                void send(q, undefined, { fromComposer: true });
              }}
            >
              {chips.length > 0 && (
                <div className="oa-lib-chips">
                  {chips.map((c) => (
                    <span className="oa-lib-chip" key={c.key} title={c.text}>
                      {c.icon}
                      <span>{c.text}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${c.text}`}
                        onClick={c.remove}
                      >
                        <X aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div
                className="oa-lib-field-wrap"
                data-scroll-top={
                  composerAutoGrow.overflow.scrollTop ? "1" : "0"
                }
                data-scroll-bottom={
                  composerAutoGrow.overflow.scrollBottom ? "1" : "0"
                }
                data-overflowing={
                  composerAutoGrow.overflow.overflowing ? "1" : "0"
                }
              >
                <textarea
                  ref={setPrompt}
                  rows={1}
                  aria-label={`Message ${displayHandle}`}
                  aria-controls={mentionMenuOpen ? mentionMenuId : undefined}
                  aria-activedescendant={
                    mentionMenuOpen
                      ? `${mentionMenuId}-${activeMentionIdx}`
                      : undefined
                  }
                  placeholder={
                    busy
                      ? "Add something while it works…"
                      : empty && !loadFailed
                        ? identity
                          ? `Ask ${displayHandle} or describe a page to create…`
                          : "Ask or create something…"
                        : "Ask a follow-up…"
                  }
                  disabled={loadFailed}
                  maxLength={HOSTED_AI_ASK_PROMPT_MAX}
                  value={q}
                  className={
                    effectiveMentionPool.length > 0
                      ? "oa-lib-has-mirror"
                      : undefined
                  }
                  onFocus={(e) => {
                    syncSel(e.currentTarget);
                    setCaret(e.currentTarget.selectionStart);
                    syncViewportVar();
                  }}
                  onSelect={(e) => {
                    syncSel(e.currentTarget);
                    setCaret(e.currentTarget.selectionStart);
                  }}
                  onKeyUp={(e) => {
                    syncSel(e.currentTarget);
                    setCaret(e.currentTarget.selectionStart);
                  }}
                  onMouseUp={(e) => {
                    syncSel(e.currentTarget);
                    setCaret(e.currentTarget.selectionStart);
                  }}
                  onScroll={composerAutoGrow.handleScroll}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    const nextCaret = e.target.selectionStart;
                    const prevSel = selRef.current;
                    starterDraftRef.current = null;
                    composerRef.current = {
                      ...composerRef.current,
                      q: nextVal,
                    };
                    setDismissedMentions((cur) =>
                      shiftDismissedMentions(
                        q,
                        nextVal,
                        nextCaret,
                        cur,
                        prevSel,
                      ),
                    );
                    setQ(nextVal);
                    setCaret(nextCaret);
                    selRef.current = {
                      start: e.target.selectionStart,
                      end: e.target.selectionEnd,
                    };
                    setActiveMentionOpt(0);
                    if (replyScopes.size > 0) {
                      setReplyScopes((prev) =>
                        pruneReplyScopes(
                          nextVal,
                          prev,
                          effectiveMultiWordCandidates,
                        ),
                      );
                    }
                    if (failure) setFailure(null);
                    syncViewportVar();
                  }}
                  onPaste={(e) => {
                    const files = filesOf(e.clipboardData);
                    if (files.length > 0) {
                      e.preventDefault();
                      if (!targetingPeer && !loadFailed) void pics.add(files);
                    }
                  }}
                  onKeyDown={(e) => {
                    const composing =
                      e.nativeEvent.isComposing || e.keyCode === 229;
                    if (
                      e.key === "Backspace" &&
                      !composing &&
                      !e.shiftKey &&
                      !e.metaKey &&
                      !e.ctrlKey &&
                      !e.altKey &&
                      effectiveMentionPool.length > 0
                    ) {
                      const t = e.currentTarget;
                      const cut = libraryAtomicBackspace(
                        t.value,
                        t.selectionStart,
                        t.selectionEnd,
                        composerRecipients.matchedSpans,
                      );
                      if (cut) t.setSelectionRange(cut.start, cut.end);
                    }
                    syncSel(e.currentTarget);
                    if (mentionMenuOpen && !composing) {
                      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault();
                        const n = mentionMatches.length;
                        const step = e.key === "ArrowDown" ? 1 : n - 1;
                        setActiveMentionOpt((cur) => (cur + step) % n);
                        return;
                      }
                      if (
                        (e.key === "Enter" || e.key === "Tab") &&
                        !e.shiftKey &&
                        !e.metaKey &&
                        !e.ctrlKey &&
                        !e.altKey
                      ) {
                        e.preventDefault();
                        const picked = mentionMatches[activeMentionIdx];
                        if (picked) pickMention(picked);
                        return;
                      }
                    }
                    if (
                      mentionFound &&
                      e.key === "Escape" &&
                      !e.defaultPrevented
                    ) {
                      e.preventDefault();
                      e.stopPropagation();
                      dismissMention();
                      return;
                    }
                    if (
                      !composing &&
                      e.key === "Enter" &&
                      (e.ctrlKey || e.metaKey)
                    ) {
                      e.preventDefault();
                      e.currentTarget.form?.requestSubmit();
                    }
                  }}
                />
                {effectiveMentionPool.length > 0 && (
                  <LibraryMentionMirror
                    field={prompt}
                    text={q}
                    pool={effectiveMentionPool}
                    multiWordCandidates={effectiveMultiWordCandidates}
                    assistantHandle={identity?.handle}
                    syncRef={mirrorSyncRef}
                  />
                )}
              </div>
              {mentionFound && (
                <MentionMenu
                  id={mentionMenuId}
                  matches={mentionMatches}
                  all={mentionPool}
                  active={activeMentionIdx}
                  query={mentionQuery ?? ""}
                  loading={mentionFound.loading}
                  onPick={pickMention}
                  unnamedCount={unnamedCount}
                  anchorRef={composeRef}
                  preferAbove
                  touchFriendlyRows
                  hostedAi
                  hosted={hosted}
                  assistantHandle={identity?.handle ?? HOSTED_AI_AGENT_NAME}
                  personalCreditsLabel={
                    byok ? null : mentionCreditLabel(credits)
                  }
                  assistantCreditsRemaining={
                    byok ? undefined : credits.data?.totalRemainingCredits
                  }
                  assistantCreditWeight={modelWeightOf(
                    selectedModelFamily,
                    credits.data?.modelCreditWeights,
                  )}
                  assistantModel={selectedModelFamily}
                  onConfigureAssistant={
                    router
                      ? () => {
                          onOpenChange(false);
                          void router.navigate({ to: "/settings/agents" });
                        }
                      : undefined
                  }
                />
              )}
              <div className="oa-lib-overflow-hint" aria-live="polite">
                <ChevronsUpDown aria-hidden="true" />
                <span>{composerAutoGrow.overflow.label}</span>
              </div>
              {pics.items.length > 0 && (
                <div className="oa-lib-pic-strip">
                  <AttachedThumbs d={pics} disabled={loadFailed} />
                  <UploadStatus d={pics} />
                </div>
              )}
              {(pics.notes.length > 0 ||
                pics.failed > 0 ||
                pics.items.length >= LIBRARY_PICTURES_MAX ||
                (targetingPeer && pics.items.length > 0)) && (
                <div className="oa-lib-pic-notes">
                  <PictureNotes
                    d={pics}
                    needWords={false}
                    tooManyWord={LIBRARY_PICTURE_WORDS.tooMany}
                    maxNote={
                      pics.items.length >= LIBRARY_PICTURES_MAX &&
                      !pics.notes.includes(LIBRARY_PICTURE_WORDS.tooMany)
                        ? LIBRARY_PICTURE_WORDS.atMax
                        : undefined
                    }
                    extraMutedNote={
                      targetingPeer && pics.items.length > 0
                        ? LIBRARY_PICTURE_WORDS.agentBlocked
                        : undefined
                    }
                  />
                </div>
              )}
              <footer>
                <AttachButton
                  d={pics}
                  disabled={
                    loadFailed ||
                    pics.items.length >= LIBRARY_PICTURES_MAX ||
                    targetingPeer
                  }
                  ariaLabel={LIBRARY_PICTURE_WORDS.add}
                  title={
                    targetingPeer
                      ? LIBRARY_PICTURE_WORDS.agentBlockedTitle
                      : pics.items.length >= LIBRARY_PICTURES_MAX
                        ? LIBRARY_PICTURE_WORDS.atMaxTitle
                        : LIBRARY_PICTURE_WORDS.add
                  }
                />
                <WhoIsNotified
                  recipients={composerRecipients.recipients}
                  excluded={composerRecipients.excluded}
                  onToggle={toggleRecipient}
                  disabled={loadFailed}
                />
                {pics.items.length > 0 && (
                  <span
                    className={`oa-lib-pic-count${pics.items.length >= LIBRARY_PICTURES_MAX ? " is-max" : ""}`}
                    data-library-pic-count=""
                  >
                    {pics.items.length}/{LIBRARY_PICTURES_MAX}
                  </span>
                )}
                {byok ? (
                  <span
                    className="oa-byok-composer-cue"
                    data-byok-composer-cue=""
                  >
                    {byokComposerCueText(byok)}
                  </span>
                ) : hosted ? (
                  <HostedAiModelPicker
                    model={selectedModelFamily}
                    onChange={setComposerOverrideModel}
                    isPaidPlan={isPaidPlan}
                    canManageBilling={canManageBilling}
                    turnCredits={credits}
                    creditsRemaining={credits.data?.totalRemainingCredits}
                    weights={credits.data?.modelCreditWeights}
                  />
                ) : (
                  <HostedAiModelBadge hosted={false} model="deepseek" />
                )}
                {canStop && (
                  <button
                    type="button"
                    className="oa-lib-btn oa-lib-push"
                    onClick={() => void stop()}
                  >
                    <Square aria-hidden="true" /> Stop
                  </button>
                )}
                <button
                  type="submit"
                  className={`oa-lib-btn oa-lib-solid${canStop ? "" : " oa-lib-push"}`}
                  disabled={
                    (!q.trim() && (pics.refs.length === 0 || targetingPeer)) ||
                    !pics.ready ||
                    (targetingPeer && pics.items.length > 0) ||
                    composerRecipients.noRecipient ||
                    blocked ||
                    loadFailed
                  }
                >
                  Send
                  <ArrowUp aria-hidden="true" />
                </button>
              </footer>
            </form>
          </div>
          {dragging && (
            <div
              className="oa-lib-drop-overlay"
              data-drop-target=""
              aria-hidden="true"
            >
              <div className="oa-lib-drop-icon">
                <svg
                  viewBox="0 0 24 24"
                  width="22"
                  height="22"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="3" y="5" width="18" height="14" rx="2" />
                  <circle cx="9" cy="10" r="1.6" />
                  <path d="M4 18l5-5 4 4 3-3 4 4" />
                </svg>
              </div>
              <div className="oa-lib-drop-title">
                {LIBRARY_PICTURE_WORDS.drop}
              </div>
              <div className="oa-lib-drop-sub">
                {LIBRARY_PICTURE_WORDS.dropSub}
              </div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
