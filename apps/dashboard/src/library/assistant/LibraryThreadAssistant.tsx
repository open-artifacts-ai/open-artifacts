import {
  AI_BYOK_FLAG,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_ASK_PROMPT_MAX,
  type LibraryAudience,
  type LibraryDraftFormat,
  type LibrarySource,
  type LibraryThread,
  type LibraryThreadEntry,
  type LibraryThreadSend,
  viewerPath,
} from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  Bot,
  Check,
  CircleAlert,
  CircleHelp,
  Clock,
  FileText,
  Folder,
  Lock,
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
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { HostedAiModelBadge, HostedAiModelPicker } from "../../ai/HostedAiBits";
import { TurnCreditNotice } from "../../ai/TurnCreditNotice";
import { aiQk } from "../../api/ai";
import { byokComposerCueText } from "../../api/byok";
import { ApiClientError } from "../../api/client";
import { errorCopy } from "../../api/errorCopy";
import {
  useForgetLibraryAvailability,
  useLibraryAudience,
  useLibraryAvailability,
} from "../../api/libraryAssistant";
import {
  discardThreadDraft,
  earlierThread,
  isThreadDeniedError,
  libraryThreadQk,
  libraryThreadScopeQk,
  promoteThread,
  readThreadUpTo,
  sendThreadMessage,
  stopThread,
  threadBusy,
  useLibraryThread,
} from "../../api/libraryThread";
import {
  clearAllLibraryThreadCaches,
  currentLibraryThreadCacheGeneration,
  libraryThreadCacheScope,
} from "../../api/libraryThreadCache";
import { useTurnCredits } from "../../api/personalCredits";
import { useFlag } from "../../api/useFlag";
import { useMe } from "../../auth/useMe";
import { Markdown } from "../../viewer/comments/Markdown";
import { syncViewportVar } from "../../viewer/comments/viewport";
import { AppLink } from "../AppLink";
import {
  AssistantMark,
  AUDIENCE_WORDS,
  type LibraryDestination,
  useColumn,
  useKeyboardRoom,
} from "./LibraryAssistant";
import { DraftBody, FORMAT_LABEL } from "./LibraryDraftPreview";
import "./libraryAssistant.css";
import "./libraryThread.css";

