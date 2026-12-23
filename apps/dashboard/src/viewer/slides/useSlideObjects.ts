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

type Step = Snapshot & { index: number; elId: string | null };

export interface SlideObjectsEditor {
  deck: SlidesManifest | null;
  deckHtml: string | null;
  /** The deck as it is now, before React has rendered it. */
  latest: () => { deck: SlidesManifest | null; html: string | null };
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
  const history = useRef<Step[]>([]);
  /** Steps undone since the last new change, for when that undo is discarded. */
  const undone = useRef<Step[]>([]);
  const [steps, setSteps] = useState(0);
  /** Changes on the slide whose text could not be saved yet: written right after it. */
  const held = useRef<(() => boolean)[]>([]);
  /** Goes up when the slide the waiting changes were made on is gone. */
  const era = useRef(0);
  /** #5685: changes shown on the slide that the deck does not hold yet. */
  const saving = useRef(0);
  const [unsaved, setUnsaved] = useState(false);
  const syncUnsaved = useCallback(() => {
    setUnsaved(
      saving.current > 0 || held.current.length > 0 || nudge.current !== null,
    );
  }, []);
  const dropHeld = useCallback(() => {
    era.current += 1;
    held.current = [];
    syncUnsaved();
  }, [syncUnsaved]);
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
        dropHeld();
        take(null);
        setEpoch((e) => e + 1);
        return;
      }
      if (m.type === "slideEdit.thumb") return;
      // A frame about to be replaced has nothing more to say about the slide.
      if (m.type === "slideEdit.state" && opts.current.synced) take(m);
      if (!m.requestId) return;
      const w = waiting.current.get(m.requestId);
      if (!w) return;
      waiting.current.delete(m.requestId);
      clearTimeout(w.timer);
      w.done(m);
    },
    [dropWaiting, dropHeld, take],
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
      undone.current = [];
      setSteps(history.current.length);
    },
    [],
  );
  /** Text saved since typing began becomes one step to undo. */
  const closeTyping = useCallback(
    (html = opts.current.editor.latest().html) => {
      const snap = beforeTyping.current;
      if (!snap || html === null || snap.html === html) return;
      beforeTyping.current = null;
      remember(snap, opts.current.slideIndex, null);
    },
    [remember],
  );

  /** Write what is waiting, in order, once the slide's text is saved. */
  const drain = useCallback(async (): Promise<boolean> => {
    const ready = () =>
      opts.current.enabled && opts.current.synced && !opts.current.locked;
    if (!ready() || !(await opts.current.flushText()) || !ready()) return false;
    // One that cannot be placed reloads the slide: the rest went with it.
    const done = held.current.splice(0).every((write) => write());
    syncUnsaved();
    return done;
  }, [syncUnsaved]);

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
      const made = era.current;
      saving.current += 1;
      syncUnsaved();
      const run = queue.current.then(async () => {
        const a = await answer;
        if (era.current !== made) return false;
        if (a?.type !== "slideEdit.change" || !a.target) return false;
        const index = a.slideIndex;
        const change = changeOf(a.target, a.decls);
        const write = () => {
          let before: Snapshot | null = null;
          const done = opts.current.editor.mutateCanvas((deck, html, notes) => {
            closeTyping(html);
            before = { deck, html };
            return applySlideObjectChange(deck, html, notes, index, change);
          }, true);
          if (!done) {
            setNotice("unmapped");
            take(null);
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
        };
        // The words on the slide are not in the deck yet. Writing now would
        // drop them, and forgetting this would leave the slide showing a
        // change that is not saved.
        held.current.push(write);
        return drain();
      });
      queue.current = run
        .catch(() => {})
        .then(() => {
          saving.current -= 1;
          syncUnsaved();
        });
      return run;
    },
    [closeTyping, remember, drain, take, syncUnsaved],
  );
  // The text, or a failed save, went through after all: what waited can follow.
  const { deckHtml } = o.editor;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the deck changes when its text is saved, and unlocks when a retry works
  useEffect(() => {
    if (held.current.length === 0) return;
    queue.current = queue.current.then(drain).catch(() => {});
  }, [deckHtml, locked]);

  /** Put the slide back as it was before an unfinished change. */
  const cancel = useCallback(() => {
    clearTimeout(nudge.current?.timer);
    nudge.current = null;
    syncUnsaved();
    opts.current.send({ type: "slideEdit.cancel" });
  }, [syncUnsaved]);
  const commit = useCallback((): Promise<boolean> => {
    if (!canEditRef.current) {
      cancel();
      return Promise.resolve(false);
    }
    clearTimeout(nudge.current?.timer);
    nudge.current = null;
    const elId = newSlideObjectId("object", opts.current.editor.usedElementIds);
    return save(ask({ type: "slideEdit.commit", elId }), (target, decls) => ({
      op: "style",
      target,
      decls,
      elId,
    }));
  }, [ask, save, cancel]);

  /** Finish what is under way: a run of arrow keys, then every queued save. */
  const settle = useCallback(async (): Promise<void> => {
    if (nudge.current) await commit();
    await queue.current;
    if (held.current.length > 0) await drain();
  }, [commit, drain]);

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
  /** One finished change, from a menu. */
  const apply = useCallback(
    async (change: Parameters<typeof preview>[0]) => {
      if (!canEditRef.current) return;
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
      syncUnsaved();
    },
    [preview, commit, syncUnsaved],
  );
  const insert = useCallback(
    async (kind: SlideInsertKind) => {
      if (!canEditRef.current) return;
      setBusy(true);
      setNotice(null);
      try {
        await settle();
        if (!canEditRef.current) return;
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
      if (!canEditRef.current) return;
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
      if (!(await opts.current.flushText()) || !canEditRef.current) return;
      closeTyping();
      const step = history.current.pop();
      if (!step) return;
      undone.current.push(step);
      setSteps(history.current.length);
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
        const { deck, html } = opts.current.editor.latest();
        closeTyping(html);
        if (deck && html !== null) beforeTyping.current = { deck, html };
      }
      opts.current.send({
        type: "slideEdit.text",
        active,
        ...(at ? { at } : {}),
      });
    },
    [settle, closeTyping],
  );

  /**
   * Unsaved changes were dropped and the deck went from `was` back to `html`:
   * their steps go too. With no `html` it is someone else's newer deck, which
   * an earlier step must never overwrite.
   */
  const discarded = useCallback(
    (was: string | null, html: string | null) => {
      cancel();
      dropHeld();
      beforeTyping.current = null;
      reselect.current = null;
      setNotice(null);
      if (html === null) {
        history.current = [];
        undone.current = [];
      } else if (was !== html) {
        const last = (steps: Step[]) =>
          steps.map((s) => s.html).lastIndexOf(html);
        // When an undo was dropped, its steps can be undone again.
        if (undone.current.length > 0)
          history.current.push(
            ...undone.current.splice(last(undone.current) + 1).reverse(),
          );
        else if (last(history.current) >= 0)
          history.current.length = last(history.current);
      }
      setSteps(history.current.length);
    },
    [cancel, dropHeld],
  );
  const canUndo =
    steps > 0 ||
    (beforeTyping.current !== null &&
      deckHtml !== null &&
      beforeTyping.current.html !== deckHtml);

  // ---------------------------------------------------------------- effects

  // The next frame starts afresh: until it answers there is nothing to edit.
  useEffect(() => {
    if (synced) return;
    take(null);
    dropHeld();
  }, [synced, take, dropHeld]);

  // A run of arrow keys cannot be saved over an unsettled save.
  useEffect(() => {
    if (!canEdit && nudge.current) cancel();
  }, [canEdit, cancel]);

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
    dropHeld();
    history.current = [];
    undone.current = [];
    setSteps(0);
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
      unsaved,
      canEdit,
      busy,
      notice,
      canUndo,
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
      discarded,
    }),
    [
      onMessage,
      epoch,
      live,
      state,
      selected,
      typing,
      unsaved,
      canEdit,
      busy,
      notice,
      canUndo,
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
      discarded,
    ],
  );
}
