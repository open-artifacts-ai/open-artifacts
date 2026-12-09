import type {
  AskPick,
  AskSlot,
  Comment,
  CommentAsk,
  CommentList,
  DecisionEntry,
  DecisionsList,
} from "@oa/shared";
import type { QueryClient } from "@tanstack/react-query";
import { isSendingAnswer, myPickOf } from "../viewer/comments/askState";

export type AnswerAskVars = {
  thread: string;
  comment: string;
  optionId?: string;
  ownWords?: { text: string };
  addToAnswer?: string;
  reason?: string;
};

/** Only the fields an ask-answer mutation changes on a `CommentAsk`. */
export type AskAnswerPatch = Pick<
  CommentAsk,
  "answer" | "picks" | "signoffState" | "answerDelivery"
>;

export function captureAskPatch(ask: CommentAsk): AskAnswerPatch {
  return {
    answer: ask.answer,
    picks: ask.picks,
    signoffState: ask.signoffState,
    answerDelivery: ask.answerDelivery,
  };
}

export function applyAskPatch(
  ask: CommentAsk,
  patch: AskAnswerPatch,
): CommentAsk {
  return {
    ...ask,
    answer: patch.answer,
    picks: patch.picks,
    signoffState: patch.signoffState,
    answerDelivery: patch.answerDelivery,
  };
}

export const samePerson = (
  a: Comment["author"],
  b: Comment["author"],
): boolean =>
  (a.kind === "user" && b.kind === "user" && a.me && b.me) ||
  (a.kind === b.kind &&
    (a.id !== undefined && b.id !== undefined
      ? a.id === b.id
      : a.name === b.name));

function upsertPick(
  picks: readonly AskPick[] | undefined,
  nextPick: AskPick,
): AskPick[] {
  const list = picks ?? [];
  const idx = list.findIndex((p) => samePerson(p.by, nextPick.by));
  if (idx < 0) return [...list, nextPick];
  return list.map((p, i) => (i === idx ? nextPick : p));
}

export function applyAskAnswer(
  ask: CommentAsk,
  v: AnswerAskVars,
  actor: Comment["author"],
  now: string,
): CommentAsk {
  if (ask.closed || ask.withdrawn || ask.replacedBy) return ask;
  const trimmedWords = v.ownWords ? v.ownWords.text.trim() : undefined;

  if (ask.shape === "signoff") {
    if (!v.optionId) return ask;
    const nextPick = {
      by: actor,
      optionId: v.optionId,
      ...(v.reason ? { reason: v.reason } : {}),
      at: now,
      typed: true,
      sending: true,
    } as AskPick;
    const nextPicks = upsertPick(ask.picks, nextPick);
    const allReady =
      ask.to.length > 0 &&
      ask.to.every(
        (person) =>
          nextPicks.find((p) => samePerson(p.by, person))?.optionId === "ready",
      );
    const signoffState: "waiting" | "ready" | "split" = allReady
      ? "ready"
      : nextPicks.some((p) => p.optionId === "ready") &&
          nextPicks.some((p) => p.optionId === "not_yet")
        ? "split"
        : "waiting";
    return {
      ...ask,
      picks: nextPicks,
      signoffState,
      ...(allReady
        ? {
            answer: {
              optionId: "ready",
              by: actor,
              at: now,
              typed: true,
              yes: false,
              sending: true,
            } as NonNullable<CommentAsk["answer"]>,
          }
        : { answer: undefined }),
    };
  }

  if (ask.role === "weigh") {
    const nextPick = {
      by: actor,
      ...(v.optionId ? { optionId: v.optionId } : {}),
      ...(trimmedWords !== undefined
        ? { ownWords: { text: trimmedWords } }
        : {}),
      ...(v.reason ? { reason: v.reason } : {}),
      at: now,
      typed: true,
      sending: true,
    } as AskPick;
    return {
      ...ask,
      picks: upsertPick(ask.picks, nextPick),
    };
  }

  if (v.addToAnswer) {
    const prior = ask.answer;
    if (!prior || trimmedWords === undefined) return ask;
    const startedFromOptionId =
      prior.startedFromOptionId ?? (prior.optionId || undefined);
    const combined = prior.ownWords?.text
      ? `${prior.ownWords.text}\n${trimmedWords}`
      : trimmedWords;
    const { optionId: _dropOpt, verified: _dropVerified, ...restPrior } = prior;
    return {
      ...ask,
      answerDelivery: undefined,
      answer: {
        ...restPrior,
        ...(startedFromOptionId ? { startedFromOptionId } : {}),
        ownWords: { text: combined },
        by: actor,
        at: now,
        typed: true,
        yes: false,
        sending: true,
      } as NonNullable<CommentAsk["answer"]>,
    };
  }

  const prevAnswer = ask.answer;
  const prevConfirmedOptionId =
    prevAnswer && !isSendingAnswer(prevAnswer)
      ? prevAnswer.optionId
      : undefined;
  const rawWas =
    prevAnswer && prevConfirmedOptionId && prevConfirmedOptionId !== v.optionId
      ? { optionId: prevConfirmedOptionId, at: prevAnswer.at }
      : prevAnswer?.was;
  const was = rawWas && rawWas.optionId !== v.optionId ? rawWas : undefined;

  return {
    ...ask,
    answerDelivery: undefined,
    answer: {
      ...(v.optionId ? { optionId: v.optionId } : {}),
      ...(trimmedWords !== undefined
        ? { ownWords: { text: trimmedWords } }
        : {}),
      by: actor,
      at: now,
      typed: true,
      ...(was ? { was } : {}),
      // Never spoof server-verified yes on an optimistic answer.
      yes: false,
      sending: true,
    } as NonNullable<CommentAsk["answer"]>,
  };
}

