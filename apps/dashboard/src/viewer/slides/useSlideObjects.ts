import type {
  PresenterNotes,
  SlideEditDecl,
  SlideEditObject,
  SlideEditTarget,
  SlideInsertKind,
  SlidesManifest,
} from "@oa/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SlideEditCommand, SlideEditFrameMessage } from "../bridge";
import type { SlideCanvasMutationResult } from "./slideCanvasHtml";
import {
  applySlideObjectChange,
  newSlideObjectId,
  type SlideObjectChange,
} from "./slideObjects";

type FrameState = Extract<SlideEditFrameMessage, { type: "slideEdit.state" }>;
type FrameChange = Extract<SlideEditFrameMessage, { type: "slideEdit.change" }>;
type Answer = FrameState | FrameChange;
type Point = { x: number; y: number };
export type SlideCorner = "nw" | "ne" | "sw" | "se";

/** A frame that has not answered by now was replaced or has stopped. */
const ANSWER_MS = 5_000;
/** A run of arrow keys is one change: it saves once the keys rest. */
const NUDGE_REST_MS = 450;
const UNDO_MAX = 50;

interface Snapshot {
  deck: SlidesManifest;
  html: string;
}

export interface SlideObjectsEditor {
  deck: SlidesManifest | null;
  deckHtml: string | null;
  usedElementIds: ReadonlySet<string>;
  mutateCanvas: (
    mutate: (
      deck: SlidesManifest,
      html: string,
      notes: PresenterNotes,
    ) => SlideCanvasMutationResult | null,
    inFrame?: boolean,
  ) => SlideCanvasMutationResult | null;
  /** Send every waiting change; false when one could not be saved. */
  flush: () => Promise<boolean>;
  restoreDeck: (deck: SlidesManifest, html: string, index: number) => boolean;
}

export interface UseSlideObjectsOptions {
  /** A styled deck, in Editing, on its real frame. */
  enabled: boolean;
  /** The frame shows exactly the deck the editor holds. */
  synced: boolean;
  /** A save failed or met a newer version: nothing changes until that is settled. */
  locked: boolean;
  slideIndex: number;
  editor: SlideObjectsEditor;
  send: (command: SlideEditCommand) => boolean;
  /** Save text typed in the frame, so changes land in the order they were made. */
  flushText: () => Promise<boolean>;
  /** Load the saved slide again after a change that could not be kept. */
  reloadFrame: () => void;
}

export type SlideObjects = ReturnType<typeof useSlideObjects>;

/**
 * #5257: select, move, size, color, insert and delete objects on the live
 * slide. The frame measures and previews; each finished change is written once
 * into the deck's HTML through the editor's normal versioned save.
 */
