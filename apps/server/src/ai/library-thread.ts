// #5948: one lasting Library conversation per member. The server keeps it, runs
// each turn apart from the request, summarizes old turns for the model, files
// agents' replies into it, and is the only source of the context a mention may
// use, and then only on a page nobody else can read.
import {
  AI_CONNECTORS_FLAG,
  type ConnectorReview,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryApprovalScope,
  type LibraryConnectorApproval,
  type LibraryDraftFormat,
  type LibraryThread,
  type LibraryThreadApprovalDecision,
  type LibraryThreadApprovalResult,
  type LibraryThreadEntry,
  type LibraryThreadPromote,
  type LibraryThreadSend,
  type LibraryThreadStatus,
  type Member,
  newId,
} from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import {
  authorizePage,
  claimLibraryPictures,
  deleteLibraryThreadPictures,
  folderTarget,
  libraryFolderName,
  libraryPageMade,
  libraryPicturesOf,
  mintHostedAiJobCaller,
  pageIsMineAlone,
  type RequestCaller,
  releaseLibraryPictures,
} from "../page-reads/index.js";
import { getSummary } from "../services/artifacts.js";
import {
  assistantSendStates,
  busOn,
  busView,
  within,
} from "../services/bus.js";
import { docsCreationEnabled } from "../services/docs-available.js";
import * as db from "../services/library-thread.js";
import { search } from "../services/search.js";
import {
  abortErrorOf,
  raceWithSignal,
  TurnCancelledError,
  TurnTimeoutError,
} from "./abort.js";
import type {
  Approval,
  DecideOutcome,
  LibrarySendLedgerRecord,
} from "./assistant-agent.js";
import { assistant } from "./assistant-stub.js";
import {
  refreshBrokerConnectorTokens,
  TRANSIENT_BROKER_REFRESH_MESSAGE,
} from "./connector-broker.js";
import { isEligibleForHostedAi } from "./eligibility.js";
import {
  answerPage,
  createLibraryPage,
  libraryAvailability,
  requireEligible,
  signPreview,
} from "./library.js";
import {
  extractLibraryMentionSites,
  type ResolvedLibraryTarget,
  resolveExplicitLibraryTargets,
  resolveLibraryMentions,
} from "./library-mentions.js";
import type { LibraryDraftBody } from "./library-preview.js";
import {
  runHostedAiTurn,
  SYNC_HTTP_MAX_STEPS,
  SYNC_HTTP_MAX_TOOL_CALLS,
  SYNC_HTTP_TOKEN_BUDGET,
  SYNC_HTTP_WALL_CLOCK_BUDGET_MS,
} from "./loop.js";
import { assertRequestedHostedModelAllowed } from "./model-policy.js";
import {
  findOtherAssistantHandles,
  getAssistantIdentity,
  isAssistantPersonalizationEnabled,
} from "./personalization.js";
import { wrapUntrustedContent } from "./tools.js";
import { estimateTokens } from "./turn-accounting.js";

type Who = {
  env: Env;
  user: Member;
  caller: RequestCaller;
  exec?: Pick<ExecutionContext, "waitUntil">;
};

const PAGE_SIZE = 50;
const SOURCES_MAX = 5;
/** Hard server-side turn timeout for Library turns (2 minutes, #6029). */
export const LIBRARY_TURN_TIMEOUT_MS = SYNC_HTTP_WALL_CLOCK_BUDGET_MS;
/** Per-call (model step / tool) timeout for Library turns (1 minute, #6029). */
export const LIBRARY_CALL_TIMEOUT_MS = 60_000;
/** Overall deadline for post-turn history compaction (1 minute, #6029). */
export const LIBRARY_COMPACT_TIMEOUT_MS = 60_000;
/** Extra buffer before DO watchdog alarm settles an unresponsive turn (#6029). */
export const LIBRARY_WATCHDOG_GRACE_MS = 30_000;
const DO_RPC_TIMEOUT_MS = 2_000;

type LibraryTurnTimeouts = {
  turnTimeoutMs: number;
  callTimeoutMs: number;
  compactTimeoutMs: number;
  runStaleMs: number;
  deliveredStaleMs: number;
  watchdogGraceMs: number;
  now: () => number;
};

const DEFAULT_TIMEOUTS: LibraryTurnTimeouts = {
  turnTimeoutMs: LIBRARY_TURN_TIMEOUT_MS,
  callTimeoutMs: LIBRARY_CALL_TIMEOUT_MS,
  compactTimeoutMs: LIBRARY_COMPACT_TIMEOUT_MS,
  runStaleMs: db.RUN_STALE_MS,
  deliveredStaleMs: db.RUN_DELIVERED_STALE_MS,
  watchdogGraceMs: LIBRARY_WATCHDOG_GRACE_MS,
  now: () => Date.now(),
};

let timeouts: LibraryTurnTimeouts = { ...DEFAULT_TIMEOUTS };

export function setLibraryThreadTimeouts(
  next?: Partial<LibraryTurnTimeouts>,
): void {
  timeouts = next ? { ...DEFAULT_TIMEOUTS, ...next } : { ...DEFAULT_TIMEOUTS };
}

export function libraryTurnWatchdogDelayMs(): number {
  return timeouts.turnTimeoutMs + timeouts.watchdogGraceMs;
}

/** In-isolate active AbortControllers scoped by tenant + userId + exact runId (#6029). */
const activeTurns = new Map<string, AbortController>();

function activeTurnKey(env: Env, userId: string, runId: string): string {
  return `${env.APP_HOST ?? ""}\0${userId}\0${runId}`;
}

function abortLocalTurn(
  env: Env,
  userId: string,
  runId: string,
  reason: Error,
): void {
  const ctrl = activeTurns.get(activeTurnKey(env, userId, runId));
  if (ctrl && !ctrl.signal.aborted) {
    ctrl.abort(reason);
  }
}

/** Recent entries stay word for word; older ones are summarized past this. */
let budget = { tokens: 8_000, keep: 8 };
export function setLibraryThreadBudget(next?: typeof budget) {
  budget = next ?? { tokens: 8_000, keep: 8 };
}

/** The flag, re-read with no stale copy: a turn may outlive it. */
export async function libraryThreadOn(env: Env, user: Member) {
  const flags = await runtimeFlags(env, user, undefined, { allowStale: false });
  return flags[HOSTED_AI_FLAG] === true && flags[LIBRARY_THREAD_FLAG] === true;
}

type ResolvedPage =
  | { kind: "ok"; id: string; title: string }
  | { kind: "omitted" }
  | { kind: "gone" };

type PageResolver = (id: string) => Promise<ResolvedPage>;

const PAGE_RESOLVE_CONCURRENCY = 12;

/** Per-request memoized, concurrency-bounded live ACL + title resolver. */
function createPageResolver(who: Who): PageResolver {
  const cache = new Map<string, Promise<ResolvedPage>>();
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active -= 1;
    const fn = queue.shift();
    if (fn) fn();
  };
  const runLimited = <T>(work: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const start = () => {
        active += 1;
        work().then(
          (val) => {
            next();
            resolve(val);
          },
          (err) => {
            next();
            reject(err);
          },
        );
      };
      if (active < PAGE_RESOLVE_CONCURRENCY) start();
      else queue.push(start);
    });

  return (id: string): Promise<ResolvedPage> => {
    let pending = cache.get(id);
    if (!pending) {
      pending = runLimited(async (): Promise<ResolvedPage> => {
        try {
          const proof = await authorizePage(who.env, who.caller, id, "view");
          if (proof.sealed) return { kind: "omitted" };
          return {
            kind: "ok",
            id,
            title: (await getSummary(who.env, proof)).title,
          };
        } catch (err) {
          if (!(err instanceof ApiError)) throw err;
          return { kind: "gone" };
        }
      });
      cache.set(id, pending);
    }
    return pending;
  };
}

/** Titles only for pages the member can still open, never private memory. */
async function sourcesFor(
  who: Who,
  ids: readonly string[],
  resolvePage: PageResolver = createPageResolver(who),
) {
  const unique = [...new Set(ids)];
  const prefetched = unique.slice(0, SOURCES_MAX).map((id) => resolvePage(id));
  // Prevent unhandled rejections if an earlier promise throws a non-ApiError.
  for (const p of prefetched) p.catch(() => {});
  const out: NonNullable<LibraryThreadEntry["sources"]> = [];
  for (const id of unique) {
    if (out.length === SOURCES_MAX) break;
    const resolved = await resolvePage(id);
    if (resolved.kind === "omitted") continue;
    out.push(
      resolved.kind === "ok"
        ? { id: resolved.id, title: resolved.title }
        : { gone: true },
    );
  }
  return out;
}

const SEARCHED_ANY = /^Searched\b/i;
const SEARCHED_QUOTED = /^Searched\s+[“"]([\s\S]*)[”"]$/i;

/**
 * Returns a verbatim single-line slice copied directly from the user's own prompt
 * matching `text` case-insensitively, or `null` if `text` contains any character,
 * symbol, emoji, or newline not present verbatim in the prompt.
 */
function verbatimPromptSlice(
  text: string,
  prompt: string | null | undefined,
  maxLen: number,
): string | null {
  if (!prompt) return null;
  const needle = text.trim();
  if (!needle || needle.length > maxLen || /[\r\n]/.test(needle)) return null;
  const lowerNeedle = needle.toLowerCase();
  const idx = prompt.toLowerCase().indexOf(lowerNeedle);
  if (idx === -1) return null;
  const slice = prompt.slice(idx, idx + needle.length);
  return slice.toLowerCase() === lowerNeedle ? slice : null;
}

async function stepLines(
  who: Who,
  steps: readonly db.ThreadStep[],
  prompt?: string | null,
  resolvePage: PageResolver = createPageResolver(who),
) {
  return Promise.all(
    steps.map(async (step) => {
      if (typeof step === "string") {
        if (SEARCHED_ANY.test(step)) {
          const m = SEARCHED_QUOTED.exec(step);
          const safe = m ? verbatimPromptSlice(m[1], prompt, 60) : null;
          return safe ? `Searched “${safe}”` : "Searched library";
        }
        return step;
      }
      const page = await resolvePage(step.read);
      return page.kind === "ok"
        ? `Read ${page.title}`
        : "Read a page that is no longer available";
    }),
  );
}