/**
 * Project a `CommentAsk` onto a cached `DecisionEntry`, matching the server
 * `GET /api/v1/me/decisions` rules (`apps/server/src/services/decisions.ts` &
 * `user-word-projection.ts` & `asks.ts`):
 * - Sign-offs: any viewer vote (`Ready` or `Not yet` + optional reason) records
 *   a `decided` entry (`"Ready"` or `"Not yet — <reason>"` / `"Not yet"`).
 * - Weigh-ins (without a decision yet): `indexWeighed` closes the viewer's open
 *   inbox row without writing a `user_words` decision, so an `"open"` entry is
 *   removed (`null`).
 * - Decisions (option or own-words): records the `decided` entry with `was`.
 */
export function patchDecisionFromAsk(
  entry: DecisionEntry,
  ask: CommentAsk,
): DecisionEntry | null {
  if (ask.shape === "signoff") {
    const myPick = myPickOf(ask);
    if (!myPick && !ask.answer) return entry;
    const ans = ask.answer;
    const optLabel = ans?.optionId
      ? ask.options.find((o) => o.id === ans.optionId)?.label
      : undefined;
    const answerText =
      ans && optLabel
        ? optLabel
        : myPick
          ? myPick.optionId === "ready"
            ? "Ready"
            : myPick.reason
              ? `Not yet — ${myPick.reason}`
              : "Not yet"
          : "Ready";
    const by =
      ans?.by && !ans.by.me ? ans.by : (myPick?.by ?? ans?.by ?? entry.actor);
    const decidedByMe = ans?.by ? !!ans.by.me : !!myPick?.by.me;
    const { was: _dropWas, ...rest } = entry;
    return {
      ...rest,
      status: "decided",
      answer: answerText,
      ownWords: undefined,
      actor: by,
      decidedByMe,
      at: myPick?.at ?? ans?.at ?? entry.at,
    };
  }

  if (ask.role === "weigh" && !ask.answer) {
    if (myPickOf(ask) && entry.status === "open") return null;
    return entry;
  }

  const ans = ask.answer;
  if (!ans) return entry;
  const answerText =
    ans.ownWords?.text ??
    (ans.optionId
      ? (ask.options.find((o) => o.id === ans.optionId)?.label ?? ans.optionId)
      : null);
  if (answerText === null) return entry;
  const was = ans.was
    ? {
        optionId: ans.was.optionId,
        label:
          ask.options.find((o) => o.id === ans.was?.optionId)?.label ??
          ans.was.optionId,
        at: ans.was.at,
      }
    : undefined;
  const { was: _prevWas, ...rest } = entry;
  return {
    ...rest,
    status: "decided",
    answer: answerText,
    ...(ans.ownWords ? { ownWords: true } : { ownWords: undefined }),
    actor: ans.by,
    decidedByMe: ans.by.me,
    ...(was ? { was } : {}),
    at: ans.at,
  };
}

