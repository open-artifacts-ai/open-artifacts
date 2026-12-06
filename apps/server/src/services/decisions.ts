import {
  type CommentAuthor,
  type CommentThread,
  type DecisionEntry,
  type DecisionsList,
  viewerPath,
} from "@oa/shared";
import { canCtx, capOfCaller, meetsLevel } from "../auth/authz.js";
import { can, capsReads, isGuestRole } from "../auth/policy.js";
import type { Env } from "../env.js";
import { authorizePage, type RequestCaller } from "../page-reads/index.js";
import { pageTitles } from "./ask-slots.js";
import { type CommentViewer, listComments } from "./comments.js";
import { inboxOf } from "./inbox.js";
import { listUserDecisions } from "./user-words.js";
import { getProfile, personName } from "./users.js";

type MeCaller = Extract<RequestCaller, { kind: "user" }>;

/** Max distinct artifacts whose Durable Objects we read to enrich `was` history. */
const MAX_ENRICH_ARTIFACTS = 15;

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
): Promise<DecisionsList> {
  const [words, inbox, profile] = await Promise.all([
    listUserDecisions(env, caller, null, { limit: 100 }),
    inboxOf(env, caller),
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

  const decidedWords = words.entries.filter(
    (
      e,
    ): e is typeof e & {
      kind: "decision" | "own_words_answer" | "signoff_vote";
    } =>
      e.kind === "decision" ||
      e.kind === "own_words_answer" ||
      e.kind === "signoff_vote",
  );

  // Collect titles for all decided artifacts in one D1 read.
  const titleIds = [...new Set(decidedWords.map((e) => e.artifactId))];
  const titles = await pageTitles(env, titleIds);

  // Bounded DO enrichment for `was` pick history and live withdrawn/replaced checks.
  const threadsByArtifact = new Map<string, CommentThread[] | null>();
  const guest = isGuestRole(caller.user.role);
  const capped = capsReads(capOfCaller(caller));
  for (const artifactId of titleIds.slice(0, MAX_ENRICH_ARTIFACTS)) {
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
      threadsByArtifact.set(artifactId, null);
      continue;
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
      caller,
    };
    const list = await listComments(env, auth, "all", {
      ...viewer,
      owner: meetsLevel(auth.level, "owner"),
    }).catch(() => null);
    threadsByArtifact.set(artifactId, list ? list.threads : null);
  }

  const items: DecisionEntry[] = [];
  const seen = new Set<string>();

  for (const entry of decidedWords) {
    const key = `${entry.artifactId}:${entry.commentId}`;
    if (seen.has(key)) continue;
    const loaded = threadsByArtifact.get(entry.artifactId);
    // If we explicitly checked this artifact and it's unreadable/deleted, skip it.
    if (loaded === null) continue;

    let was: DecisionEntry["was"];
    let answer = answerTextOf(
      entry.kind,
      entry.optionLabel,
      entry.optionId,
      entry.text,
    );
    let question = entry.question ?? "";

    if (loaded) {
      const thread = loaded.find((t) => t.id === entry.threadId);
      const comment = thread?.comments.find((c) => c.id === entry.commentId);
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
          } else if (opt?.label) {
            answer = opt.label;
          }
        }
      }
    }

    seen.add(key);
    const title = titles.get(entry.artifactId) ?? "Untitled page";
    items.push({
      id: `dec:${entry.artifactId}:${entry.commentId}`,
      status: "decided",
      artifact: { id: entry.artifactId, title },
      threadId: entry.threadId,
      commentId: entry.commentId,
      question,
      answer,
      ...(entry.kind === "own_words_answer" ? { ownWords: true } : {}),
      actor: meActor,
      decidedByMe: true,
      ...(was ? { was } : {}),
      at: entry.at,
      href: `${viewerPath(entry.artifactId)}?thread=${encodeURIComponent(entry.threadId)}`,
    });
  }

  // Open asks waiting on the caller (Needs you + Later).
  for (const x of [...inbox.needsYou, ...inbox.later]) {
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

  return { items };
}
