import {
  type CommentAuthor,
  type CommentThread,
  type DecisionEntry,
  type DecisionsList,
  type Inbox,
  viewerPath,
} from "@oa/shared";
import { canCtx, capOfCaller, meetsLevel } from "../auth/authz.js";
import { can, capsReads, isGuestRole } from "../auth/policy.js";
import type { Env } from "../env.js";
import {
  authorizePage,
  listDecisionRows,
  type RequestCaller,
  readableTitles,
} from "../page-reads/index.js";
import { type CommentViewer, listThread, usersById } from "./comments.js";
import { inboxOf } from "./inbox.js";
import { getProfile, personName } from "./users.js";

type MeCaller = Extract<RequestCaller, { kind: "user" }>;

/** Max distinct readable artifacts whose Durable Objects we read to enrich `was` history. */
const MAX_ENRICH_ARTIFACTS = 8;
/** Max distinct threads per artifact to enrich from the DO. */
const MAX_ENRICH_THREADS_PER_ARTIFACT = 8;
/** Bounded concurrency for lightweight DO thread enrichment. */
const ENRICH_CONCURRENCY = 4;

export const DECISION_HISTORY_LIMIT = 100;

const DECISION_KINDS = [
  "decision",
  "own_words_answer",
  "signoff_vote",
] as const;

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (next < items.length) {
        const idx = next++;
        const item = items[idx];
        if (item !== undefined) await fn(item);
      }
    },
  );
  await Promise.all(workers);
}

function threadParam(href: string): string {
  try {
    return new URL(href, "https://oa.local").searchParams.get("thread") ?? "";
  } catch {
    return "";
  }
}

function stripAskPrefix(text: string, actor: CommentAuthor | null): string {
  if (actor) {
    const prefix = `${actor.name} asks: `;
    if (text.startsWith(prefix)) return text.slice(prefix.length);
  }
  return text;
}

function answerTextOf(
  kind: "decision" | "own_words_answer" | "signoff_vote",
  optionLabel: string | null,
  optionId: string | null,
  text: string | null,
): string {
  if (kind === "own_words_answer") {
    return text || optionLabel || optionId || "Answered";
  }
  if (kind === "signoff_vote") {
    if (optionId === "ready") return "Ready";
    return text ? `Not yet — ${text}` : "Not yet";
  }
  return optionLabel || text || optionId || "Decided";
}

/**
 * #2456 Phase 2 Slice A: lists the caller's decisions (from `user_words`) and
 * open asks waiting on them (from `inboxOf`), enriched with #2381 pick history
 * (`was`) from each ask's home Durable Object (bounded to MAX_ENRICH_ARTIFACTS).
 */
export async function listMyDecisions(
  env: Env,
  caller: MeCaller,
  opts?: Parameters<typeof listMyDecisionsWithLegacy>[2],
): Promise<DecisionsList> {
  const { items } = await listMyDecisionsWithLegacy(env, caller, opts);
  return { items };
}

/**
 * #4549: `listMyDecisions` plus the ids of decided items whose `user_words`
 * row predates the materialized ask state (`ask_state` NULL) and that this
 * call did not read from their Durable Object. Only those still need a DO
 * read; every other decision is complete from D1.
 */