export type PendingAskOverlay = {
  artifactId: string;
  threadId: string;
  commentId: string;
  vars: AnswerAskVars;
  actor: Comment["author"];
  now: string;
  confirmedAsk?: CommentAsk;
  optimisticAsk?: CommentAsk;
};

const pendingOverlaysByClient = new WeakMap<
  QueryClient,
  Map<string, PendingAskOverlay>
>();

export const makeAskKey = (
  artifactId: string,
  threadId: string,
  commentId: string,
) => `${artifactId}/${threadId}/${commentId}`;

export function setPendingAskOverlay(
  qc: QueryClient,
  askKey: string,
  overlay: PendingAskOverlay,
): void {
  let map = pendingOverlaysByClient.get(qc);
  if (!map) {
    map = new Map();
    pendingOverlaysByClient.set(qc, map);
  }
  map.set(askKey, overlay);
}

export function deletePendingAskOverlay(qc: QueryClient, askKey: string): void {
  const map = pendingOverlaysByClient.get(qc);
  if (!map) return;
  map.delete(askKey);
  if (map.size === 0) pendingOverlaysByClient.delete(qc);
}

function overlayAsk(
  fetchedAsk: CommentAsk,
  overlay: PendingAskOverlay,
): CommentAsk {
  if (fetchedAsk.closed || fetchedAsk.withdrawn || fetchedAsk.replacedBy)
    return fetchedAsk;
  const base =
    overlay.confirmedAsk && !fetchedAsk.answer
      ? applyAskPatch(fetchedAsk, captureAskPatch(overlay.confirmedAsk))
      : fetchedAsk;
  return applyAskAnswer(base, overlay.vars, overlay.actor, overlay.now);
}

/** Reapply any still-pending ask overlays onto a fetched `CommentList`. */
export function overlayPendingAsksOnComments(
  qc: QueryClient,
  artifactId: string,
  data: CommentList,
): CommentList {
  const overlays = pendingOverlaysByClient.get(qc);
  if (!overlays || overlays.size === 0) return data;
  let changed = false;
  const threads = data.threads.map((thread) => {
    let threadChanged = false;
    const comments = thread.comments.map((comment) => {
      if (!comment.ask) return comment;
      const overlay = overlays.get(
        makeAskKey(artifactId, thread.id, comment.id),
      );
      if (!overlay) return comment;
      const nextAsk = overlayAsk(comment.ask, overlay);
      if (nextAsk === comment.ask) return comment;
      threadChanged = true;
      return { ...comment, ask: nextAsk };
    });
    if (!threadChanged) return thread;
    changed = true;
    return { ...thread, comments };
  });
  return changed ? { ...data, threads } : data;
}

/** Reapply any still-pending ask overlays onto a fetched `AskSlot[]` (standard or live page). */
export function overlayPendingAsksOnSlotList(
  qc: QueryClient,
  slots: AskSlot[],
): AskSlot[] {
  const overlays = pendingOverlaysByClient.get(qc);
  if (!overlays || overlays.size === 0) return slots;
  let changed = false;
  const next = slots.map((slot) => {
    const overlay = overlays.get(
      makeAskKey(slot.home.artifactId, slot.threadId, slot.commentId),
    );
    if (!overlay) return slot;
    const nextAsk = overlayAsk(slot.ask, overlay);
    if (nextAsk === slot.ask) return slot;
    changed = true;
    return { ...slot, ask: nextAsk };
  });
  return changed ? next : slots;
}

/** Reapply any still-pending ask overlays onto a fetched `DecisionsList`. */
export function overlayPendingAsksOnDecisions(
  qc: QueryClient,
  data: DecisionsList,
): DecisionsList {
  const overlays = pendingOverlaysByClient.get(qc);
  if (!overlays || overlays.size === 0) return data;
  let changed = false;
  const items: DecisionEntry[] = [];
  for (const item of data.items) {
    const overlay = overlays.get(
      makeAskKey(item.artifact.id, item.threadId, item.commentId),
    );
    if (!overlay?.optimisticAsk) {
      items.push(item);
      continue;
    }
    const patched = patchDecisionFromAsk(item, overlay.optimisticAsk);
    if (patched === null) {
      changed = true;
      continue;
    }
    if (patched !== item) changed = true;
    items.push(patched);
  }
  return changed ? { ...data, items } : data;
}
