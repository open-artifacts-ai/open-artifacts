import type { Comment as CommentT } from "@oa/shared";

/** An answer or pick that is only on its way (optimistic), not yet the server's record. */
export const isSendingAnswer = (a: object | undefined) =>
  !!a && (a as { sending?: boolean }).sending === true;

type AskT = NonNullable<CommentT["ask"]>;

/** #2381: the viewer's own current pick on an ask, if they have weighed in. */
export const myPickOf = (ask: AskT) => ask.picks?.find((p) => p.by.me);

/** True while the viewer's optimistic answer or pick on this ask is still in flight. */
export const isSendingAsk = (ask: AskT | undefined): boolean =>
  !!ask && (isSendingAnswer(ask.answer) || isSendingAnswer(myPickOf(ask)));

/** An ask that still waits for the viewer: their decision, or (weighing in) their view. */
export const needsMe = (ask: AskT): boolean => {
  // A withdrawn or replaced card waits for no one (#2511).
  if (ask.withdrawn || ask.replacedBy) return false;
  // #4510: a retired sign-off waits for no one.
  if (ask.shape) return false;
  if (ask.role === "decide") return !ask.answer;
  if (ask.role === "weigh") return !myPickOf(ask) && !ask.answer;
  return !ask.answer && ask.to.some((a) => a.me);
};