export async function listMyDecisionsWithLegacy(
  env: Env,
  caller: MeCaller,
  opts?: {
    excludeMemory?: boolean;
    inbox?: Inbox | Promise<Inbox>;
    history?: { cursor?: string; changed?: boolean; pages?: readonly string[] };
    /** Only explicit is:snoozed searches include open asks in Later. */
    includeSnoozed?: boolean;
    /**
     * When `false`, skips DO thread reads inside `listMyDecisions`. Only pass
     * `false` when the caller performs its own post-filter DO thread hydration
     * for withdrawn/replaced checks, `was` history, and `ask.answer.by`
     * attribution (e.g. `inbox-search.ts`).
     */
    enrich?: boolean;
  },
): Promise<DecisionsList & { legacy: Set<string>; nextCursor?: string }> {
  const [rows, inbox, profile] = await Promise.all([
    listDecisionRows(
      env,
      caller,
      {
        limit: DECISION_HISTORY_LIMIT,
        kinds: DECISION_KINDS,
        ...opts?.history,
      },
      opts,
    ),
    opts?.inbox !== undefined
      ? Promise.resolve(opts.inbox)
      : inboxOf(env, caller, undefined, opts),
    getProfile(env, caller.user.id),
  ]);

  const myName = personName({
    email: caller.user.email,
    name: profile.suggestedName,
    displayName: profile.displayName,
  });
  const meActor: CommentAuthor = {
    kind: "user",
    id: caller.user.id,
    name: myName,
    me: true,
  };

  // #4549: a row with its ask state materialized is complete; a withdrawn or
  // replaced ask, or one an agent answered, is not a decision to show.
  const decidedWords = rows.filter(
    (row) => row.askState === null || row.askState === "live",
  );
  // Only rows from before the projection may need their Durable Object.
  const legacyWords = decidedWords.filter((row) => row.askState === null);
  // Who made a sign-off's final call when it was not the caller.
  const otherIds = [
    ...new Set(
      decidedWords.flatMap((row) =>
        row.final && row.final.by !== caller.user.id ? [row.final.by] : [],
      ),
    ),
  ];

  // Collect titles for all readable decided artifacts via page-reads (enforces
  // readableSql — excluding revoked shares, trashed pages, and sealed folders —
  // and chunks by 50).
  const titleIds = [...new Set(decidedWords.map((e) => e.artifactId))];
  const [titles, others] = await Promise.all([
    readableTitles(env, caller, titleIds),
    otherIds.length
      ? usersById(env, otherIds)
      : Promise.resolve(new Map<string, never>()),
  ]);

  const deniedArtifacts = new Set<string>();
  const loadedThreads = new Map<string, CommentThread>();

  if (opts?.enrich !== false) {
    // Group needed threads per readable artifact (deduplicated) for lightweight
    // DO enrichment of `was` pick history and live withdrawn/replaced checks.
    const threadsWantedByArtifact = new Map<string, Map<string, Set<string>>>();
    for (const entry of legacyWords) {
      if (!titles.has(entry.artifactId)) continue;
      let byThread = threadsWantedByArtifact.get(entry.artifactId);
      if (!byThread) {
        if (threadsWantedByArtifact.size >= MAX_ENRICH_ARTIFACTS) continue;
        byThread = new Map();
        threadsWantedByArtifact.set(entry.artifactId, byThread);
      }
      let commentIds = byThread.get(entry.threadId);
      if (!commentIds) {
        if (byThread.size >= MAX_ENRICH_THREADS_PER_ARTIFACT) continue;
        commentIds = new Set();
        byThread.set(entry.threadId, commentIds);
      }
      commentIds.add(entry.commentId);
    }

    const guest = isGuestRole(caller.user.role);
    const capped = capsReads(capOfCaller(caller));

    const enrichJobs = [...threadsWantedByArtifact.entries()];
    await runBounded(
      enrichJobs,
      ENRICH_CONCURRENCY,
      async ([artifactId, byThread]) => {
        const auth = await authorizePage(
          env,
          caller,
          artifactId,
          "comments.read",
        ).catch(() => null);
        if (
          !auth ||
          auth.artifact.deletedAt != null ||
          auth.artifact.comments !== 1
        ) {
          deniedArtifacts.add(artifactId);
          return;
        }
        const viewer: CommentViewer = {
          userId: caller.user.id,
          short: null,
          guest,
          capped,
          moderator: can(
            auth.level,
            "comments.moderate",
            canCtx(caller, auth.artifact),
          ),
          owner: meetsLevel(auth.level, "owner"),
          caller,
        };
        for (const [threadId, commentIds] of byThread) {
          const singleCommentId =
            commentIds.size === 1 ? [...commentIds][0] : undefined;
          try {
            const list = await listThread(
              env,
              artifactId,
              viewer,
              threadId,
              singleCommentId,
            );
            const thread = list.threads[0];
            if (thread) {
              loadedThreads.set(`${artifactId}:${threadId}`, thread);
            }
          } catch {
            // Transient DO failure after authorizePage succeeded: keep the D1
            // user_words decision entry without `was` enrichment rather than
            // dropping valid decisions.
          }
        }
      },
    );
  }

  const items: DecisionEntry[] = [];
  const seen = new Set<string>();
  const legacy = new Set<string>();

  for (const entry of decidedWords) {
    const key = `${entry.artifactId}:${entry.commentId}`;
    if (seen.has(key)) continue;
    // Never emit decisions for unreadable/revoked/trashed/sealed artifacts.
    const title = titles.get(entry.artifactId);
    if (title === undefined) continue;
    if (deniedArtifacts.has(entry.artifactId)) continue;

    let was: DecisionEntry["was"];
    let answer = answerTextOf(
      entry.kind as (typeof DECISION_KINDS)[number],
      entry.optionLabel,
      entry.optionId,
      entry.text,
    );
    let question = entry.question ?? "";
    let actor: CommentAuthor = meActor;
    let decidedByMe = true;
    let ownWords = entry.kind === "own_words_answer";

    if (entry.askState !== null) {
      // #4549: the same projection the DO read below makes, from D1.
      if (entry.was) was = entry.was;
      if (entry.final) {
        if (entry.final.label) {
          answer = entry.final.label;
          ownWords = entry.final.ownWords;
        }
        if (entry.final.by !== caller.user.id) {
          const other = others.get(entry.final.by);
          actor = {
            kind: "user",
            id: entry.final.by,
            name: other?.name ?? "Someone",
            me: false,
          };
          decidedByMe = false;
        }
      }
    } else if (!loadedThreads.has(`${entry.artifactId}:${entry.threadId}`)) {
      legacy.add(`dec:${entry.artifactId}:${entry.commentId}`);
    }

    const thread = loadedThreads.get(`${entry.artifactId}:${entry.threadId}`);
    if (thread) {
      const comment = thread.comments.find((c) => c.id === entry.commentId);
      const ask = comment?.ask;
      if (ask) {
        if (ask.withdrawn || ask.replacedBy) continue;
        if (ask.question) question = ask.question;
        if (ask.answer?.was) {
          const prevOpt = ask.options.find(
            (o) => o.id === ask.answer?.was?.optionId,
          );
          was = {
            optionId: ask.answer.was.optionId,
            label: prevOpt?.label ?? ask.answer.was.optionId,
            at: ask.answer.was.at,
          };
        }
        if (ask.answer) {
          const opt = ask.options.find((o) => o.id === ask.answer?.optionId);
          if (ask.answer.ownWords?.text) {
            answer = ask.answer.ownWords.text;
            ownWords = true;
          } else if (opt?.label) {
            answer = opt.label;
            ownWords = false;
          }
          if (ask.answer.by && !ask.answer.by.me) {
            actor = ask.answer.by;
            decidedByMe = false;
          } else {
            actor = meActor;
            decidedByMe = true;
          }
        }
      }
    }

    seen.add(key);
    items.push({
      id: `dec:${entry.artifactId}:${entry.commentId}`,
      status: "decided",
      artifact: { id: entry.artifactId, title },
      threadId: entry.threadId,
      commentId: entry.commentId,
      question,
      answer,
      ...(ownWords ? { ownWords: true } : {}),
      actor,
      decidedByMe,
      ...(was ? { was } : {}),
      at: entry.at,
      href: `${viewerPath(entry.artifactId)}?thread=${encodeURIComponent(entry.threadId)}`,
    });
  }

  const open = opts?.history?.cursor
    ? []
    : opts?.includeSnoozed
      ? [...inbox.needsYou, ...inbox.later]
      : inbox.needsYou;
  for (const x of open) {
    if (x.kind !== "ask" || !x.artifact) continue;
    const commentId = x.id.startsWith("ask:") ? x.id.slice(4) : x.id;
    const key = `${x.artifact.id}:${commentId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      id: x.id,
      status: "open",
      artifact: x.artifact,
      threadId: threadParam(x.href),
      commentId,
      question: stripAskPrefix(x.text, x.actor),
      answer: null,
      actor: x.actor,
      decidedByMe: false,
      at: x.createdAt,
      href: x.href,
    });
  }

  items.sort((a, b) =>
    b.at > a.at ? 1 : b.at < a.at ? -1 : a.id.localeCompare(b.id),
  );

  // Advance by the last SQL row, even if a later ACL check dropped it.
  const last = rows.at(-1);
  const nextCursor =
    last && rows.length === DECISION_HISTORY_LIMIT
      ? [last.at, last.artifactId, last.commentId, last.kind].join("|")
      : undefined;
  return { items, legacy, nextCursor };
}