export function useSlideObjects(o: UseSlideObjectsOptions) {
  const opts = useRef(o);
  opts.current = o;
  const { enabled, synced, locked, slideIndex } = o;

  const [state, setState] = useState<FrameState | null>(null);
  const stateRef = useRef<FrameState | null>(null);
  /** Goes up with every frame that can edit objects; 0 before the first. */
  const [epoch, setEpoch] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<"deleted" | "unmapped" | null>(null);

  const waiting = useRef(
    new Map<
      string,
      { done: (a: Answer | null) => void; timer: ReturnType<typeof setTimeout> }
    >(),
  );
  const seq = useRef(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const history = useRef<(Snapshot & { index: number; elId: string | null })[]>(
    [],
  );
  const beforeTyping = useRef<Snapshot | null>(null);
  const reselect = useRef<{ index: number; elId: string } | null>(null);
  const nudge = useRef<{
    x: number;
    y: number;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);

  const take = useCallback((next: FrameState | null) => {
    stateRef.current = next;
    setState(next);
  }, []);
  const dropWaiting = useCallback(() => {
    for (const w of waiting.current.values()) {
      clearTimeout(w.timer);
      w.done(null);
    }
    waiting.current.clear();
  }, []);

  const ask = useCallback(
    (
      command:
        | Omit<
            Extract<SlideEditCommand, { type: "slideEdit.select" }>,
            "requestId"
          >
        | Omit<
            Extract<SlideEditCommand, { type: "slideEdit.commit" }>,
            "requestId"
          >
        | Omit<
            Extract<SlideEditCommand, { type: "slideEdit.insert" }>,
            "requestId"
          >
        | Omit<
            Extract<SlideEditCommand, { type: "slideEdit.remove" }>,
            "requestId"
          >,
    ): Promise<Answer | null> =>
      new Promise((resolve) => {
        const requestId = `so-${++seq.current}`;
        const timer = setTimeout(() => {
          waiting.current.delete(requestId);
          resolve(null);
        }, ANSWER_MS);
        waiting.current.set(requestId, { done: resolve, timer });
        if (!opts.current.send({ ...command, requestId } as SlideEditCommand)) {
          waiting.current.delete(requestId);
          clearTimeout(timer);
          resolve(null);
        }
      }),
    [],
  );

  const onMessage = useCallback(
    (m: SlideEditFrameMessage) => {
      if (m.type === "slideEdit.ready") {
        dropWaiting();
        take(null);
        setEpoch((e) => e + 1);
        return;
      }
      if (m.type === "slideEdit.thumb") return;
      if (m.type === "slideEdit.state") take(m);
      if (!m.requestId) return;
      const w = waiting.current.get(m.requestId);
      if (!w) return;
      waiting.current.delete(m.requestId);
      clearTimeout(w.timer);
      w.done(m);
    },
    [dropWaiting, take],
  );

  const live =
    enabled && synced && state !== null && state.slideIndex === slideIndex;
  const selected: SlideEditObject | null = live ? state.selected : null;
  const typing = live && state.typing;
  const canEdit = live && !locked;
  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;

  // ---------------------------------------------------------------- saving

  const remember = useCallback(
    (snap: Snapshot, index: number, elId: string | null) => {
      history.current.push({ ...snap, index, elId });
      if (history.current.length > UNDO_MAX) history.current.shift();
    },
    [],
  );
  /** Text saved since typing began becomes one step to undo. */
  const closeTyping = useCallback(
    (html: string | null) => {
      const snap = beforeTyping.current;
      if (!snap || html === null || snap.html === html) return;
      beforeTyping.current = null;
      remember(snap, opts.current.slideIndex, null);
    },
    [remember],
  );

  /**
   * Save what the frame answers. It joins the queue before the answer is in, so
   * whatever comes next (typing, another slide) waits for it.
   */
  const save = useCallback(
    (
      answer: Promise<Answer | null>,
      changeOf: (
        target: SlideEditTarget,
        decls: readonly SlideEditDecl[],
      ) => SlideObjectChange,
    ): Promise<boolean> => {
      const run = queue.current.then(async () => {
        const a = await answer;
        if (a?.type !== "slideEdit.change" || !a.target) return false;
        const index = a.slideIndex;
        const change = changeOf(a.target, a.decls);
        await opts.current.flushText();
        let before: Snapshot | null = null;
        const done = opts.current.editor.mutateCanvas((deck, html, notes) => {
          closeTyping(html);
          before = { deck, html };
          return applySlideObjectChange(deck, html, notes, index, change);
        }, true);
        if (!done) {
          setNotice("unmapped");
          opts.current.reloadFrame();
          return false;
        }
        if (before)
          remember(
            before,
            index,
            change.op === "delete"
              ? change.target.elId
              : done.selectedElementId,
          );
        return true;
      });
      queue.current = run.catch(() => {});
      return run;
    },
    [closeTyping, remember],
  );

  const commit = useCallback((): Promise<boolean> => {
    clearTimeout(nudge.current?.timer);
    nudge.current = null;
    const elId = newSlideObjectId("object", opts.current.editor.usedElementIds);
    return save(ask({ type: "slideEdit.commit", elId }), (target, decls) => ({
      op: "style",
      target,
      decls,
      elId,
    }));
  }, [ask, save]);

  /** Finish what is under way: a run of arrow keys, then every queued save. */
  const settle = useCallback(async (): Promise<void> => {
    if (nudge.current) await commit();
    await queue.current;
  }, [commit]);

  // --------------------------------------------------------------- actions

  const select = useCallback(
    async (at: Point | null): Promise<SlideEditObject | null> => {
      if (!canEditRef.current) return null;
      if (nudge.current) await commit();
      setNotice(null);
      const a = await ask({
        type: "slideEdit.select",
        ...(at ? { at } : {}),
      });
      return a?.type === "slideEdit.state" ? a.selected : null;
    },
    [ask, commit],
  );
  const preview = useCallback(
    (
      change: Extract<
        SlideEditCommand,
        { type: "slideEdit.preview" }
      >["change"],
    ) => {
      if (canEditRef.current)
        opts.current.send({ type: "slideEdit.preview", change });
    },
    [],
  );
  const cancel = useCallback(() => {
    clearTimeout(nudge.current?.timer);
    nudge.current = null;
    opts.current.send({ type: "slideEdit.cancel" });
  }, []);
  /** One finished change, from a menu. */
  const apply = useCallback(
    async (change: Parameters<typeof preview>[0]) => {
      if (nudge.current) await commit();
      setNotice(null);
      preview(change);
      await commit();
    },
    [preview, commit],
  );
  const moveBy = useCallback(
    (dx: number, dy: number) => {
      const cur = stateRef.current?.selected;
      if (!cur || !canEditRef.current) return;
      setNotice(null);
      clearTimeout(nudge.current?.timer);
      const from = nudge.current ?? {
        x: Math.round(cur.deck.x),
        y: Math.round(cur.deck.y),
      };
      const next = { x: from.x + dx, y: from.y + dy };
      preview({ op: "move", ...next });
      nudge.current = {
        ...next,
        timer: setTimeout(() => void commit(), NUDGE_REST_MS),
      };
    },
    [preview, commit],
  );
  const insert = useCallback(
    async (kind: SlideInsertKind) => {
      if (!canEditRef.current) return;
      setBusy(true);
      setNotice(null);
      try {
        await settle();
        const deckSize = stateRef.current?.deck;
        const elId = newSlideObjectId(kind, opts.current.editor.usedElementIds);
        if (deckSize)
          await save(
            ask({ type: "slideEdit.insert", object: { elId, kind } }),
            (_target, decls) => ({ op: "insert", kind, elId, deckSize, decls }),
          );
      } finally {
        setBusy(false);
      }
    },
    [ask, save, settle],
  );
  const remove = useCallback(async () => {
    if (!canEditRef.current || !stateRef.current?.selected) return;
    setBusy(true);
    try {
      await settle();
      const removed = await save(
        ask({ type: "slideEdit.remove" }),
        (target) => ({ op: "delete", target }),
      );
      if (removed) setNotice("deleted");
    } finally {
      setBusy(false);
    }
  }, [ask, save, settle]);
  const undo = useCallback(async () => {
    if (!canEditRef.current) return;
    setBusy(true);
    try {
      await settle();
      await opts.current.flushText();
      closeTyping(opts.current.editor.deckHtml);
      const step = history.current.pop();
      if (!step) return;
      setNotice(null);
      if (step.elId) reselect.current = { index: step.index, elId: step.elId };
      opts.current.editor.restoreDeck(step.deck, step.html, step.index);
    } finally {
      setBusy(false);
    }
  }, [settle, closeTyping]);
  const type = useCallback(
    async (active: boolean, at?: Point) => {
      if (active) {
        if (!canEditRef.current) return;
        await settle();
        // Typed text and object changes are saved separately. One still on its
        // way would land on top of the new words and drop them.
        if (!(await opts.current.editor.flush())) return;
        const { deck, deckHtml } = opts.current.editor;
        closeTyping(deckHtml);
        if (deck && deckHtml !== null)
          beforeTyping.current = { deck, html: deckHtml };
      }
      opts.current.send({
        type: "slideEdit.text",
        active,
        ...(at ? { at } : {}),
      });
    },
    [settle, closeTyping],
  );

  // ---------------------------------------------------------------- effects

  useEffect(() => {
    if (!epoch) return;
    opts.current.send({ type: "slideEdit.mode", active: enabled });
    if (!enabled) take(null);
  }, [epoch, enabled, take]);

  // After a reload the object just put back is selected again.
  useEffect(() => {
    const want = reselect.current;
    if (!canEdit || !want || want.index !== slideIndex) return;
    reselect.current = null;
    void ask({ type: "slideEdit.select", elId: want.elId });
  }, [canEdit, slideIndex, ask]);

  // Earlier steps hold the whole deck: they end with the slides they belong to.
  const slideIds = o.editor.deck?.slides.map((s) => s.id).join("\n") ?? "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: a different set of slides, or leaving Editing, ends the undo history
  useEffect(() => {
    history.current = [];
    beforeTyping.current = null;
    reselect.current = null;
    setNotice(null);
  }, [slideIds, enabled]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a notice belongs to the slide it appeared on
  useEffect(() => setNotice(null), [slideIndex]);

  useEffect(
    () => () => {
      clearTimeout(nudge.current?.timer);
      dropWaiting();
    },
    [dropWaiting],
  );

  return useMemo(
    () => ({
      onMessage,
      epoch,
      state: live ? state : null,
      selected,
      typing,
      canEdit,
      busy,
      notice,
      select,
      preview,
      commit,
      cancel,
      apply,
      moveBy,
      insert,
      remove,
      undo,
      type,
      settle,
    }),
    [
      onMessage,
      epoch,
      live,
      state,
      selected,
      typing,
      canEdit,
      busy,
      notice,
      select,
      preview,
      commit,
      cancel,
      apply,
      moveBy,
      insert,
      remove,
      undo,
      type,
      settle,
    ],
  );
}