const STOP_WORDS = new Set([
  "about",
  "after",
  "before",
  "could",
  "does",
  "from",
  "have",
  "into",
  "just",
  "more",
  "most",
  "open",
  "page",
  "pages",
  "search",
  "should",
  "show",
  "some",
  "that",
  "their",
  "them",
  "there",
  "these",
  "they",
  "this",
  "what",
  "when",
  "where",
  "which",
  "while",
  "with",
  "would",
  "your",
]);

/** Real closest readable page & one real alternative search term on no-match (never invented). */
async function noMatchHints(
  who: Who,
  prompt: string,
  searched: readonly string[] | undefined,
  searchQueries: readonly string[] | undefined,
): Promise<{ closestPageId?: string; searchTerm?: string }> {
  const tried = new Set(
    (searchQueries ?? []).map((q) => q.trim().toLowerCase()).filter(Boolean),
  );
  const words = [
    ...new Set(
      (prompt.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter(
        (w) => !STOP_WORDS.has(w) && !tried.has(w),
      ),
    ),
  ];
  let closestPageId: string | undefined;
  for (const id of searched ?? []) {
    const [resolved] = await sourcesFor(who, [id]);
    if (resolved && "id" in resolved) {
      closestPageId = resolved.id;
      break;
    }
  }
  if (!closestPageId) {
    const probe = words[0];
    if (probe) {
      const fresh = await mintHostedAiJobCaller(who.env, who.user.id);
      if (fresh) {
        const res = await search(
          who.env,
          fresh.caller,
          probe,
          undefined,
          3,
          undefined,
          undefined,
          {
            excludeMemory: true,
            maxBytes: 4_000,
            credential: {
              kind: "assistant_read",
              userId: fresh.user.id,
              sessionEpoch: fresh.sessionEpoch,
            },
          },
        ).catch(() => null);
        for (const hit of res?.items ?? []) {
          const [resolved] = await sourcesFor(who, [hit.id]);
          if (resolved && "id" in resolved) {
            closestPageId = resolved.id;
            break;
          }
        }
      }
    }
  }
  // Derive searchTerm strictly from the user's own prompt (never from a model-generated
  // follow-up search query, which could contain a title that is later revoked or sealed).
  const searchTerm = words.find((w) => w.length <= 40);
  return {
    ...(closestPageId ? { closestPageId } : {}),
    ...(searchTerm ? { searchTerm } : {}),
  };
}

/** Canonical page title for a saved answer (matches `answerPage`). */
function saveTitleOf(prompt: string | null | undefined): string {
  const line =
    (prompt ?? "Saved answer").split(/\r?\n/, 1)[0].trim() || "Saved answer";
  return line.length <= 80 ? line : `${line.slice(0, 77).trim()}...`;
}

/**
 * Recovers any crashed DO turn or deadline-expired run, then advances the next
 * queued message if the thread is idle with queued work waiting (#6029).
 * Safe to call on reads and writes.
 */
export async function recoverStaleLibraryRun(
  env: Env,
  userId: string,
  exec?: Pick<ExecutionContext, "waitUntil">,
  opts?: { advance?: boolean },
): Promise<boolean> {
  let recovered = false;
  const row = await db.threadRow(env, userId);
  if (row?.run_id && env.ASSISTANT_AGENT) {
    const crashedRunId = row.run_id;
    const state = await within(
      assistant(env, userId).checkLibraryTurn(userId, crashedRunId),
      DO_RPC_TIMEOUT_MS,
    ).catch(() => null);
    if (state === "crashed") {
      recovered = await db.finishRun(env, userId, crashedRunId, {
        status: "failed",
        error: db.TURN_INTERRUPTED_ERROR,
      });
      if (recovered) {
        // Clear DO recovery marker & watchdog ONLY after D1 terminal settlement committed.
        await within(
          assistant(env, userId).clearLibraryTurnMarker(userId, crashedRunId),
          DO_RPC_TIMEOUT_MS,
        ).catch(() => {});
      }
    }
  }
  const expired = await db.expireStaleRun(env, userId, {
    now: timeouts.now(),
    runStaleMs: timeouts.runStaleMs,
    deliveredStaleMs: timeouts.deliveredStaleMs,
  });
  if (expired) recovered = true;
  let advanced = false;
  if (opts?.advance !== false) {
    const shouldAdvance =
      recovered ||
      (row !== null &&
        row.run_id === null &&
        (await db.hasQueuedEntry(env, userId)));
    if (shouldAdvance) {
      advanced = true;
      await runNext(env, userId, exec).catch((err) =>
        logWarn(
          "library_thread_advance_after_recovery_failed",
          err instanceof Error ? err.name : "unknown",
        ),
      );
    }
  }
  return recovered || advanced;
}

/** Settles a run timed out by the DO watchdog alarm and advances any queued message (#6029). */
export async function settleTimedOutLibraryTurn(
  env: Env,
  userId: string,
  runId: string,
): Promise<boolean> {
  const settled = await db.finishRun(env, userId, runId, {
    status: "failed",
    error: db.TURN_TIMEOUT_ERROR,
  });
  if (!settled) return false;
  logWarn("library_thread_watchdog_settled", "timeout");
  await runNext(env, userId).catch((err) =>
    logWarn(
      "library_thread_advance_after_watchdog_failed",
      err instanceof Error ? err.name : "unknown",
    ),
  );
  return true;
}

/** Settles a claimed run that could not start inside the DO (#6029). */
export async function settleOrphanedLibraryTurn(
  env: Env,
  userId: string,
  runId: string,
): Promise<boolean> {
  return db.finishRun(env, userId, runId, {
    status: "failed",
    error: db.TURN_FAILED_ERROR,
  });
}

const TERMINAL_SEND_STATES = new Set(["delivered", "refused", "expired"]);

export async function readLibraryThread(
  who: Who & { before?: number },
): Promise<LibraryThread> {
  const { env, user, exec } = who;
  requireEligible(env, user);
  let [row, found, sent, docs, flags, latestBefore, hasQueued] =
    await Promise.all([
      db.threadRow(env, user.id),
      db.entries(env, user.id, PAGE_SIZE + 1, who.before),
      db.sends(env, user.id),
      docsCreationEnabled(env, user, who.exec),
      runtimeFlags(env, user, who.exec, { allowStale: false }),
      who.before ? db.entries(env, user.id, PAGE_SIZE) : Promise.resolve(null),
      db.hasQueuedEntry(env, user.id),
    ]);
  const connectorsOn = flags[AI_CONNECTORS_FLAG] === true;
  if (row?.run_id || (row !== null && hasQueued)) {
    const changed = await recoverStaleLibraryRun(env, user.id, exec);
    if (changed) {
      [row, found, latestBefore] = await Promise.all([
        db.threadRow(env, user.id),
        db.entries(env, user.id, PAGE_SIZE + 1, who.before),
        who.before
          ? db.entries(env, user.id, PAGE_SIZE)
          : Promise.resolve(null),
      ]);
    }
  }
  const hasEarlier = found.length > PAGE_SIZE;
  const rows = hasEarlier ? found.slice(1) : found;
  const loadedSeqs = new Set(rows.map((r) => r.seq));
  const now = Date.now();
  // Prioritize newest unresolved sends first; assistantSendStates reconciles
  // every chunk of 50 so older rows can never starve newer sends (#6024).
  const unresolvedRows = sent
    .filter(
      (s) =>
        s.answered_at === null &&
        !TERMINAL_SEND_STATES.has(s.state) &&
        (loadedSeqs.has(s.message_seq) || now - s.created_at < 60 * 60_000),
    )
    .sort(
      (a, b) => b.created_at - a.created_at || b.message_seq - a.message_seq,
    );
  const unresolvedSet = new Set(unresolvedRows.map((s) => s.chain_id));
  const liveResult =
    unresolvedRows.length > 0
      ? await assistantSendStates(
          env,
          user.id,
          unresolvedRows.map((s) => ({ chainId: s.chain_id, agent: s.agent })),
        )
      : null;
  const effectiveState = new Map<string, string>();
  const persistTerminal: Promise<void>[] = [];
  for (const s of sent) {
    let resolved: string;
    if (s.answered_at !== null) {
      resolved = "delivered";
    } else if (unresolvedSet.has(s.chain_id) && liveResult !== null) {
      if (liveResult.kind === "offline") {
        // Member has zero active non-revoked machines: accurately offline.
        resolved = "queued";
      } else {
        const verified = liveResult.states[s.chain_id];
        // Never fall back to an unverified stale "queued" away claim when a
        // hub read failed, timed out, or omitted the send.
        resolved = verified ?? (s.state === "queued" ? "pending" : s.state);
      }
    } else {
      resolved = s.state;
    }
    effectiveState.set(s.chain_id, resolved);
    if (TERMINAL_SEND_STATES.has(resolved) && resolved !== s.state) {
      persistTerminal.push(
        db.updateSendState(env, user.id, s.chain_id, resolved).catch(() => {}),
      );
    }
  }
  if (persistTerminal.length > 0) await Promise.all(persistTerminal);
  const parsed = rows.map((r) => ({ row: r, meta: db.metaOf(r) }));
  const bySeq = new Map(rows.map((r) => [r.seq, r]));
  // Fetch correlated prompts outside the loaded window so saveTitle, searchTerm, and
  // Searched step redaction always verify against the user's exact prompt.
  const missingSeqs = [
    ...new Set(
      parsed
        .filter(
          ({ meta }) =>
            ((meta.pageId && docs) ||
              Boolean(meta.searchTerm) ||
              Boolean(meta.steps?.length)) &&
            typeof meta.replyTo === "number" &&
            !bySeq.has(meta.replyTo),
        )
        .map(({ meta }) => meta.replyTo as number),
    ),
  ];
  const userEntryIds = rows.filter((r) => r.author === "user").map((r) => r.id);
  const pendingApprovalRefs = parsed.flatMap(({ meta }) =>
    meta.connectorApproval?.state === "pending"
      ? [
          {
            approvalId: meta.connectorApproval.approvalId,
            connectorId: meta.connectorApproval.connectorId,
          },
        ]
      : [],
  );
  const [rawLedgerRows, missingRows, picturesByMessage, liveApprovalStates] =
    await Promise.all([
      env.ASSISTANT_AGENT &&
      (sent.length > 0 || rows.some((r) => r.status === "sent"))
        ? Promise.resolve()
            .then(() =>
              within(
                assistant(env, user.id).librarySendLedger(user.id),
                DO_RPC_TIMEOUT_MS,
              ),
            )
            .catch(() => null)
        : Promise.resolve(null),
      missingSeqs.length > 0
        ? db.entriesBySeqs(env, user.id, missingSeqs)
        : Promise.resolve([]),
      userEntryIds.length > 0
        ? libraryPicturesOf(env, user.id, userEntryIds)
        : Promise.resolve(new Map()),
      env.ASSISTANT_AGENT && pendingApprovalRefs.length > 0
        ? Promise.resolve()
            .then(() =>
              within(
                assistant(env, user.id).libraryApprovalStates(
                  user.id,
                  pendingApprovalRefs,
                ),
                DO_RPC_TIMEOUT_MS,
              ),
            )
            .catch(() => null)
        : Promise.resolve(null),
    ]);
  for (const p of missingRows) {
    bySeq.set(p.seq, p);
  }
  const ledgerRows: LibrarySendLedgerRecord[] = rawLedgerRows ?? [];
  if (env.ASSISTANT_AGENT && ledgerRows.length > 0) {
    if (rows.length === 0 && sent.length === 0) {
      // Recover from a prior clearLibrarySends failure during erase.
      await within(
        assistant(env, user.id).clearLibrarySends(user.id),
        DO_RPC_TIMEOUT_MS,
      ).catch(() => {});
    } else {
      const loadedIds = new Set(rows.map((r) => r.id));
      const sentChainIds = new Set(sent.map((s) => s.chain_id));
      const candidateEntryIds = [
        ...new Set(
          ledgerRows.flatMap((rec) =>
            rec.entryId && !loadedIds.has(rec.entryId) ? [rec.entryId] : [],
          ),
        ),
      ];
      const staleChainIds = ledgerRows
        .filter(
          (rec) =>
            !rec.entryId &&
            !sentChainIds.has(rec.chainId) &&
            now - rec.at > 60_000,
        )
        .map((rec) => rec.chainId);
      const aliveIds =
        candidateEntryIds.length > 0
          ? await db.existingEntryIds(env, user.id, candidateEntryIds)
          : new Set<string>();
      const staleEntryIds = candidateEntryIds.filter(
        (eid) => !aliveIds.has(eid),
      );
      if (staleEntryIds.length > 0 || staleChainIds.length > 0) {
        await within(
          assistant(env, user.id).clearLibrarySends(user.id, {
            ...(staleEntryIds.length > 0 ? { entryIds: staleEntryIds } : {}),
            ...(staleChainIds.length > 0 ? { chainIds: staleChainIds } : {}),
          }),
          DO_RPC_TIMEOUT_MS,
        ).catch(() => {});
      }
    }
  }
  const ledgerByChain = new Map<string, LibrarySendLedgerRecord>(
    ledgerRows.map((r) => [r.chainId, r]),
  );
  // Join DO KV ledger records strictly by immutable `entryId` (NEVER `messageSeq` alone)
  // so stale records from an erased thread can never attach to a fresh entry (#6043).
  const ledgerByEntryId = new Map<string, LibrarySendLedgerRecord[]>();
  for (const rec of ledgerRows) {
    if (!rec.entryId) continue;
    const list = ledgerByEntryId.get(rec.entryId);
    if (list) list.push(rec);
    else ledgerByEntryId.set(rec.entryId, [rec]);
  }
  const sentBySeq = new Map<
    number,
    {
      chainId: string;
      name: string;
      state: string;
      namespace?: string;
      error?: string;
    }[]
  >();
  for (const s of sent) {
    const rec = ledgerByChain.get(s.chain_id);
    const baseState = effectiveState.get(s.chain_id) ?? s.state;
    const state =
      baseState === "pending" && rec?.state === "uncertain"
        ? "uncertain"
        : baseState;
    const item = {
      chainId: s.chain_id,
      name: s.agent,
      state,
      ...(rec?.namespace ? { namespace: rec.namespace } : {}),
      ...(state === "uncertain" && rec?.error ? { error: rec.error } : {}),
    };
    const list = sentBySeq.get(s.message_seq);
    if (list) list.push(item);
    else sentBySeq.set(s.message_seq, [item]);
  }
  // Status, unread and empty describe the conversation, not the page asked for.
  const latest = latestBefore ?? rows;
  const last = [...latest]
    .reverse()
    .find(
      (r) =>
        r.status &&
        (r.author === "user" || Boolean(db.metaOf(r).connectorApproval)),
    );
  const running = row?.run_id
    ? latest.find((r) => r.seq === row.run_seq)
    : undefined;
  const resolvePage = createPageResolver(who);
  const [out, liveSteps] = await Promise.all([
    Promise.all(
      parsed.map(async ({ row: r, meta }): Promise<LibraryThreadEntry> => {
        const metaSent = meta.sentTo ?? [];
        const metaByChain = new Map(
          metaSent.flatMap((m) => (m.chainId ? [[m.chainId, m] as const] : [])),
        );
        const doLedger = ledgerByEntryId.get(r.id) ?? [];
        const targetKey = (name: string, ns?: string) =>
          `${ns ?? ""}\0${name.toLowerCase()}`;

        // 1. Reconcile D1 send rows by exact `chainId` against DO KV ledger & meta.sentTo
        // so namespace and uncertain state survive even total DO KV eviction (#6043).
        const d1Raw = sentBySeq.get(r.seq) ?? [];
        const d1Rows = d1Raw.map((l) => {
          const metaRec = metaByChain.get(l.chainId);
          const namespace = l.namespace || metaRec?.namespace || undefined;
          let state = l.state;
          let error = l.error;
          if (state === "pending" && metaRec?.state === "uncertain") {
            state = "uncertain";
            error = error ?? metaRec.error;
          }
          return {
            name: l.name,
            state,
            ...(namespace ? { namespace } : {}),
            ...(error ? { error } : {}),
          };
        });

        const seenChains = new Set(d1Raw.map((l) => l.chainId));
        const seenExact = new Set(
          d1Rows.map((x) => targetKey(x.name, x.namespace)),
        );
        const combined = [...d1Rows];

        // 2. Durable DO KV ledger entries scoped strictly to immutable `entryId === r.id`.
        for (const rec of doLedger) {
          if (seenChains.has(rec.chainId)) continue;
          const key = targetKey(rec.name, rec.namespace);
          if (rec.state !== "failed" && seenExact.has(key)) continue;
          seenChains.add(rec.chainId);
          seenExact.add(key);
          combined.push({
            name: rec.name,
            state: rec.state,
            ...(rec.namespace ? { namespace: rec.namespace } : {}),
            ...(rec.error ? { error: rec.error } : {}),
          });
        }

        // 3. Metadata fallback (never suppresses a scoped failed/uncertain target
        // against a different-namespace or unscoped D1 row).
        for (const m of metaSent) {
          if (m.state !== "failed" && m.state !== "uncertain") continue;
          if (m.chainId && seenChains.has(m.chainId)) continue;
          const key = targetKey(m.name, m.namespace);
          if (seenExact.has(key)) continue;
          if (m.chainId) seenChains.add(m.chainId);
          seenExact.add(key);
          combined.push({
            name: m.name,
            state: m.state,
            ...(m.namespace ? { namespace: m.namespace } : {}),
            ...(m.error ? { error: m.error } : {}),
          });
        }

        const to = combined.length > 0 ? combined : undefined;
        const saveable = Boolean(meta.pageId && docs);
        const asked =
          typeof meta.replyTo === "number"
            ? bySeq.get(meta.replyTo)
            : undefined;
        const prompt = asked?.author === "user" ? asked.body : null;
        const [closestResolved, sources, steps] = await Promise.all([
          meta.closestPageId
            ? resolvePage(meta.closestPageId)
            : Promise.resolve(undefined),
          meta.sources?.length
            ? sourcesFor(who, meta.sources, resolvePage)
            : Promise.resolve(undefined),
          meta.steps?.length
            ? stepLines(who, meta.steps, prompt, resolvePage)
            : Promise.resolve(undefined),
        ]);
        const safeSearchTerm = meta.searchTerm
          ? (verbatimPromptSlice(meta.searchTerm, prompt, 40) ?? undefined)
          : undefined;
        const pics =
          r.author === "user" ? picturesByMessage.get(r.id) : undefined;
        const connectorApproval = meta.connectorApproval
          ? toPublicApproval(
              meta.connectorApproval,
              liveApprovalStates?.[meta.connectorApproval.approvalId],
              now,
            )
          : undefined;
        return {
          id: r.id,
          seq: r.seq,
          role: r.author,
          body: r.body,
          createdAt: new Date(r.created_at).toISOString(),
          ...(r.author === "user" && r.status ? { status: r.status } : {}),
          ...(meta.error ? { error: meta.error } : {}),
          ...(sources ? { sources } : {}),
          ...(steps ? { steps } : {}),
          ...(pics?.length ? { pictures: pics } : {}),
          ...(saveable
            ? {
                saveable: true,
                saveTitle: saveTitleOf(prompt),
              }
            : {}),
          ...(meta.replyTo ? { replyTo: meta.replyTo } : {}),
          ...(meta.drafted ? { drafted: true } : {}),
          ...(r.author === "assistant" && meta.model
            ? { model: meta.model }
            : {}),
          ...(meta.agent ? { agent: meta.agent } : {}),
          ...(meta.agentNamespace
            ? { agentNamespace: meta.agentNamespace }
            : {}),
          ...(to?.length ? { sentTo: to } : {}),
          ...(closestResolved?.kind === "ok"
            ? {
                closestPage: {
                  id: closestResolved.id,
                  title: closestResolved.title,
                },
              }
            : {}),
          ...(safeSearchTerm ? { searchTerm: safeSearchTerm } : {}),
          ...(connectorApproval ? { connectorApproval } : {}),
          ...(connectorsOn && meta.connectorPrompt
            ? { connectorPrompt: meta.connectorPrompt }
            : {}),
          ...(meta.made
            ? { made: meta.made as NonNullable<LibraryThreadEntry["made"]> }
            : {}),
        };
      }),
    ),
    row?.steps_json
      ? stepLines(
          who,
          JSON.parse(row.steps_json),
          running?.author === "user" ? running.body : null,
          resolvePage,
        )
      : Promise.resolve([] as string[]),
  ]);
  const status: LibraryThreadStatus = row?.run_id
    ? running?.status === "delivered"
      ? "delivered"
      : "working"
    : last?.status === "answered" ||
        last?.status === "stopped" ||
        last?.status === "failed"
      ? last.status
      : "idle";
  const newest = latest.at(-1);
  return {
    status,
    entries: out,
    hasEarlier,
    summarized: !!row?.summary,
    draft: row?.draft_json ? JSON.parse(row.draft_json) : null,
    steps: liveSteps,
    pending: sent
      .filter((s) => {
        if (s.answered_at || now - s.created_at >= 60 * 60_000) return false;
        const st = effectiveState.get(s.chain_id) ?? s.state;
        return st !== "refused" && st !== "expired";
      })
      .map((s) => ({
        agent: s.agent,
        sentAt: new Date(s.created_at).toISOString(),
      })),
    unread:
      !!newest && newest.author !== "user" && newest.seq > (row?.read_seq ?? 0),
    empty: latest.length === 0 && !row?.summary && !row?.draft_json,
  };
}

/** Starts the oldest waiting message, if nothing is running. */
export async function runNext(
  env: Env,
  userId: string,
  exec?: Pick<ExecutionContext, "waitUntil">,
  opts?: { allowContinueOnFailure?: boolean },
): Promise<number | null> {
  await db.expireStaleRun(env, userId, {
    now: timeouts.now(),
    runStaleMs: timeouts.runStaleMs,
    deliveredStaleMs: timeouts.deliveredStaleMs,
  });
  const runId = newId();
  if (!(await db.claimRun(env, userId, runId, timeouts.now()))) return null;
  const claimed = (await db.threadRow(env, userId))?.run_seq ?? null;
  // The member's Assistant object runs it, past the request's lifetime.
  if (env.ASSISTANT_AGENT) {
    let scheduled = false;
    try {
      scheduled =
        (await assistant(env, userId).startLibraryTurn(userId, runId)) !==
        false;
    } catch (err) {
      logWarn(
        "library_thread_start_failed",
        err instanceof Error ? err.name : "unknown",
      );
    }
    if (!scheduled) {
      await db.finishRun(env, userId, runId, {
        status: "failed",
        error: db.TURN_FAILED_ERROR,
      });
      // Bounded single continuation attempt so a transient failure on message #1
      // never strands an already-queued message #2 (without looping infinitely).
      if (opts?.allowContinueOnFailure !== false) {
        await runNext(env, userId, exec, {
          allowContinueOnFailure: false,
        }).catch(() => {});
      }
      return null;
    }
    return claimed;
  }
  const { trackHostedAiTask } = await import("./dispatch.js");
  trackHostedAiTask(runLibraryTurn(env, userId, runId), exec);
  return claimed;
}

/** Accepts a message: it is stored before anything else can fail. */
export async function sendLibraryMessage(
  who: Who & { input: LibraryThreadSend },
): Promise<{
  id: string;
  status: "delivered" | "queued" | "sent";
  sentTo?: {
    name: string;
    state: string;
    namespace?: string;
    error?: string;
  }[];
}> {
  const { env, user, input, exec } = who;
  requireEligible(env, user);
  const personalizationOn = await isAssistantPersonalizationEnabled(
    env,
    user,
    exec,
  );
  const assistantHandle = personalizationOn
    ? (await getAssistantIdentity(env, user.id)).handle
    : null;
  const id = newId();
  if (input.to) {
    return sendToExplicitTargets(
      who,
      id,
      [input.to],
      input.prompt,
      input.excluded,
      { personalizationOn, assistantHandle },
    );
  }
  if (input.targets?.length) {
    return sendToExplicitTargets(
      who,
      id,
      input.targets,
      input.prompt,
      input.excluded,
      { personalizationOn, assistantHandle },
    );
  }
  if (!input.retryEntryId && input.prompt.length > 0) {
    const sites = extractLibraryMentionSites(input.prompt, undefined, {
      assistantHandle,
    });
    if (sites.length > 0) {
      const otherAssistantHandles = personalizationOn
        ? await findOtherAssistantHandles(
            env,
            user.id,
            sites.map((s) => s.name),
          )
        : undefined;
      // Refuse another member's personalized assistant handle before checking bus availability
      // so a teammate typing that alias never wakes its owner or silently routes locally.
      if (otherAssistantHandles && otherAssistantHandles.size > 0) {
        const hit = sites
          .map((s) => otherAssistantHandles.get(s.name.toLowerCase()))
          .find(Boolean);
        if (hit) {
          throw new ApiError(
            "conflict",
            `@${hit} is another member's personal assistant and can't be messaged directly.`,
          );
        }
      }
      if (input.format) {
        throw new ApiError(
          "bad_request",
          "Format options can only be used with @Assistant.",
        );
      }
      if ((input.pictures?.length ?? 0) > 0) {
        throw new ApiError(
          "bad_request",
          "Pictures can only be sent to @Assistant. Remove attached pictures to message an agent directly.",
        );
      }
      if (!env.ASSISTANT_AGENT || !busOn(env) || !canConnect(user)) {
        throw new ApiError(
          "conflict",
          "Agent messaging isn't available here right now.",
        );
      }
      const view = await busView(env, user.id, { away: true, roles: true });
      const targets = resolveLibraryMentions(sites, view, {
        assistantHandle,
        otherAssistantHandles,
      });
      return sendToAgents(who, id, targets);
    }
  }
  const availability = await libraryAvailability(who);
  if (!availability.available)
    throw new ApiError("ai_unavailable", "Hosted AI is currently unavailable.");
  if (input.format === "doc" && !availability.docs)
    throw new ApiError("bad_request", "That format isn’t available here.", {
      path: "format",
    });
  if (
    !availability.byok &&
    input.model &&
    input.model !== HOSTED_AI_DEFAULT_MODEL
  ) {
    const flags = await runtimeFlags(env, user, exec, { allowStale: false });
    await assertRequestedHostedModelAllowed(env, flags, input.model);
  }
  await db.ensureThread(env, user.id);
  await recoverStaleLibraryRun(env, user.id, exec, { advance: false });
  if (input.retryEntryId) {
    const source = await db.entryById(env, user.id, input.retryEntryId);
    if (!source || source.author !== "user")
      throw new ApiError("not_found", "That message is no longer available.");
    if (
      source.status === "sent" ||
      (await db.hasSendsForSeq(env, user.id, source.seq))
    ) {
      throw new ApiError(
        "bad_request",
        "Retry peer agent messages directly instead of resending to @Assistant.",
      );
    }
    if (input.prompt.length > 0 && input.prompt.trim() !== source.body.trim()) {
      throw new ApiError(
        "bad_request",
        "Retry must match the original message.",
      );
    }
    if (
      extractLibraryMentionSites(source.body, undefined, { assistantHandle })
        .length > 0
    ) {
      throw new ApiError(
        "bad_request",
        "Retry peer agent messages directly instead of resending to @Assistant.",
      );
    }
    const sourcePics =
      (await libraryPicturesOf(env, user.id, [source.id])).get(source.id) ?? [];
    const prompt = source.body;
    if (!prompt && sourcePics.length === 0)
      throw new ApiError(
        "bad_request",
        "Add a message or at least one picture.",
      );
    const meta: db.EntryMeta = {
      ...(input.model ? { model: input.model } : {}),
      ...(input.format ? { format: input.format } : {}),
      ...(input.context ? { context: input.context } : {}),
      ...(sourcePics.length > 0 ? { pictureCount: sourcePics.length } : {}),
    };
    const seq =
      sourcePics.length > 0
        ? await db.appendEntryWithRetryPictures(
            env,
            user.id,
            { id, body: prompt, status: "queued", meta },
            source.id,
            sourcePics.length,
          )
        : await db.appendEntry(env, user.id, {
            id,
            author: "user",
            body: prompt,
            status: "queued",
            meta,
          });
    if (!seq)
      throw new ApiError(
        "conflict",
        "One or more pictures from that message are no longer available.",
      );
    const claimed = await runNext(env, user.id, exec);
    return { id, status: claimed === seq ? "delivered" : "queued" };
  }
  const pictureRefs = input.pictures ?? [];
  const meta: db.EntryMeta = {
    ...(input.model ? { model: input.model } : {}),
    ...(input.format ? { format: input.format } : {}),
    ...(input.context ? { context: input.context } : {}),
    ...(pictureRefs.length > 0 ? { pictureCount: pictureRefs.length } : {}),
  };
  let seq: number;
  if (pictureRefs.length > 0) {
    const claimedPics = await claimLibraryPictures(env, user.id, pictureRefs);
    try {
      seq = await db.appendEntryWithPictures(
        env,
        user.id,
        { id, body: input.prompt, status: "queued", meta },
        claimedPics.holder,
        pictureRefs.length,
      );
      if (!seq) {
        throw new ApiError(
          "bad_request",
          "A picture isn't yours, isn't uploaded, or was already used.",
          { reason: "picture" },
        );
      }
    } catch (err) {
      await releaseLibraryPictures(env, user.id, claimedPics.holder).catch(
        () => {},
      );
      throw err;
    }
  } else {
    seq = await db.appendEntry(env, user.id, {
      id,
      author: "user",
      body: input.prompt,
      status: "queued",
      meta,
    });
  }
  const claimed = await runNext(env, user.id, exec);
  return { id, status: claimed === seq ? "delivered" : "queued" };
}

function describeBusSendError(name: string, code: string | undefined): string {
  if (code === "mailbox_full") return `@${name}'s inbox is full right now.`;
  if (code === "rate_limited") return "Too many agent messages right now.";
  if (code === "target_changed") {
    return `@${name} changed while sending. Check your agents and try again.`;
  }
  return `@${name} couldn't be reached right now.`;
}

async function sendToExplicitTargets(
  who: Who & { input: LibraryThreadSend },
  id: string,
  requested: readonly NonNullable<LibraryThreadSend["to"]>[],
  promptForUnknownCheck?: string,
  excluded?: readonly NonNullable<LibraryThreadSend["to"]>[],
  personalization?: {
    personalizationOn: boolean;
    assistantHandle: string | null;
  },
): Promise<{
  id: string;
  status: "sent";
  sentTo: {
    name: string;
    state: string;
    namespace?: string;
    error?: string;
  }[];
}> {
  const { env, user } = who;
  const bodySites = promptForUnknownCheck
    ? extractLibraryMentionSites(promptForUnknownCheck, undefined, {
        assistantHandle: personalization?.assistantHandle,
      })
    : [];
  const otherAssistantHandles = personalization?.personalizationOn
    ? await findOtherAssistantHandles(env, user.id, [
        ...requested.map((t) => t.name),
        ...bodySites.map((s) => s.name),
      ])
    : undefined;
  if (otherAssistantHandles && otherAssistantHandles.size > 0) {
    const blocked = [
      ...requested.map((t) => t.name),
      ...bodySites.map((s) => s.name),
    ]
      .map((n) => otherAssistantHandles.get(n.toLowerCase()))
      .find(Boolean);
    if (blocked) {
      throw new ApiError(
        "conflict",
        `@${blocked} is another member's personal assistant and can't be messaged directly.`,
      );
    }
  }
  if (!env.ASSISTANT_AGENT || !busOn(env) || !canConnect(user)) {
    throw new ApiError(
      "conflict",
      requested.length === 1
        ? `@${requested[0].name} can't be reached right now.`
        : "Agent messaging isn't available here right now.",
    );
  }
  const view = await busView(env, user.id, { away: true, roles: true });
  const targets = resolveExplicitLibraryTargets(
    requested,
    view,
    promptForUnknownCheck,
    excluded,
    {
      assistantHandle: personalization?.assistantHandle,
      otherAssistantHandles,
    },
  );
  return sendToAgents(who, id, targets);
}

async function sendToAgents(
  { env, user, input }: Who & { input: LibraryThreadSend },
  id: string,
  targets: readonly ResolvedLibraryTarget[],
): Promise<{
  id: string;
  status: "sent";
  sentTo: {
    name: string;
    state: string;
    namespace?: string;
    error?: string;
  }[];
}> {
  const unavailable = new ApiError(
    "conflict",
    targets.length === 1
      ? `@${targets[0].name} can't be reached right now.`
      : "Those agents can't be reached right now.",
  );
  if (!env.ASSISTANT_AGENT || !busOn(env) || !canConnect(user))
    throw unavailable;
  await db.ensureThread(env, user.id);
  const seq = await db.appendEntry(env, user.id, {
    id,
    author: "user",
    body: input.prompt,
    status: "sent",
  });
  let deliveredCount = 0;
  let uncertainCount = 0;
  let lastError: string | undefined;
  const outcomes: {
    chainId?: string;
    name: string;
    state: string;
    namespace?: string;
    error?: string;
  }[] = [];

  const stub = assistant(env, user.id);
  for (const target of targets) {
    try {
      const result = await stub.sendBusMessage(
        user.id,
        {
          to: target.name,
          ...(target.namespace ? { to_namespace: target.namespace } : {}),
          text: input.prompt,
        },
        undefined,
        {
          entryId: id,
          messageSeq: seq,
          ...(target.agentId ? { expectedAgentId: target.agentId } : {}),
        },
      );
      if (result?.ok) {
        deliveredCount += 1;
        outcomes.push({
          ...(result.chainId ? { chainId: result.chainId } : {}),
          name: result.to,
          state: result.state,
          namespace: result.namespace || target.namespace,
        });
      } else if (result && "uncertain" in result && result.uncertain) {
        uncertainCount += 1;
        outcomes.push({
          ...(result.chainId ? { chainId: result.chainId } : {}),
          name: target.name,
          state: "uncertain",
          namespace: target.namespace,
          error: `Couldn't confirm delivery to @${target.name}.`,
        });
      } else {
        const code = result && !result.ok ? result.error : undefined;
        lastError = code ?? lastError;
        outcomes.push({
          ...(result?.chainId ? { chainId: result.chainId } : {}),
          name: target.name,
          state: "failed",
          namespace: target.namespace,
          error: describeBusSendError(target.name, code),
        });
      }
    } catch (err) {
      // RPC threw before a confirmed refusal: delivery state is uncertain,
      // so never abort remaining targets and never drop the persisted entry.
      logWarn(
        "library_thread_agent_send_uncertain",
        err instanceof Error ? err.name : "unknown",
      );
      uncertainCount += 1;
      outcomes.push({
        name: target.name,
        state: "uncertain",
        namespace: target.namespace,
        error: `Couldn't confirm delivery to @${target.name}.`,
      });
    }
  }

  // Only drop the entry when EVERY target had a confirmed pre-delivery refusal.
  if (deliveredCount === 0 && uncertainCount === 0) {
    await db.dropEntry(env, user.id, id);
    await stub.clearLibrarySends(user.id, seq).catch(() => {});
    if (lastError === "target_changed") {
      throw new ApiError(
        "conflict",
        targets.length === 1
          ? `@${targets[0].name} changed while sending. Check your agents and try again.`
          : "One or more agents changed while sending. Check your agents and try again.",
      );
    }
    if (lastError === "mailbox_full") {
      throw new ApiError(
        "conflict",
        targets.length === 1
          ? `@${targets[0].name}'s inbox is full right now. Try again later.`
          : "Agent inbox is full right now. Try again later.",
      );
    }
    if (lastError === "rate_limited") {
      throw new ApiError(
        "rate_limited",
        "Too many agent messages right now. Try again in a moment.",
      );
    }
    throw unavailable;
  }

  // Persist ALL per-target outcomes (including chainId + namespace) in entry meta
  // guarded by immutable `id` so a delayed write after erase can never mutate a reused seq.
  if (outcomes.length > 0) {
    await db
      .setMeta(env, user.id, id, { sentTo: outcomes })
      .catch((err) =>
        logWarn(
          "library_thread_agent_meta_save_failed",
          err instanceof Error ? err.name : "unknown",
        ),
      );
  }
  return {
    id,
    status: "sent",
    sentTo: outcomes.map(({ chainId: _chainId, ...rest }) => rest),
  };
}

export async function stopLibraryTurn({ env, user }: Who) {
  requireEligible(env, user);
  const { stopped, runId } = await db.stopRun(env, user.id);
  if (runId) {
    abortLocalTurn(env, user.id, runId, new TurnCancelledError());
    if (env.ASSISTANT_AGENT) {
      await within(
        assistant(env, user.id).stopLibraryTurn(user.id, runId),
        DO_RPC_TIMEOUT_MS,
      ).catch((err) =>
        logWarn(
          "library_thread_stop_signal_failed",
          err instanceof Error ? err.name : "unknown",
        ),
      );
    }
  }
  return { stopped };
}

export async function eraseLibraryThread({ env, user }: Who) {
  // Tombstone pictures, capture any running runId, & drop thread rows atomically first.
  const { runId } = await db.eraseThread(env, user.id);
  if (runId) {
    abortLocalTurn(env, user.id, runId, new TurnCancelledError());
  }
  if (env.ASSISTANT_AGENT) {
    await Promise.all([
      runId
        ? within(
            assistant(env, user.id).stopLibraryTurn(user.id, runId),
            DO_RPC_TIMEOUT_MS,
          ).catch(() => {})
        : Promise.resolve(),
      within(
        assistant(env, user.id).clearLibrarySends(user.id),
        DO_RPC_TIMEOUT_MS,
      ).catch(() => {}),
      within(
        assistant(env, user.id).clearLibraryApprovals(user.id),
        DO_RPC_TIMEOUT_MS,
      ).catch(() => {}),
    ]);
  }
  const drained = await deleteLibraryThreadPictures(env, user.id);
  if (drained.remaining > 0) {
    throw new ApiError(
      "erase_in_progress",
      "Your conversation was cleared, and attached pictures are still being removed. Try again in a moment.",
    );
  }
  return { ok: true as const };
}

const transcript = (rows: readonly db.EntryRow[]) =>
  rows.map((r) => {
    const meta = db.metaOf(r);
    return {
      role: r.author,
      ...(r.author === "agent" ? { agent: meta.agent } : {}),
      ...(meta.pictureCount ? { pictures: meta.pictureCount } : {}),
      text: r.body,
    };
  });

/**
 * The conversation as untrusted data for a prompt: the summary, the newest
 * turns that fit twice the budget, and the living draft.
 */
async function threadData(env: Env, userId: string, before?: number) {
  const row = await db.threadRow(env, userId);
  if (!row) return [];
  const rows = (
    await db.entries(env, userId, 40, before, row.summary_through)
  ).filter((r) => r.status !== "queued" && r.status !== "stopped");
  while (
    rows.length > 1 &&
    estimateTokens(transcript(rows)) > budget.tokens * 2
  )
    rows.shift();
  return [
    ...(row.summary
      ? [
          "Summary of older turns: " +
            wrapUntrustedContent("library_summary", row.summary),
        ]
      : []),
    ...(rows.length
      ? [
          "Earlier in this conversation, oldest first: " +
            wrapUntrustedContent(
              "library_conversation",
              JSON.stringify(transcript(rows)),
            ),
        ]
      : []),
    ...(row.draft_json
      ? [
          "The current unsaved draft (revise this one when asked for changes): " +
            wrapUntrustedContent("library_draft", row.draft_json),
        ]
      : []),
  ];
}

/**
 * The context an @Assistant mention on a page may carry. Empty unless the flag
 * is on and nobody but the member can read the page, checked now.
 */
export async function privateThreadContext(
  env: Env,
  user: Member,
  artifactId: string,
  typedPrompt?: string,
) {
  if (!(await libraryThreadOn(env, user))) return null;
  if (!(await pageIsMineAlone(env, user.id, artifactId))) return null;
  const lines = await threadData(env, user.id);
  if (!lines.length) return null;
  return {
    lines: [
      "- This page is private to the user alone, so here is their Library conversation with you. Use it only if their request needs it.",
      ...lines,
    ],
    /** Rechecked before every write and before the reply is posted. */
    stillPrivate: () => pageIsMineAlone(env, user.id, artifactId),
    ...(typedPrompt !== undefined ? { typedPrompt } : {}),
  };
}

async function lookingAt(
  who: Who,
  context: { folderId?: string; pageIds?: string[] } | undefined,
) {
  const lines: string[] = [];
  if (context?.folderId)
    try {
      await folderTarget(who.env, who.user, context.folderId, undefined);
      const name = await libraryFolderName(who.env, context.folderId);
      if (name)
        lines.push(
          `- The user is looking at folder ${context.folderId}: ${wrapUntrustedContent("folder_name", name)}`,
        );
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
    }
  for (const id of context?.pageIds ?? []) {
    const [source] = await sourcesFor(who, [id]);
    if (source && "id" in source)
      lines.push(
        `- The user added page ${id}: ${wrapUntrustedContent("page_title", source.title)}`,
      );
  }
  return lines;
}

export type LibraryTurnOutcome =
  | "settled"
  | "redelivered_active"
  | "not_current";

/** One turn. Every failure lands in the conversation; nothing is thrown. */
export async function runLibraryTurn(
  env: Env,
  userId: string,
  runId: string,
  opts?: { signal?: AbortSignal },
): Promise<LibraryTurnOutcome> {
  const controller = new AbortController();
  const activeKey = activeTurnKey(env, userId, runId);
  activeTurns.set(activeKey, controller);

  const onParentAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(
        opts?.signal ? abortErrorOf(opts.signal) : new TurnCancelledError(),
      );
    }
  };
  if (opts?.signal) {
    if (opts.signal.aborted) onParentAbort();
    else opts.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  const deadlineTimer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(new TurnTimeoutError());
    }
  }, timeouts.turnTimeoutMs);

  // False once Stop or Erase took the run: then nothing more happens.
  let finished = false;
  let canAdvance = false;
  let activeUser: Member | null = null;
  let outcome: LibraryTurnOutcome = "not_current";
  try {
    const auth = await raceWithSignal(
      mintHostedAiJobCaller(env, userId),
      controller.signal,
    );
    if (!auth || !isEligibleForHostedAi(env, auth.user)) {
      await db.finishRun(env, userId, runId, {
        status: "failed",
        error: db.TURN_FAILED_ERROR,
      });
      outcome = "settled";
      return outcome;
    }
    const { user, caller } = auth;
    activeUser = user;
    if (
      !(await raceWithSignal(libraryThreadOn(env, user), controller.signal))
    ) {
      await db.finishRun(env, userId, runId, {
        status: "failed",
        error: db.TURN_FAILED_ERROR,
      });
      outcome = "settled";
      return outcome;
    }
    const message = await raceWithSignal(
      db.startRun(env, userId, runId, timeouts.now()),
      controller.signal,
    );
    if (!message) {
      // Distinguish a redelivered alarm for an already-working run from a run
      // that was already stopped/finished so the DO keeps recovery markers alive.
      outcome = (await db.runIsCurrent(env, userId, runId))
        ? "redelivered_active"
        : "not_current";
      return outcome;
    }
    canAdvance = true;
    const who = { env, user, caller };
    const meta = db.metaOf(message);
    if (controller.signal.aborted) throw abortErrorOf(controller.signal);

    const { docs } = await raceWithSignal(
      libraryAvailability(who),
      controller.signal,
    );
    const formats: LibraryDraftFormat[] = [
      ...(docs ? (["doc"] as const) : []),
      "html",
      "slides",
    ];
    const format = meta.format as LibraryDraftFormat | undefined;
    const resume =
      message.author === "assistant" ? meta.connectorResume : undefined;
    const pictureCount = meta.pictureCount ?? 0;
    const sourceMessageId = resume?.sourceMessageId ?? message.id;
    const sourcePrompt = resume?.sourcePrompt ?? message.body;
    const replyTargetSeq =
      resume && typeof meta.replyTo === "number" ? meta.replyTo : message.seq;
    const modelPrompt = resume
      ? resume.sourcePrompt.trim() ||
        `Continue after approving ${resume.connectorName} (${resume.toolName}).`
      : message.body.trim() ||
        (pictureCount === 1
          ? "The user attached 1 picture with no text. Examine the attached picture, briefly describe what is relevant, and offer how you can help."
          : "The user attached pictures with no text. Examine the attached pictures, briefly describe what is relevant, and offer how you can help.");
    const [looking, historyLines] = await raceWithSignal(
      Promise.all([
        lookingAt(who, meta.context),
        threadData(env, userId, message.seq),
      ]),
      controller.signal,
    );
    const resumeContextLines = resume
      ? [
          `- The user approved your ${resume.connectorName} (${resume.toolName}) request (${resume.grantedScope}). Use the connector result below to answer their request directly.`,
          `- Connector result (${resume.connectorName}/${resume.toolName}): ${wrapUntrustedContent("connector_tool_result", resume.output)}`,
        ]
      : [];
    if (resume) {
      const stepLabel =
        resume.access === "read"
          ? `Checked ${resume.connectorName} (${resume.toolName})`
          : `Completed ${resume.connectorName} (${resume.toolName})`;
      await db.addStep(env, userId, runId, stepLabel);
    }
    const turn = await runHostedAiTurn({
      env,
      user,
      caller,
      prompt: modelPrompt,
      model: meta.model as never,
      entryPoint: "library",
      previewFormats: formats,
      untrustedContext: true,
      initialAfterRead: resume?.access === "read",
      libraryThread: { messageSeq: replyTargetSeq, messageId: sourceMessageId },
      signal: controller.signal,
      stepTimeoutMs: timeouts.callTimeoutMs,
      now: timeouts.now,
      runId,
      cancelled: async () =>
        controller.signal.aborted ||
        !(await db.runIsCurrent(env, userId, runId)),
      onToolStep: async (name, args) => {
        const safeQuery =
          name === "search_artifacts" && typeof args.q === "string"
            ? verbatimPromptSlice(args.q, sourcePrompt, 60)
            : null;
        const step =
          name === "search_artifacts" && typeof args.q === "string"
            ? safeQuery
              ? `Searched “${safeQuery}”`
              : "Searched library"
            : name === "get_artifact" && typeof args.id === "string"
              ? { read: args.id }
              : null;
        if (step) await db.addStep(env, userId, runId, step);
      },
      maxToolCalls: SYNC_HTTP_MAX_TOOL_CALLS,
      maxSteps: SYNC_HTTP_MAX_STEPS,
      wallClockBudgetMs: timeouts.turnTimeoutMs,
      tokenBudget: SYNC_HTTP_TOKEN_BUDGET,
      contextLines: [
        "- Task: the user is in their Library, in one lasting conversation with you. Answer their question, or prepare a new page.",
        "- Answer questions from pages you search and read. Open a page with get_artifact before relying on it. The pages you open are listed as sources under your answer, so leave links out of the text. If nothing matches, say no matching pages were found and suggest a more specific question.",
        "- When they ask you to make, draft, write or turn something into a page, deck, document or site, call preview_page once with the finished page. When they ask for changes to the current draft, call preview_page with the whole revised page. If it is unclear whether they want a page, answer first.",
        ...(env.ASSISTANT_AGENT && busOn(env)
          ? [
              "- When the user asks to reach one of their connected agents, use list_agents and send_message. Their reply shows in this conversation.",
            ]
          : []),
        format
          ? `- Use the ${format} format.`
          : `- Pick the format from the request. Available: ${formats.join(", ")}.`,
        ...looking,
        ...historyLines,
        ...resumeContextLines,
      ],
    });
    if (controller.signal.aborted) throw abortErrorOf(controller.signal);
    const preview = turn.effects.preview;
    const approval = turn.effects.connectorApproval;
    if (!preview && !approval && turn.stoppedReason === "timeout") {
      throw new TurnTimeoutError();
    }
    if (!preview && !approval && turn.stoppedReason === "unavailable")
      throw new ApiError("ai_unavailable", "Assistant couldn’t finish.");
    const currentRow = await raceWithSignal(
      db.threadRow(env, userId),
      controller.signal,
    );
    const steps = currentRow?.steps_json;
    const previous = currentRow?.draft_json;
    const hints =
      !preview &&
      !approval &&
      !turn.effects.read?.length &&
      turn.effects.searchQueries?.length
        ? await raceWithSignal(
            noMatchHints(
              who,
              sourcePrompt,
              turn.effects.searched,
              turn.effects.searchQueries,
            ),
            controller.signal,
          )
        : {};
    if (controller.signal.aborted) throw abortErrorOf(controller.signal);
    finished = await db.finishRun(env, userId, runId, {
      status: "answered",
      ...(preview
        ? {
            draftJson: JSON.stringify(
              draftRow(preview, previous ? JSON.parse(previous) : null),
            ),
          }
        : {}),
      reply: {
        id: newId(),
        body: turn.reply,
        meta: {
          replyTo: replyTargetSeq,
          model: turn.model,
          ...(preview ? { drafted: true } : {}),
          ...(approval
            ? {
                connectorApproval: toStoredApproval(
                  approval,
                  sourceMessageId,
                  sourcePrompt,
                ),
              }
            : {}),
          ...(turn.connectorPrompt
            ? { connectorPrompt: turn.connectorPrompt }
            : {}),
          ...(turn.effects.read?.length
            ? { sources: turn.effects.read.slice(0, 20) }
            : {}),
          ...(steps ? { steps: JSON.parse(steps) } : {}),
          ...hints,
          ...(!preview &&
          !approval &&
          docs &&
          turn.stoppedReason === "completed"
            ? { pageId: newId() }
            : {}),
        },
      },
    });
    outcome = finished ? "settled" : "not_current";
  } catch (err) {
    if (
      err instanceof TurnCancelledError ||
      controller.signal.reason instanceof TurnCancelledError
    ) {
      outcome = "not_current";
      return outcome;
    }
    if (!(await db.runIsCurrent(env, userId, runId))) {
      outcome = "not_current";
      return outcome;
    }
    const timedOut =
      err instanceof TurnTimeoutError ||
      controller.signal.reason instanceof TurnTimeoutError ||
      (err instanceof Error &&
        (err.name === "TimeoutError" || err.name === "AbortError"));
    logWarn(
      timedOut ? "library_thread_turn_timed_out" : "library_thread_turn_failed",
      err instanceof Error ? err.name : "unknown",
    );
    finished = await db.finishRun(env, userId, runId, {
      status: "failed",
      error: timedOut
        ? db.TURN_TIMEOUT_ERROR
        : err instanceof ApiError &&
            [
              "insufficient_credits",
              "rate_limited",
              "plan_read_only",
              "plan_required",
              "forbidden",
            ].includes(err.code)
          ? err.message
          : db.TURN_FAILED_ERROR,
    });
    outcome = finished ? "settled" : "not_current";
  } finally {
    clearTimeout(deadlineTimer);
    opts?.signal?.removeEventListener("abort", onParentAbort);
    activeTurns.delete(activeKey);
  }
  if (!finished || !canAdvance || !activeUser) return outcome;
  if (!(await libraryThreadOn(env, activeUser))) return outcome;
  // Advance the next queued message BEFORE compaction so a compaction error or
  // timeout can never strand queued follow-up messages (#6029).
  await runNext(env, userId).catch((err) =>
    logWarn(
      "library_thread_advance_failed",
      err instanceof Error ? err.name : "unknown",
    ),
  );
  await compactLibraryThread(env, userId).catch((err) =>
    logWarn(
      "library_thread_compact_failed",
      err instanceof Error ? err.name : "unknown",
    ),
  );
  return outcome;
}

