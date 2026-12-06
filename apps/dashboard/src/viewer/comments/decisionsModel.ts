import type { Comment, CommentThread } from "@oa/shared";
import { isSendingAnswer, needsMe } from "./askState";
import { optionIdOf } from "./ownWords";

/** A row in the page’s Decisions tab. */
type DecisionBase = {
  /** The ask's comment id. */
  id: string;
  thread: CommentThread;
  comment: Comment;
  ask: NonNullable<Comment["ask"]>;
  at: string;
};

export type Decision = DecisionBase &
  (
    | {
        kind: "decision";
        answer: NonNullable<NonNullable<Comment["ask"]>["answer"]>;
      }
    | { kind: "signoff" }
    | { kind: "waiting" }
  );

/**
 * Open asks (waiting on you first, then waiting on someone else, plus open split
 * sign-offs) first, then settled asks newest first. A decision still on its way
 * (the optimistic pick) is treated as still open, and a resolved thread keeps
 * its settled decisions.
 */
export function decisionsOf(threads: readonly CommentThread[]): Decision[] {
  const out: Decision[] = [];
  for (const thread of threads)
    for (const comment of thread.comments) {
      const ask = comment.ask;
      const answer = ask?.answer;
      if (!ask) continue;
      if (ask.shape === "signoff") {
        if (ask.signoffState === "ready" || ask.signoffState === "split") {
          out.push({
            id: comment.id,
            thread,
            comment,
            ask,
            kind: "signoff",
            at: answer?.at ?? ask.picks?.at(-1)?.at ?? comment.createdAt,
          });
          continue;
        }
        if (
          thread.status === "open" &&
          !ask.closed &&
          !ask.withdrawn &&
          !ask.replacedBy
        ) {
          out.push({
            kind: "waiting",
            id: comment.id,
            thread,
            comment,
            ask,
            at:
              ask.handoffs?.at(-1)?.at ??
              ask.picks?.at(-1)?.at ??
              comment.createdAt,
          });
        }
        continue;
      }
      if (!answer || isSendingAnswer(answer)) {
        if (
          thread.status === "open" &&
          !ask.closed &&
          !ask.withdrawn &&
          !ask.replacedBy
        ) {
          out.push({
            kind: "waiting",
            id: comment.id,
            thread,
            comment,
            ask,
            at:
              ask.handoffs?.at(-1)?.at ??
              ask.picks?.at(-1)?.at ??
              comment.createdAt,
          });
        }
        continue;
      }
      out.push({
        id: comment.id,
        thread,
        comment,
        ask,
        answer,
        kind: "decision",
        at: answer.at,
      });
    }
  const open = (d: Decision) =>
    d.kind === "waiting" ||
    (d.kind === "signoff" && d.ask.signoffState === "split" && !d.ask.closed);
  return out.sort(
    (a, b) =>
      Number(open(b)) - Number(open(a)) ||
      (open(a) && open(b)
        ? Number(needsMe(b.ask)) - Number(needsMe(a.ask))
        : 0) ||
      b.at.localeCompare(a.at),
  );
}

/** Weigh-ins on a decision: everyone's latest pick but the decider's own, and how many differed. */
export function weighIns(d: Extract<Decision, { kind: "decision" }>): {
  n: number;
  differed: number;
} {
  const views = (d.ask.picks ?? []).filter((p) =>
    d.answer.by.id
      ? p.by.id !== d.answer.by.id
      : p.by.name !== d.answer.by.name,
  );
  const choice = d.answer.startedFromOptionId ?? optionIdOf(d.answer);
  return {
    n: views.length,
    differed: views.filter((p) => optionIdOf(p) !== choice).length,
  };
}
