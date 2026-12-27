// #5948: one lasting Library conversation per member. The server keeps it, runs
// each turn apart from the request, summarizes old turns for the model, files
// agents' replies into it, and is the only source of the context a mention may
// use, and then only on a page nobody else can read.
import {
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryDraftFormat,
  type LibraryThread,
  type LibraryThreadEntry,
  type LibraryThreadPromote,
  type LibraryThreadSend,
  type LibraryThreadStatus,
  type Member,
  newId,
} from "@oa/shared";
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
import { assistantSendStates, busOn } from "../services/bus.js";
import { docsCreationEnabled } from "../services/docs-available.js";
import * as db from "../services/library-thread.js";
import { search } from "../services/search.js";
import { assistant } from "./assistant-stub.js";
import { isEligibleForHostedAi } from "./eligibility.js";
import {
  answerPage,
  createLibraryPage,
  libraryAvailability,
  requireEligible,
  signPreview,
} from "./library.js";
import type { LibraryDraftBody } from "./library-preview.js";
import {
  runHostedAiTurn,
  SYNC_HTTP_MAX_STEPS,
  SYNC_HTTP_MAX_TOOL_CALLS,
  SYNC_HTTP_TOKEN_BUDGET,
  SYNC_HTTP_WALL_CLOCK_BUDGET_MS,
} from "./loop.js";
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

const TERMINAL_SEND_STATES = new Set(["delivered", "refused", "expired"]);