/** The living draft keeps its page id across revisions, so Create is one page. */
function draftRow(
  body: LibraryDraftBody,
  previous: { id: string; revision: number } | null,
) {
  return {
    ...body,
    id: previous?.id ?? newId(),
    revision: (previous?.revision ?? 0) + 1,
  };
}

/**
 * Summarizes older turns for the model once they pass the budget. The entries
 * stay: the member can still read them. Bounded end-to-end by compactTimeoutMs.
 */
export async function compactLibraryThread(env: Env, userId: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(new TurnTimeoutError("Compaction timed out."));
    }
  }, timeouts.compactTimeoutMs);
  try {
    const auth = await raceWithSignal(
      mintHostedAiJobCaller(env, userId),
      controller.signal,
    );
    if (!auth || !isEligibleForHostedAi(env, auth.user)) return;
    if (
      !(await raceWithSignal(
        libraryThreadOn(env, auth.user),
        controller.signal,
      ))
    )
      return;
    const row = await raceWithSignal(
      db.threadRow(env, userId),
      controller.signal,
    );
    if (!row) return;
    const rows = (
      await raceWithSignal(
        db.entries(env, userId, 500, undefined, row.summary_through),
        controller.signal,
      )
    ).filter(
      (r) =>
        r.status !== "queued" &&
        r.status !== "delivered" &&
        r.status !== "working",
    );
    if (
      rows.length <= budget.keep ||
      estimateTokens(transcript(rows)) <= budget.tokens
    )
      return;
    const old = rows.slice(0, -budget.keep);
    // One pass summarizes what fits; the rest waits for the next turn.
    while (
      old.length > 1 &&
      estimateTokens(transcript(old)) > budget.tokens * 3
    )
      old.pop();
    const turn = await runHostedAiTurn({
      env,
      user: auth.user,
      caller: auth.caller,
      model: HOSTED_AI_DEFAULT_MODEL,
      entryPoint: "library",
      toolless: true,
      skipRateLimit: true,
      untrustedContext: true,
      reasoningEffort: "low",
      maxSteps: 1,
      tokenBudget: 32_000,
      wallClockBudgetMs: timeouts.compactTimeoutMs,
      stepTimeoutMs: timeouts.compactTimeoutMs,
      signal: controller.signal,
      now: timeouts.now,
      prompt:
        "Write a concise summary (under 300 words) of this conversation for your own later use. Keep decisions, names, page titles, open questions and the user's preferences. Reply with the summary only.",
      contextLines: [
        ...(row.summary
          ? [wrapUntrustedContent("library_summary", row.summary)]
          : []),
        wrapUntrustedContent(
          "library_conversation",
          JSON.stringify(transcript(old)),
        ),
      ],
    });
    if (controller.signal.aborted) return;
    if (turn.stoppedReason !== "completed" || !turn.reply.trim()) return;
    await raceWithSignal(
      db.setSummary(
        env,
        userId,
        turn.reply.slice(0, 6_000),
        row.summary_through,
        old[old.length - 1],
      ),
      controller.signal,
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Saves an answer or the living draft as a private page, once. */
export async function promoteLibraryThread(
  who: Who & { input: LibraryThreadPromote },
): Promise<{ id: string }> {
  const { env, user, input } = who;
  requireEligible(env, user);
  const row = await db.threadRow(env, user.id);
  let body: LibraryDraftBody;
  let pageId: string;
  let draftRevision: number | undefined;
  if (input.draftId) {
    const draft = row?.draft_json ? JSON.parse(row.draft_json) : null;
    if (draft?.id !== input.draftId) {
      // A lost reply: the page this draft made is already there.
      if (await libraryPageMade(env, user.id, input.draftId))
        return { id: input.draftId };
      throw new ApiError("not_found", "That draft is gone.");
    }
    if (
      input.draftRevision !== undefined &&
      draft.revision !== input.draftRevision
    ) {
      throw new ApiError(
        "conflict",
        "A newer draft arrived. Review it before creating.",
        { reason: "draft_changed", revision: draft.revision },
      );
    }
    const { id, revision, ...rest } = draft;
    pageId = id;
    draftRevision = revision;
    body = rest;
  } else {
    const entry = await db.entryById(env, user.id, input.entryId ?? "");
    const meta = entry ? db.metaOf(entry) : {};
    if (!entry || entry.author === "user" || !meta.pageId)
      throw new ApiError("not_found", "That answer can’t be saved.");
    pageId = meta.pageId;
    if (await libraryPageMade(env, user.id, pageId)) return { id: pageId };
    // Correlate strictly via replyTo so a later queued prompt never becomes the title.
    const asked =
      typeof meta.replyTo === "number"
        ? await db.entryBySeq(env, user.id, meta.replyTo)
        : null;
    const canonicalTitle = saveTitleOf(
      asked?.author === "user" ? asked.body : null,
    );
    if (input.title !== undefined && input.title !== canonicalTitle) {
      throw new ApiError(
        "conflict",
        "The page title changed. Review it before creating.",
        { reason: "title_changed", title: canonicalTitle },
      );
    }
    // Only append source links for private destinations so shared pages never leak private titles/URLs.
    const sources =
      input.audience === "private"
        ? (await sourcesFor(who, meta.sources ?? [])).flatMap((s) =>
            "id" in s ? [s] : [],
          )
        : [];
    body = answerPage(
      { env, input: { prompt: canonicalTitle } },
      { reply: entry.body },
      sources,
    );
  }
  const signed = await signPreview(env, user.id, body, pageId);
  const made = await createLibraryPage({
    ...who,
    input: {
      ...signed,
      audience: input.audience,
      ...(input.spaceId ? { spaceId: input.spaceId } : {}),
      ...(input.folderId ? { folderId: input.folderId } : {}),
    },
  });
  if (input.draftId)
    await db.clearDraft(env, user.id, input.draftId, draftRevision);
  // The destination was just authorized, so its name is the member's to see.
  const place = input.folderId
    ? await libraryFolderName(env, input.folderId)
    : input.spaceId
      ? null
      : "Library";
  await db.appendEntry(env, user.id, {
    id: newId(),
    author: "assistant",
    body: `Created “${body.title}”.`,
    meta: {
      made: {
        id: made.id,
        title: body.title,
        audience: input.audience,
        ...(place ? { place } : {}),
      },
    },
  });
  return made;
}

export async function discardLibraryDraft({
  env,
  user,
  draftId,
  draftRevision,
}: Who & { draftId?: string; draftRevision?: number }) {
  requireEligible(env, user);
  if (draftId !== undefined || draftRevision !== undefined) {
    const row = await db.threadRow(env, user.id);
    const draft = row?.draft_json ? JSON.parse(row.draft_json) : null;
    if (!draft) return { ok: true as const };
    if (
      (draftId !== undefined && draft.id !== draftId) ||
      (draftRevision !== undefined && draft.revision !== draftRevision)
    ) {
      throw new ApiError(
        "conflict",
        "A newer draft arrived. Review it before discarding.",
        { reason: "draft_changed", revision: draft.revision },
      );
    }
    const cleared = await db.clearDraft(env, user.id, draft.id, draft.revision);
    if (!cleared) {
      const latest = await db.threadRow(env, user.id);
      const current = latest?.draft_json ? JSON.parse(latest.draft_json) : null;
      if (current) {
        throw new ApiError(
          "conflict",
          "A newer draft arrived. Review it before discarding.",
          { reason: "draft_changed", revision: current.revision },
        );
      }
    }
    return { ok: true as const };
  }
  await db.clearDraft(env, user.id);
  return { ok: true as const };
}

export async function markLibraryRead({ env, user }: Who, seq: number) {
  requireEligible(env, user);
  await db.markRead(env, user.id, seq);
  return { ok: true as const };
}

function toStoredApproval(
  approval: Approval,
  sourceMessageId: string,
  sourcePrompt: string,
): db.StoredLibraryConnectorApproval {
  const access = approval.access ?? "write";
  // #6139 DoR v3: Library writes are always single-run ("This run only").
  const allowScopes: LibraryApprovalScope[] = ["once"];
  if (access === "read") {
    if (approval.options.approve1h) allowScopes.push("1h");
    if (approval.options.approveAlways) allowScopes.push("always");
  }
  const expiresAt = new Date(
    approval.expiresAt ?? Date.now() + 5 * 60_000,
  ).toISOString();
  const title =
    approval.confirmation?.question ??
    `Allow ${approval.connectorName} to run ${approval.toolName}?`;
  return {
    approvalId: approval.approvalId,
    connectorId: approval.connectorId,
    connectorName: approval.connectorName,
    presetId: approval.presetId ?? null,
    accountLabel: approval.accountLabel ?? null,
    toolName: approval.toolName,
    access,
    title,
    ...(approval.confirmation?.message
      ? { scopeText: approval.confirmation.message }
      : {}),
    ...(Object.keys(approval.argsSummary).length > 0
      ? { argsSummary: approval.argsSummary }
      : {}),
    expiresAt,
    state: "pending",
    allowScopes,
    ...(approval.confirmation?.allowLabel
      ? { allowLabel: approval.confirmation.allowLabel }
      : {}),
    ...(approval.confirmation?.denyLabel
      ? { denyLabel: approval.confirmation.denyLabel }
      : {}),
    sourceMessageId,
    sourcePrompt,
  };
}

function toPublicApproval(
  stored: db.StoredLibraryConnectorApproval,
  liveState?: ConnectorReview["state"],
  nowMs = Date.now(),
): LibraryConnectorApproval {
  let state = stored.state;
  if (state === "pending") {
    if (Date.parse(stored.expiresAt) <= nowMs) {
      state = "expired";
    } else if (liveState === "expired" || liveState === "changed") {
      state = "expired";
    } else if (liveState === "cancelled") {
      state = "denied";
    } else if (liveState === "completed") {
      state = "approved";
    } else if (liveState === "failed" || liveState === "unknown") {
      state = "failed";
    }
  }
  return {
    approvalId: stored.approvalId,
    connectorId: stored.connectorId,
    connectorName: stored.connectorName,
    presetId: stored.presetId ?? null,
    accountLabel: stored.accountLabel ?? null,
    toolName: stored.toolName,
    access: stored.access,
    title: stored.title,
    ...(stored.scopeText ? { scopeText: stored.scopeText } : {}),
    ...(stored.argsSummary ? { argsSummary: stored.argsSummary } : {}),
    expiresAt: stored.expiresAt,
    state,
    allowScopes: stored.access === "write" ? ["once"] : stored.allowScopes,
    ...(stored.grantedScope ? { grantedScope: stored.grantedScope } : {}),
    ...(stored.grantExpiresAt ? { grantExpiresAt: stored.grantExpiresAt } : {}),
    ...(stored.decidedAt ? { decidedAt: stored.decidedAt } : {}),
    ...(stored.allowLabel ? { allowLabel: stored.allowLabel } : {}),
    ...(stored.denyLabel ? { denyLabel: stored.denyLabel } : {}),
    ...(stored.error ? { error: stored.error } : {}),
    ...(stored.sourcePrompt ? { retryPrompt: stored.sourcePrompt } : {}),
  };
}

const MAX_RESUME_OUTPUT_CHARS = 16_000;

/** #6139: resolves an inline personal connector approval in the caller's own Library thread. */
export async function decideLibraryApproval(
  who: Who & { input: LibraryThreadApprovalDecision },
): Promise<LibraryThreadApprovalResult> {
  const { env, user, input, exec } = who;
  requireEligible(env, user);
  const flags = await runtimeFlags(env, user, exec, { allowStale: false });
  if (!flags[AI_CONNECTORS_FLAG]) {
    throw new ApiError("not_found", "Connectors are disabled.");
  }
  if (!env.ASSISTANT_AGENT) {
    throw new ApiError("ai_unavailable", "The assistant is unavailable.");
  }
  const entry = await db.entryById(env, user.id, input.entryId);
  if (!entry || entry.author !== "assistant") {
    throw new ApiError("not_found", "Approval not found.");
  }
  const meta = db.metaOf(entry);
  const stored = meta.connectorApproval;
  if (
    !stored ||
    stored.approvalId !== input.approvalId ||
    stored.connectorId !== input.connectorId
  ) {
    throw new ApiError("not_found", "Approval not found.");
  }
  if (stored.state !== "pending") {
    throw new ApiError("conflict", "This request has already been handled.");
  }
  const effectiveAllowScopes: LibraryApprovalScope[] =
    stored.access === "write" ? ["once"] : stored.allowScopes;
  if (
    input.decision !== "deny" &&
    !effectiveAllowScopes.includes(input.decision)
  ) {
    throw new ApiError(
      "bad_request",
      stored.access === "write"
        ? "Write actions in Library can only be approved once."
        : "That approval option isn't available for this request.",
    );
  }
  const nowMs = timeouts.now();
  const nowIso = new Date(nowMs).toISOString();
  if (input.decision !== "deny" && Date.parse(stored.expiresAt) <= nowMs) {
    const expired: db.StoredLibraryConnectorApproval = {
      ...stored,
      state: "expired",
      decidedAt: nowIso,
      error: "This request expired before you responded.",
    };
    await db.setMeta(env, user.id, entry.id, {
      ...meta,
      connectorApproval: expired,
    });
    return {
      status: "expired",
      approval: toPublicApproval(expired, undefined, nowMs),
      notice: expired.error,
    };
  }
  const optionId =
    input.decision === "deny"
      ? "cancel"
      : input.decision === "1h"
        ? "approve_1h"
        : input.decision === "always"
          ? "approve_always"
          : "approve_once";
  const decisionPayload = {
    libraryThread: {
      userId: user.id,
      messageId: stored.sourceMessageId,
    },
    connectorId: stored.connectorId,
    approvalId: stored.approvalId,
    optionId,
    yes: true,
  };
  const stub = assistant(env, user.id);
  let outcome: DecideOutcome = await stub.decideOrRefresh(decisionPayload);
  if (outcome.brokerRefresh) {
    const refreshed = await refreshBrokerConnectorTokens(
      env,
      user.id,
      outcome.brokerRefresh.connectorId,
      outcome.brokerRefresh.presetId,
    );
    if (refreshed.ok) {
      outcome = await stub.decideOrRefresh(decisionPayload);
    } else if (refreshed.kind === "needs_reconnect") {
      outcome = await stub.decideOrRefresh({
        ...decisionPayload,
        brokerRefreshFailed: true,
      });
    } else {
      outcome = {
        state: "failed",
        notice: TRANSIENT_BROKER_REFRESH_MESSAGE,
      };
    }
  }

  if (input.decision === "deny") {
    if (outcome.state !== "cancelled") {
      if (outcome.state === "expired" || outcome.state === "changed") {
        const expired: db.StoredLibraryConnectorApproval = {
          ...stored,
          state: "expired",
          decidedAt: nowIso,
          error: outcome.notice,
        };
        await db.setMeta(env, user.id, entry.id, {
          ...meta,
          connectorApproval: expired,
        });
        return {
          status: "expired",
          approval: toPublicApproval(expired, undefined, nowMs),
          notice: outcome.notice,
        };
      }
      throw new ApiError("conflict", "This request has already been handled.");
    }
    const denied: db.StoredLibraryConnectorApproval = {
      ...stored,
      state: "denied",
      decidedAt: nowIso,
    };
    await db.setMeta(env, user.id, entry.id, {
      ...meta,
      connectorApproval: denied,
    });
    await db.appendEntry(env, user.id, {
      id: newId(),
      author: "assistant",
      body: `Got it, I skipped ${stored.connectorName}. Ask anytime if you want to try again.`,
      meta: {
        ...(typeof meta.replyTo === "number" ? { replyTo: meta.replyTo } : {}),
        ...(meta.model ? { model: meta.model } : {}),
      },
    });
    return {
      status: "denied",
      approval: toPublicApproval(denied, undefined, nowMs),
    };
  }

  if (outcome.approval) {
    const approvedParent: db.StoredLibraryConnectorApproval = {
      ...stored,
      state: "approved",
      grantedScope: outcome.grantedScope ?? input.decision,
      decidedAt: nowIso,
    };
    await db.setMeta(env, user.id, entry.id, {
      ...meta,
      connectorApproval: approvedParent,
    });
    const nextEntryId = newId();
    const childStored = toStoredApproval(
      outcome.approval,
      stored.sourceMessageId,
      stored.sourcePrompt,
    );
    await db.appendEntry(env, user.id, {
      id: nextEntryId,
      author: "assistant",
      body: `${childStored.connectorName} asked for confirmation before continuing.`,
      meta: {
        ...(typeof meta.replyTo === "number" ? { replyTo: meta.replyTo } : {}),
        ...(meta.model ? { model: meta.model } : {}),
        connectorApproval: childStored,
      },
    });
    return {
      status: "chained",
      approval: toPublicApproval(approvedParent, undefined, nowMs),
      nextEntryId,
      notice: outcome.notice,
    };
  }

  if (outcome.state === "expired" || outcome.state === "changed") {
    const expired: db.StoredLibraryConnectorApproval = {
      ...stored,
      state: "expired",
      decidedAt: nowIso,
      error: outcome.notice,
    };
    await db.setMeta(env, user.id, entry.id, {
      ...meta,
      connectorApproval: expired,
    });
    return {
      status: "expired",
      approval: toPublicApproval(expired, undefined, nowMs),
      notice: outcome.notice,
    };
  }

  if (outcome.state === "completed") {
    const grantedScope = outcome.grantedScope ?? input.decision;
    const approved: db.StoredLibraryConnectorApproval = {
      ...stored,
      state: "approved",
      grantedScope,
      ...(outcome.grantExpiresAt !== undefined
        ? { grantExpiresAt: new Date(outcome.grantExpiresAt).toISOString() }
        : {}),
      decidedAt: nowIso,
    };
    const rawOutput =
      typeof outcome.content === "string" && outcome.content.length > 0
        ? outcome.content.slice(0, MAX_RESUME_OUTPUT_CHARS)
        : outcome.notice;
    const queued = await db.queueApprovalResume(env, user.id, entry.id, {
      ...meta,
      connectorApproval: approved,
      connectorResume: {
        connectorName: stored.connectorName,
        presetId: stored.presetId ?? null,
        toolName: stored.toolName,
        access: stored.access,
        grantedScope,
        output: rawOutput,
        sourceMessageId: stored.sourceMessageId,
        sourcePrompt: stored.sourcePrompt,
      },
    });
    if (queued) {
      await runNext(env, user.id, exec);
    } else {
      await db.setMeta(env, user.id, entry.id, {
        ...meta,
        connectorApproval: approved,
      });
    }
    return {
      status: "approved",
      approval: toPublicApproval(approved, undefined, nowMs),
      resuming: queued,
    };
  }

  if (
    outcome.notice === "Approval unavailable." &&
    outcome.state &&
    outcome.state !== "proposal"
  ) {
    throw new ApiError("conflict", "This request has already been handled.");
  }

  const failed: db.StoredLibraryConnectorApproval = {
    ...stored,
    state: "failed",
    decidedAt: nowIso,
    error:
      outcome.notice ||
      `Couldn't complete the ${stored.connectorName} request.`,
  };
  await db.setMeta(env, user.id, entry.id, {
    ...meta,
    connectorApproval: failed,
  });
  return {
    status: "failed",
    approval: toPublicApproval(failed, undefined, nowMs),
    notice: failed.error,
  };
}
