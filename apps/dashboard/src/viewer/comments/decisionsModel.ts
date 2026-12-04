import type { Comment, CommentThread } from "@oa/shared";
import { optionIdOf } from "./ownWords";

/** #2381 S2: one decided ask on the page, as the Decisions tab lists it. */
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
      ));

/**
 * Every decided ask of the threads, newest decision first. A decision still on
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
  return out.sort((a, b) => b.at.localeCompare(a.at));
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
