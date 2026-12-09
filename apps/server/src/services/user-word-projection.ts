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

// The index never stores another owner's private agent handles in a guest's searchable text.
export function guestWords(c: StoredComment, row: Word) {
  const agents = [
    ...(c.mentions ?? []),
    ...(c.ask?.to ?? []).flatMap((p) => (p.kind === "agent" ? [p] : [])),
  ];
  const pairs: [string, string][] = agents
    .filter((p) => p.owner !== row.userId)
    .map((p) => [p.name, "agent"]);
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