export async function readLibraryThread(
  who: Who & { before?: number },
): Promise<LibraryThread> {
  const { env, user } = who;
  requireEligible(env, user);
  let [row, found, sent, docs, latestBefore] = await Promise.all([
    db.threadRow(env, user.id),
    db.entries(env, user.id, PAGE_SIZE + 1, who.before),
    db.sends(env, user.id),
    docsCreationEnabled(env, user, who.exec),
    who.before ? db.entries(env, user.id, PAGE_SIZE) : Promise.resolve(null),
  ]);
  if (row?.run_id && (row.run_started_at ?? 0) < Date.now() - db.RUN_STALE_MS) {
    await db.expireStaleRun(env, user.id);
    [row, found, latestBefore] = await Promise.all([
      db.threadRow(env, user.id),
      db.entries(env, user.id, PAGE_SIZE + 1, who.before),
      who.before ? db.entries(env, user.id, PAGE_SIZE) : Promise.resolve(null),
    ]);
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
  const [missingRows, picturesByMessage] = await Promise.all([
    missingSeqs.length > 0
      ? db.entriesBySeqs(env, user.id, missingSeqs)
      : Promise.resolve([]),
    userEntryIds.length > 0
      ? libraryPicturesOf(env, user.id, userEntryIds)
      : Promise.resolve(new Map()),
  ]);
  for (const p of missingRows) {
    bySeq.set(p.seq, p);
  }
  const sentBySeq = new Map<number, { name: string; state: string }[]>();
  for (const s of sent) {
    const list = sentBySeq.get(s.message_seq);
    const item = {
      name: s.agent,
      state: effectiveState.get(s.chain_id) ?? s.state,
    };
    if (list) list.push(item);
    else sentBySeq.set(s.message_seq, [item]);
  }
  // Status, unread and empty describe the conversation, not the page asked for.
  const latest = latestBefore ?? rows;
  const last = [...latest]
    .reverse()
    .find((r) => r.author === "user" && r.status);
  const running = row?.run_id
    ? latest.find((r) => r.seq === row.run_seq)
    : undefined;
  const resolvePage = createPageResolver(who);
  const [out, liveSteps] = await Promise.all([
    Promise.all(
      parsed.map(async ({ row: r, meta }): Promise<LibraryThreadEntry> => {
        const to = sentBySeq.get(r.seq);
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
        return {
          id: r.id,
          seq: r.seq,
          role: r.author,
          body: r.body,
          createdAt: new Date(r.created_at).toISOString(),
          ...(r.status ? { status: r.status } : {}),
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
          ...(meta.agent ? { agent: meta.agent } : {}),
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
): Promise<number | null> {
  const runId = newId();
  if (!(await db.claimRun(env, userId, runId))) return null;
  const claimed = (await db.threadRow(env, userId))?.run_seq ?? null;
  // The member's Assistant object runs it, past the request's lifetime.
  if (env.ASSISTANT_AGENT) {
    await assistant(env, userId).startLibraryTurn(userId, runId);
    return claimed;
  }
  const { trackHostedAiTask } = await import("./dispatch.js");
  trackHostedAiTask(runLibraryTurn(env, userId, runId), exec);
  return claimed;
}

/** Accepts a message: it is stored before anything else can fail. */
export async function sendLibraryMessage(
  who: Who & { input: LibraryThreadSend },
): Promise<{ id: string; status: "delivered" | "queued" | "sent" }> {
  const { env, user, input, exec } = who;
  requireEligible(env, user);
  const id = newId();
  if (input.to) return sendToAgent(who, id, input.to);
  const availability = await libraryAvailability(who);
  if (!availability.available)
    throw new ApiError("ai_unavailable", "Hosted AI is currently unavailable.");
  if (input.format === "doc" && !availability.docs)
    throw new ApiError("bad_request", "That format isn’t available here.", {
      path: "format",
    });
  await db.ensureThread(env, user.id);
  if (input.retryEntryId) {
    const source = await db.entryById(env, user.id, input.retryEntryId);
    if (!source || source.author !== "user")
      throw new ApiError("not_found", "That message is no longer available.");
    const sourcePics =
      (await libraryPicturesOf(env, user.id, [source.id])).get(source.id) ?? [];
    const prompt = input.prompt.length > 0 ? input.prompt : source.body;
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

async function sendToAgent(
  { env, user, input }: Who & { input: LibraryThreadSend },
  id: string,
  to: NonNullable<LibraryThreadSend["to"]>,
): Promise<{ id: string; status: "sent" }> {
  const unavailable = new ApiError(
    "conflict",
    "That agent can’t be reached right now.",
  );
  if (!env.ASSISTANT_AGENT || !busOn(env)) throw unavailable;
  await db.ensureThread(env, user.id);
  const seq = await db.appendEntry(env, user.id, {
    id,
    author: "user",
    body: input.prompt,
    status: "sent",
  });
  let sent = false;
  try {
    const result = await assistant(env, user.id).sendBusMessage(
      user.id,
      { to: to.name, to_namespace: to.namespace, text: input.prompt },
      undefined,
      { messageSeq: seq },
    );
    sent = !!result?.ok;
  } finally {
    if (!sent) await db.dropEntry(env, user.id, id);
  }
  if (!sent) throw unavailable;
  return { id, status: "sent" };
}

export async function stopLibraryTurn({ env, user }: Who) {
  requireEligible(env, user);
  return { stopped: await db.stopRun(env, user.id) };
}

export async function eraseLibraryThread({ env, user }: Who) {
  // Tombstone pictures & drop thread rows atomically first, then drain R2 + DB rows.
  await db.eraseThread(env, user.id);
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

/** One turn. Every failure lands in the conversation; nothing is thrown. */
export async function runLibraryTurn(
  env: Env,
  userId: string,
  runId: string,
): Promise<void> {
  const auth = await mintHostedAiJobCaller(env, userId);
  if (!auth || !isEligibleForHostedAi(env, auth.user)) return;
  const { user, caller } = auth;
  if (!(await libraryThreadOn(env, user))) return;
  const message = await db.startRun(env, userId, runId);
  if (!message) return;
  const who = { env, user, caller };
  const meta = db.metaOf(message);
  // False once Stop or Erase took the run: then nothing more happens.
  let finished = false;
  try {
    const { docs } = await libraryAvailability(who);
    const formats: LibraryDraftFormat[] = [
      ...(docs ? (["doc"] as const) : []),
      "html",
      "slides",
    ];
    const format = meta.format as LibraryDraftFormat | undefined;
    const pictureCount = meta.pictureCount ?? 0;
    const modelPrompt =
      message.body.trim() ||
      (pictureCount === 1
        ? "The user attached 1 picture with no text. Examine the attached picture, briefly describe what is relevant, and offer how you can help."
        : "The user attached pictures with no text. Examine the attached pictures, briefly describe what is relevant, and offer how you can help.");
    const turn = await runHostedAiTurn({
      env,
      user,
      caller,
      prompt: modelPrompt,
      model: meta.model as never,
      entryPoint: "library",
      previewFormats: formats,
      untrustedContext: true,
      libraryThread: { messageSeq: message.seq, messageId: message.id },
      cancelled: async () => !(await db.runIsCurrent(env, userId, runId)),
      onToolStep: async (name, args) => {
        const safeQuery =
          name === "search_artifacts" && typeof args.q === "string"
            ? verbatimPromptSlice(args.q, message.body, 60)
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
      wallClockBudgetMs: SYNC_HTTP_WALL_CLOCK_BUDGET_MS,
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
        ...(await lookingAt(who, meta.context)),
        ...(await threadData(env, userId, message.seq)),
      ],
    });
    const preview = turn.effects.preview;
    if (!preview && turn.stoppedReason === "unavailable")
      throw new ApiError("ai_unavailable", "Assistant couldn’t finish.");
    const steps = (await db.threadRow(env, userId))?.steps_json;
    const previous = (await db.threadRow(env, userId))?.draft_json;
    const hints =
      !preview &&
      !turn.effects.read?.length &&
      turn.effects.searchQueries?.length
        ? await noMatchHints(
            who,
            message.body,
            turn.effects.searched,
            turn.effects.searchQueries,
          )
        : {};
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
          replyTo: message.seq,
          ...(preview ? { drafted: true } : {}),
          ...(turn.effects.read?.length
            ? { sources: turn.effects.read.slice(0, 20) }
            : {}),
          ...(steps ? { steps: JSON.parse(steps) } : {}),
          ...hints,
          ...(!preview && docs && turn.stoppedReason === "completed"
            ? { pageId: newId() }
            : {}),
        },
      },
    });
  } catch (err) {
    if (!(await db.runIsCurrent(env, userId, runId))) return;
    logWarn(
      "library_thread_turn_failed",
      err instanceof Error ? err.name : "unknown",
    );
    finished = await db.finishRun(env, userId, runId, {
      status: "failed",
      error:
        err instanceof ApiError &&
        ["insufficient_credits", "rate_limited", "plan_read_only"].includes(
          err.code,
        )
          ? err.message
          : "Assistant couldn’t finish. Your message is kept.",
    });
  }
  if (!finished || !(await libraryThreadOn(env, user))) return;
  await compactLibraryThread(env, userId).catch((err) =>
    logWarn(
      "library_thread_compact_failed",
      err instanceof Error ? err.name : "unknown",
    ),
  );
  await runNext(env, userId);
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
 * stay: the member can still read them.
 */
export async function compactLibraryThread(env: Env, userId: string) {
  const auth = await mintHostedAiJobCaller(env, userId);
  if (!auth || !isEligibleForHostedAi(env, auth.user)) return;
  if (!(await libraryThreadOn(env, auth.user))) return;
  const row = await db.threadRow(env, userId);
  if (!row) return;
  const rows = (
    await db.entries(env, userId, 500, undefined, row.summary_through)
  ).filter((r) => r.status !== "queued" && r.status !== "delivered");
  if (
    rows.length <= budget.keep ||
    estimateTokens(transcript(rows)) <= budget.tokens
  )
    return;
  const old = rows.slice(0, -budget.keep);
  // One pass summarizes what fits; the rest waits for the next turn.
  while (old.length > 1 && estimateTokens(transcript(old)) > budget.tokens * 3)
    old.pop();
  const turn = await runHostedAiTurn({
    env,
    user: auth.user,
    caller: auth.caller,
    entryPoint: "library",
    toolless: true,
    skipRateLimit: true,
    untrustedContext: true,
    reasoningEffort: "low",
    maxSteps: 1,
    tokenBudget: 32_000,
    wallClockBudgetMs: 60_000,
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
  if (turn.stoppedReason !== "completed" || !turn.reply.trim()) return;
  await db.setSummary(
    env,
    userId,
    turn.reply.slice(0, 6_000),
    row.summary_through,
    old[old.length - 1],
  );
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
