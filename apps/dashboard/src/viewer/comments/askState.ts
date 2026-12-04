import type { Comment as CommentT } from "@oa/shared";

/** An answer that is only the pick on its way (the optimistic one), not yet the server's record. */
export const isSendingAnswer = (a: object | undefined) =>
  !!a && (a as { sending?: boolean }).sending === true;

type AskT = NonNullable<CommentT["ask"]>;

/** #2381: the viewer's own current pick on an ask, if they have weighed in. */
export const myPickOf = (ask: AskT) => ask.picks?.find((p) => p.by.me);

/** An ask that still waits for the viewer: their decision, or (weighing in) their view. */
export const needsMe = (ask: AskT): boolean => {
  // A withdrawn or replaced card waits for no one (#2511).
  if (ask.withdrawn || ask.replacedBy) return false;
  if (ask.shape) return !!ask.canSignOff && !myPickOf(ask);
  if (ask.role === "decide") return !ask.answer || isSendingAnswer(ask.answer);
  if (ask.role === "weigh") return !myPickOf(ask) && !ask.answer;
  return (
    (!ask.answer || isSendingAnswer(ask.answer)) && ask.to.some((a) => a.me)
  );
};
