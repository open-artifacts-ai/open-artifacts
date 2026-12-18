import {
  type StoredActor,
  type StoredComment,
  signoffState,
} from "../runtime/comments-store.js";
import {
  isPrivateAgent,
  knownProduct,
  plainAgentName,
} from "./agent-display.js";
import { isTyped, maskBody, personalPick } from "./comment-provenance.js";

export type WordKind =
  | "decision"
  | "own_words_answer"
  | "typed_comment"
  | "signoff_vote";
export type Word = {
  kind: WordKind;
  userId: string;
  at: string;
  question: string | null;
  text: string;
  optionLabel: string | null;
  optionId: string | null;
  eligible: boolean;
  signoff: {
    outcome: "ready" | "split" | "waiting";
    count: number;
    total: number;
  } | null;
};

export function projectWords(c: StoredComment): Word[] {
  if (c.deleted) return [];
  const rows: Word[] = [];
  const visible = (actor: StoredActor) =>
    isTyped(actor) &&
    !c.held?.some((h) => h.state === "held" && h.owner === actor.ref);
  if (visible(c.author) && !c.author.ownWordsMirror && c.body)
    rows.push({
      kind: "typed_comment",
      userId: c.author.ref,
      at: c.editedAt ?? c.createdAt,
      question: null,
      text: c.body,
      optionLabel: null,
      optionId: null,
      eligible: false,
      signoff: null,
    });
  const a = c.ask;
  if (!a) return rows;
  const votes = new Map(a.history?.map((p) => [p.by.ref, p]));
  const signoff =
    a.shape === "signoff"
      ? {
          outcome: signoffState(a),
          count: [...votes.values()].filter((p) => p.optionId === "ready")
            .length,
          total: a.to.length,
        }
      : null;
  const picks = signoff ? votes.values() : a.answer ? [a.answer] : [];
  for (const p of picks) {
    if (!visible(p.by)) continue;
    const label =
      a.options.find((o) => o.id === p.optionId)?.label ?? p.optionId;
    rows.push({
      kind: signoff
        ? "signoff_vote"
        : p.ownWords === undefined
          ? "decision"
          : "own_words_answer",
      userId: p.by.ref,
      at: p.at,
      question: a.question,
      text:
        p.ownWords ??
        ("reason" in p && typeof p.reason === "string" ? p.reason : ""),
      optionLabel: p.optionId ? label : null,
      optionId: p.optionId || null,
      eligible: personalPick(c, p.by.ref),
      signoff,
    });
  }
  return rows;
}

/** Agent names a guest must not see in another owner's words, masked to "agent". */
function guestPairs(c: StoredComment, userId: string): [string, string][] {
  const agents = [
    ...(c.mentions ?? []),
    ...(c.ask?.to ?? []).flatMap((p) => (p.kind === "agent" ? [p] : [])),
  ];
  return agents.filter((p) => p.owner !== userId).map((p) => [p.name, "agent"]);
}

// The index never stores another owner's private agent handles in a guest's searchable text.
export function guestWords(c: StoredComment, row: Word) {
  const pairs = guestPairs(c, row.userId);
  return {
    question: row.question === null ? null : maskBody(row.question, pairs),
    text: maskBody(row.text, pairs),
    optionLabel:
      row.optionLabel === null ? null : maskBody(row.optionLabel, pairs),
  };
}

// Filter on the visible name at the time of the ask. A private PAT label is searchable only by its owner.
export function askingAgent(
  author: StoredActor,
  userId: string,
  guest: boolean,
): string | null {
  const agent = author.agent;
  if (!agent) return null;
  if (agent.identity)
    return guest && author.ref !== userId
      ? null
      : plainAgentName(agent.identity.name);
  if (author.ref === userId) return plainAgentName(agent.name);
  return isPrivateAgent(agent.via) ? null : knownProduct(agent.name);
}

/**
 * #4549: the ask's live state, materialized on each decision row of
 * `user_words` so Inbox > Decisions reads it from D1 instead of every
 * decision's Durable Object. `askState`: "live", or why the row is not a
 * decision to show ("withdrawn", "replaced", or "agent" when the final answer
 * is not a typed human's). `was`: the decision this one changed (#2381, the
 * same rule as the thread view). `final`: the ask's current answer.
 */
export type AskFacts = {
  askState: "live" | "withdrawn" | "replaced" | "agent";
  was: {
    optionId: string;
    label: string;
    guestLabel: string;
    at: string;
  } | null;
  final: {
    by: string;
    label: string;
    guestLabel: string;
    ownWords: boolean;
  } | null;
};

export function askFacts(c: StoredComment, userId: string): AskFacts | null {
  const a = c.ask;
  if (!a) return null;
  const pairs = guestPairs(c, userId);
  const label = (id: string) => a.options.find((o) => o.id === id)?.label ?? id;
  const answer = a.answer;
  const askState = a.withdrawn
    ? "withdrawn"
    : a.replacedBy
      ? "replaced"
      : answer && !(answer.by.kind === "user" && isTyped(answer.by))
        ? "agent"
        : "live";
  let was: AskFacts["was"] = null;
  if (answer) {
    const mine = (a.history ?? []).filter(
      (p) =>
        p.by.ref === answer.by.ref &&
        p.decision === true &&
        p.ownWords === undefined,
    );
    const current = answer.startedFromOptionId ?? answer.optionId;
    for (let i = mine.length - 1; i >= 0; i--) {
      const p = mine[i];
      if (p && p.optionId !== current) {
        const text = label(p.optionId);
        was = {
          optionId: p.optionId,
          label: text,
          guestLabel: maskBody(text, pairs),
          at: p.at,
        };
        break;
      }
    }
  }
  const finalText = answer
    ? (answer.ownWords ?? (answer.optionId ? label(answer.optionId) : ""))
    : "";
  return {
    askState,
    was,
    final: answer
      ? {
          by: answer.by.ref,
          label: finalText,
          guestLabel: maskBody(finalText, pairs),
          ownWords: answer.ownWords !== undefined,
        }
      : null,
  };
}
