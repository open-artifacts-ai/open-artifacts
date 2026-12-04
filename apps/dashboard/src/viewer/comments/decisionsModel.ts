import type { Comment, CommentThread } from "@oa/shared";
import { needsMe } from "./askState";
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

export type Decision =
  | (Omit<DecisionBase, "ask"> & { kind: "recorded" })
  | (DecisionBase &
      (
        | {
            kind: "decision";
            answer: NonNullable<NonNullable<Comment["ask"]>["answer"]>;
          }
        | { kind: "signoff" }
        | { kind: "waiting" }
      ));

/**
 * Waiting and split rows first, then recorded decisions and settled asks. A decision still on
 * its way (the optimistic pick) is not one yet, and a thread that is resolved
 * keeps its decisions.
 */
export function decisionsOf(threads: readonly CommentThread[]): Decision[] {
  const out: Decision[] = [];
  for (const thread of threads)
    for (const comment of thread.comments) {
      const ask = comment.ask;
      const answer = ask?.answer;
      if (!ask) {
        if (comment.recordedAt)
          out.push({
            kind: "recorded",
            id: comment.id,
            thread,
            comment,
            at: comment.recordedAt,
          });
        continue;
      }
      if (
        thread.status === "open" &&
        !ask.closed &&
        !answer &&
        needsMe(ask) &&
        (!ask.shape || ask.signoffState === "waiting")
      ) {
        out.push({
          kind: "waiting",
          id: comment.id,
          thread,
          comment,
          ask,
          at: ask.handoffs?.at(-1)?.at ?? comment.createdAt,
        });
        continue;
      }
      if (ask.shape === "signoff") {
        if (ask.signoffState === "ready" || ask.signoffState === "split")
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
      if (!answer) continue;
      if ((answer as { sending?: boolean }).sending === true) continue;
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
    (a, b) => Number(open(b)) - Number(open(a)) || b.at.localeCompare(a.at),
  );
}

/** Weigh-ins on a decision: everyone's latest pick but the decider's own, and how many differed. */
export function weighIns(d: Extract<Decision, { kind: "decision" }>): {
  n: number;
  differed: number;
} {
  const views = (d.ask.picks ?? []).filter((p) => p.by.id !== d.answer.by.id);
  const choice = d.answer.startedFromOptionId ?? optionIdOf(d.answer);
  return {
    n: views.length,
    differed: views.filter((p) => optionIdOf(p) !== choice).length,
  };
}