/** A message on its way, or one that failed after the user moved on to type another. */
type Outgoing = {
  key: number;
  text: string;
  to?: string;
  extra?: Partial<LibraryThreadSend>;
  failed?: string;
};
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
}: LibraryThreadAssistantProps) {
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const hosted = me?.instance.hosted === true;
  const canManageBilling =
    hosted && (me?.user.role === "owner" || me?.user.role === "admin");
  const tier = me?.instance.billing?.tier ?? "free";
  const byokFlagOn = useFlag(AI_BYOK_FLAG);
  const avail = useLibraryAvailability();
  const byok = byokFlagOn ? (avail?.byok ?? null) : null;
  const forget = useForgetLibraryAvailability();
  const column = useColumn();
  const credits = useTurnCredits(me, canManageBilling, open && !byok);
  const blocked = !byok && credits.blocked;

  const qc = useQueryClient();
  const scope = libraryThreadCacheScope(me);
  const scopeKey = scope?.key ?? null;
  const scopeQk = libraryThreadScopeQk(scopeKey);
  const query = useLibraryThread();
  const denied = isThreadDeniedError(query.error);
  const thread = denied ? undefined : query.data;
  const isPlaceholder = !denied && query.isPlaceholderData;

  const [q, setQ] = useState("");
  const [outgoing, setOutgoing] = useState<Outgoing[]>([]);
  const [stopping, setStopping] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [creating, setCreating] = useState<LibraryDraftFormat | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [failedNotice, setFailedNotice] = useState<number | null>(null);
  const [retained, setRetained] = useState<LibraryThreadEntry[]>([]);
  const [noEarlier, setNoEarlier] = useState(false);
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
  const [agentTo, setAgentTo] = useState<string | null>(null);
  const [agreed, setAgreed] = useState<string | null>(null);
  const [picked, setPicked] = useState<LibraryDraftFormat | null>(null);
  const nextKey = useRef(0);
  const sentContext = useRef(
    new Map<string, LibraryThreadSend["context"] | undefined>(),
  );
  const composerRef = useRef({ q: "", agentTo: null as string | null });
  composerRef.current = { q, agentTo };

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const deniedRef = useRef(denied);
  deniedRef.current = denied;
  const requestEpochRef = useRef(0);
  const prevScopeKey = useRef(scopeKey);
  const scopeSwitched = prevScopeKey.current !== scopeKey;
  const currentScopeRef = useRef(scopeKey);
  currentScopeRef.current = scopeKey;

  const isStaleRequest = (
    reqScope: string | null,
    reqGen: number,
    reqEpoch: number,
  ) =>
    !mountedRef.current ||
    deniedRef.current ||
    reqScope !== currentScopeRef.current ||
    reqGen !== currentLibraryThreadCacheGeneration() ||
    reqEpoch !== requestEpochRef.current;

  const resetPanelState = useCallback(() => {
    requestEpochRef.current += 1;
    pendingPrepend.current = null;
    failedRows.current.clear();
    sentContext.current.clear();
    composerRef.current = { q: "", agentTo: null };
    setQ("");
    setAgentTo(null);
    setDismissedFolder(null);
    setDismissedPageIds([]);
    setRetained([]);
    setNoEarlier(false);
    setAnswer(null);
    setAgreed(null);
    setPicked(null);
    setOutgoing([]);
    setStopping(false);
    setDiscarding(false);
    setCreating(null);
    setFailure(null);
    setFailedNotice(null);
  }, []);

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

  // Keep seen rows across 50-row window shifts, and reset cleanly on erase or gap.
  useEffect(() => {
    if (!thread || isPlaceholder || denied) return;
    if (thread.empty) {
      setRetained([]);
      setNoEarlier(false);
      setAnswer(null);
      setAgreed(null);
      setPicked(null);
      sentContext.current.clear();
      return;
    }
    setRetained((prev) => {
      const merged = mergeHistory(prev, thread.entries);
      if (merged.reset) {
        setNoEarlier(false);
        setAnswer(null);
        setAgreed(null);
        setPicked(null);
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
    opts: { fromComposer?: boolean; retryKey?: number } = {},
  ): Promise<void> => {
    const prompt = text.trim();
    if (!prompt || blocked) return;
    const reqScope = scopeKey;
    const reqGen = currentLibraryThreadCacheGeneration();
    const reqEpoch = requestEpochRef.current;
    const fromComposer = opts.fromComposer ?? false;
    const key = nextKey.current++;
    const to =
      extra?.to?.name ?? (fromComposer ? (agentTo ?? undefined) : undefined);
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
    const storedExtra: Partial<LibraryThreadSend> = {
      ...extra,
      context,
    };
    setFailure(null);
    setOutgoing((o) => [
      ...(opts.retryKey !== undefined
        ? o.filter((m) => m.key !== opts.retryKey)
        : o),
      { key, text: prompt, to, extra: storedExtra },
    ]);
    if (fromComposer) {
      setQ("");
      setAgentTo(null);
      composerRef.current = { q: "", agentTo: null };
    }
    setAnswer(null);
    setPicked(null);
    try {
      const sent = await sendThreadMessage({
        ...extra,
        prompt,
        ...(context ? { context } : { context: undefined }),
        ...(to ? { to: { name: to } } : {}),
      });
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      if (sent?.id) sentContext.current.set(sent.id, context);
      await refresh();
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      setOutgoing((o) => o.filter((m) => m.key !== key));
    } catch (err) {
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      if (refusedHere(err)) {
        setOutgoing((o) => o.filter((m) => m.key !== key));
        return;
      }
      const fallback = "Couldn’t send. Your message is still here.";
      const message =
        err instanceof ApiClientError && err.status >= 500
          ? fallback
          : errorCopy(err, fallback);
      const untouched =
        fromComposer && !composerRef.current.q && !composerRef.current.agentTo;
      if (untouched) {
        setQ(prompt);
        setAgentTo(to ?? null);
        composerRef.current = { q: prompt, agentTo: to ?? null };
        setOutgoing((o) => o.filter((m) => m.key !== key));
        setFailure(message);
      } else {
        // Keep the failed message and its original recipient isolated from newer composer text.
        setOutgoing((o) =>
          o.map((m) => (m.key === key ? { ...m, failed: message } : m)),
        );
        setFailedNotice(key);
      }
    } finally {
      if (!isStaleRequest(reqScope, reqGen, reqEpoch)) spent();
    }
  };

  const stop = async () => {
    const reqScope = scopeKey;
    const reqGen = currentLibraryThreadCacheGeneration();
    const reqEpoch = requestEpochRef.current;
    setStopping(true);
    setFailure(null);
    try {
      await stopThread();
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      await refresh();
    } catch (err) {
      if (isStaleRequest(reqScope, reqGen, reqEpoch)) return;
      fail(err, "Couldn’t stop. It is still running.");
    } finally {
      if (!isStaleRequest(reqScope, reqGen, reqEpoch)) {
        setStopping(false);
        spent();
      }
    }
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
      if (!isStaleRequest(reqScope, reqGen, reqEpoch)) setDiscarding(false);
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
      if (!isStaleRequest(reqScope, reqGen, reqEpoch)) setCreating(null);
    }
  };

  const visibleRetained = denied || scopeSwitched ? [] : retained;
  const visibleOutgoing = denied || scopeSwitched ? [] : outgoing;
  const merged = thread
    ? isPlaceholder
      ? { entries: thread.entries, reset: false }
      : thread.empty
        ? { entries: [] as LibraryThreadEntry[], reset: true }
        : mergeHistory(visibleRetained, thread.entries)
    : { entries: visibleRetained, reset: false };
  const all = inOrder(merged.entries);
  const liveThread = isPlaceholder ? undefined : thread;
  const busy =
    visibleOutgoing.some((m) => !m.failed) ||
    (threadBusy(liveThread) && !stopping);
  // Keep Create, Discard, and Format locked through Stop + refresh, and if Stop fails.
  const turnActive =
    visibleOutgoing.some((m) => !m.failed) ||
    threadBusy(liveThread) ||
    stopping;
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
  const close = useRef<HTMLButtonElement>(null);
  const pill = useRef<HTMLButtonElement>(null);
  const keyboard = useKeyboardRoom(open, trail, prompt);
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

  const fill = (text: string) => {
    setQ(text);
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
  const running = all.find(
    (e) => e.status === "working" || e.status === "delivered",
  );

  const chips = [
    ...(agentTo
      ? [
          {
            key: "to",
            icon: <Bot aria-hidden="true" />,
            text: `To ${agentTo}`,
            remove: () => setAgentTo(null),
          },
        ]
      : []),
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
              onClick={() => {
                setAgentTo(e.agent ?? null);
                prompt.current?.focus({ preventScroll: true });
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
      return (
        <>
          {read > 0 && (
            <div className="oa-lib-did">
              <Check aria-hidden="true" /> Read {read}{" "}
              {read === 1 ? "page" : "pages"}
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
          {parentAsk?.sentTo?.map((s) =>
            s.state === "delivered" ? (
              <div className="oa-lib-receipt" key={s.name}>
                <Check aria-hidden="true" />
                <span>Delivered to {s.name}</span>
              </div>
            ) : s.state === "pending" || s.state === "queued" ? (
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
    const stopped =
      e.status === "stopped" ||
      (stopping && (e === running || e.status === "queued"));
    const lastStopped = stopped && isLast;
    const sentShownOnReply =
      !!e.sentTo?.length &&
      all.some((r) => r.role === "assistant" && r.replyTo === e.seq);
    return (
      <>
        <div className="oa-lib-bubble">{e.body}</div>
        {!stopping && e.status === "delivered" && (
          <div className="oa-lib-receipt">
            <Check aria-hidden="true" />
            <span>Delivered</span>
          </div>
        )}
        {!stopping && e.status === "queued" && (
          <div className="oa-lib-receipt">
            <Clock aria-hidden="true" />
            <span>Queued. Goes next.</span>
          </div>
        )}
        {!stopping && e.status === "working" && (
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
        {!sentShownOnReply &&
          e.sentTo?.map((s) =>
            s.state === "delivered" ? (
              <div className="oa-lib-receipt" key={s.name}>
                <Check aria-hidden="true" />
                <span>Delivered to {s.name}</span>
              </div>
            ) : s.state === "pending" || s.state === "queued" ? (
              <div className="oa-lib-away" key={s.name}>
                <Clock aria-hidden="true" />
                <span>{s.name} is away. They get it when they are back.</span>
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
              onClick={() =>
                void send(
                  e.body,
                  sentContext.current.has(e.id)
                    ? { context: sentContext.current.get(e.id) }
                    : undefined,
                )
              }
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
                onClick={() =>
                  void send(
                    e.body,
                    sentContext.current.has(e.id)
                      ? { context: sentContext.current.get(e.id) }
                      : undefined,
                  )
                }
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

  const pillState = threadBusy(liveThread)
    ? "working"
    : liveThread?.unread
      ? "new reply"
      : null;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) {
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
                pillState ? `Open Assistant, ${pillState}` : "Open Assistant"
              }
              onClick={() => onOpenChange(true)}
            >
              <AssistantMark />
              {HOSTED_AI_AGENT_HANDLE}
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
          className="oa-lib-panel oa-lib-thread"
          style={column}
          data-keyboard={keyboard || undefined}
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (prompt.current ?? close.current)?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            pill.current?.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={(e) => {
            // Escape closes the model menu first.
            if (document.querySelector(".oa-lib-panel .oa-ai-mp-menu"))
              e.preventDefault();
          }}
        >
          <div className="oa-lib-body">
            <header>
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
                  Older messages are summarized for @Assistant. You can still
                  read them.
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
              {visibleOutgoing.map((m) => (
                <Fragment key={m.key}>
                  <div className="oa-lib-bubble">{m.text}</div>
                  {m.to && (
                    <div className="oa-lib-receipt">
                      <Bot aria-hidden="true" />
                      <span>To {m.to}</span>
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
                        onClick={() =>
                          void send(
                            m.text,
                            {
                              ...m.extra,
                              ...(m.to ? { to: { name: m.to } } : {}),
                            },
                            { retryKey: m.key },
                          )
                        }
                      >
                        Retry
                      </button>
                      <button
                        type="button"
                        className="oa-lib-btn"
                        onClick={() =>
                          setOutgoing((o) => o.filter((x) => x.key !== m.key))
                        }
                      >
                        Dismiss
                      </button>
                    </div>
                  )}
                </Fragment>
              ))}
              {empty && !q && !failure && (
                <>
                  <button
                    type="button"
                    className="oa-lib-suggest"
                    onMouseDown={keepFocus}
                    onClick={() => fill("What changed recently?")}
                  >
                    <CircleHelp aria-hidden="true" />
                    <span>What changed recently?</span>
                    <ArrowUpRight aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="oa-lib-suggest"
                    onMouseDown={keepFocus}
                    onClick={() => fill(suggestSlides)}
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
              className="oa-lib-compose"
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
              <textarea
                ref={prompt}
                aria-label="Message @Assistant"
                placeholder={
                  busy
                    ? "Add something while it works…"
                    : empty && !loadFailed
                      ? "Ask or create something…"
                      : "Ask a follow-up…"
                }
                disabled={loadFailed}
                maxLength={HOSTED_AI_ASK_PROMPT_MAX}
                value={q}
                onFocus={() => syncViewportVar()}
                onChange={(e) => {
                  setQ(e.target.value);
                  syncViewportVar();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    e.currentTarget.form?.requestSubmit();
                  }
                }}
              />
              <footer>
                {byok ? (
                  <span
                    className="oa-byok-composer-cue"
                    data-byok-composer-cue=""
                  >
                    {byokComposerCueText(byok)}
                  </span>
                ) : hosted ? (
                  <HostedAiModelPicker
                    model="deepseek"
                    onChange={() => {}}
                    isPaidPlan={
                      tier === "solo" || tier === "team" || tier === "business"
                    }
                    canManageBilling={canManageBilling}
                    turnCredits={credits}
                    creditsRemaining={credits.data?.totalRemainingCredits}
                    weights={credits.data?.modelCreditWeights}
                  />
                ) : (
                  <HostedAiModelBadge hosted={false} model="deepseek" />
                )}
                {busy && threadBusy(liveThread) && (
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
                  className={`oa-lib-btn oa-lib-solid${busy && threadBusy(liveThread) ? "" : " oa-lib-push"}`}
                  disabled={!q.trim() || blocked || loadFailed}
                >
                  Send
                  <ArrowUp aria-hidden="true" />
                </button>
              </footer>
            </form>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
