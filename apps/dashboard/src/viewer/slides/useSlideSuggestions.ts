import { suggestionKey } from "@oa/doc-schema";
import type {
  CommentThread,
  PresenterNotes,
  SlideEdit,
  SlidesManifest,
} from "@oa/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useCreateThread, useSetThreadStatus } from "../../api/comments";
import type {
  DocSuggestionsContextValue,
  ResolvedSuggestionItem,
} from "../doc/DocSuggestionsContext";
import {
  type ParsedSlideCanvas,
  parseSlideCanvas,
  type SlideCanvasMutationResult,
} from "./slideCanvasHtml";
import {
  applySlideEditToDeck,
  newSlideSuggestionId,
  previewDeckWithSuggestions,
  type SlideRailSuggestion,
  type SlideSuggestion,
  slideIndexOf,
  slideSuggestionBody,
  slideSuggestionsFromThreads,
  toSlideRailSuggestion,
} from "./slideSuggestions";

/** The slice of `useSlidesEditor` that suggestions read and write. */
export interface SlideSuggestionsEditor {
  deck: SlidesManifest | null;
  deckHtml: string | null;
  usedElementIds: ReadonlySet<string>;
  mutateCanvas: (
    mutate: (
      deck: SlidesManifest,
      html: string,
      notes: PresenterNotes,
    ) => SlideCanvasMutationResult | null,
  ) => SlideCanvasMutationResult | null;
  restoreDeck: (
    deck: SlidesManifest,
    html: string,
    selectedIndex: number,
  ) => boolean;
}

export interface UseSlideSuggestionsOptions {
  artifactId: string;
  guest: boolean;
  /** `slides.manual_edit` on, a Slides page, and the viewer can read comments. */
  enabled: boolean;
  /** Owner / editor: may Accept and Reject. */
  canEdit: boolean;
  /** May post suggestions (Suggesting mode). */
  canComment: boolean;
  viewerId: string | null;
  threads: readonly CommentThread[];
  editor: SlideSuggestionsEditor;
  /** Show a suggestion: go to its slide and select its element. */
  onFocus: (slideIndex: number, elementId: string) => void;
}

type AcceptSnapshot = {
  deck: SlidesManifest;
  html: string;
  /** The deck html right after Accept: Undo restores only while nothing changed since. */
  afterHtml: string;
  slideIndex: number;
};

/**
 * Tracked Slides suggestions for the shared Comments & Suggestions rail
 * (#4232 Slice 3). Suggestions are open note threads carrying `slideEdit`;
 * this hook exposes them through the same context value Docs uses, so the
 * rail, its tabs and its Accept / Reject / Withdraw / Undo cards are shared.
 */
export function useSlideSuggestions({
  artifactId,
  guest,
  enabled,
  canEdit,
  canComment,
  viewerId,
  threads,
  editor,
  onFocus,
}: UseSlideSuggestionsOptions) {
  const createThread = useCreateThread(artifactId, guest);
  const setStatus = useSetThreadStatus(artifactId, guest);
  const [resolved, setResolved] = useState<ResolvedSuggestionItem[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [postError, setPostError] = useState<string | null>(null);
  const snapshots = useRef(new Map<string, AcceptSnapshot>());

  // Session cards belong to one page and one flag state (Docs #4201).
  const scope = `${artifactId}:${enabled ? "1" : "0"}`;
  const prevScope = useRef(scope);
  useEffect(() => {
    if (prevScope.current === scope) return;
    prevScope.current = scope;
    setResolved([]);
    setActiveKey(null);
    setPostError(null);
    snapshots.current.clear();
  }, [scope]);

  const resolvedKeys = useMemo(
    () =>
      new Set(
        resolved.map((r) =>
          suggestionKey(r.suggestion.suggestionId, r.suggestion.authorId),
        ),
      ),
    [resolved],
  );

  const pending = useMemo(
    () =>
      enabled
        ? slideSuggestionsFromThreads(threads).filter(
            (s) => !resolvedKeys.has(suggestionKey(s.suggestionId, s.authorId)),
          )
        : [],
    [enabled, threads, resolvedKeys],
  );
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const deck = editor.deck;
  const slideNumberOf = useCallback(
    (slideId: string) => {
      if (!deck) return null;
      const i = slideIndexOf(deck, slideId);
      return i < 0 ? null : i + 1;
    },
    [deck],
  );

  const railItems = useMemo<SlideRailSuggestion[]>(
    () =>
      pending.map((s) => toSlideRailSuggestion(s, slideNumberOf(s.slideId))),
    [pending, slideNumberOf],
  );

  const editorRef = useRef(editor);
  editorRef.current = editor;

  const find = (id: string, authorId?: string): SlideSuggestion | undefined =>
    pendingRef.current.find(
      (s) =>
        s.suggestionId === id &&
        (authorId === undefined || s.authorId === authorId),
    );

  const parserFor =
    (d: SlidesManifest, h: string, usedIds: ReadonlySet<string>) =>
    (i: number): ParsedSlideCanvas | null =>
      parseSlideCanvas(d, h, i, { usedIds });

  const addResolved = (
    s: SlideSuggestion,
    outcome: ResolvedSuggestionItem["outcome"],
  ) => {
    const item = toSlideRailSuggestion(s, slideNumberOf(s.slideId));
    const key = suggestionKey(s.suggestionId, s.authorId);
    setResolved((prev) => [
      ...prev.filter(
        (r) =>
          suggestionKey(r.suggestion.suggestionId, r.suggestion.authorId) !==
          key,
      ),
      { suggestion: item, outcome, resolvedThreadIds: [] },
    ]);
  };

  const accept = (id: string, authorId?: string): boolean => {
    const s = find(id, authorId);
    const ed = editorRef.current;
    if (!s || !canEdit || !ed.deck || ed.deckHtml === null) return false;
    const before = { deck: ed.deck, html: ed.deckHtml };
    const res = ed.mutateCanvas((d, h, n) => {
      const applied = applySlideEditToDeck(
        d,
        h,
        n,
        s,
        parserFor(d, h, ed.usedElementIds),
        { usedIds: ed.usedElementIds },
      );
      return applied.ok ? applied.result : null;
    });
    if (!res) return false;
    snapshots.current.set(suggestionKey(s.suggestionId, s.authorId), {
      ...before,
      afterHtml: res.html,
      slideIndex: res.selectedIndex,
    });
    addResolved(s, "accepted");
    return true;
  };

  const reject = (id: string, authorId?: string): boolean => {
    const s = find(id, authorId);
    if (!s) return false;
    const own = viewerId !== null && s.authorId === viewerId;
    if (!canEdit && !(canComment && own)) return false;
    // A commenter's Withdraw leaves no session card (same as Docs).
    if (canEdit) addResolved(s, "rejected");
    return true;
  };

  const undo = (id: string, authorId?: string): boolean => {
    const r = resolved.find(
      (x) =>
        x.suggestion.suggestionId === id &&
        (authorId === undefined || x.suggestion.authorId === authorId),
    );
    if (!r) return false;
    const key = suggestionKey(r.suggestion.suggestionId, r.suggestion.authorId);
    if (r.outcome === "accepted") {
      const snap = snapshots.current.get(key);
      const ed = editorRef.current;
      if (!snap || ed.deckHtml !== snap.afterHtml) return false;
      if (!ed.restoreDeck(snap.deck, snap.html, snap.slideIndex)) return false;
      snapshots.current.delete(key);
    }
    setResolved((prev) =>
      prev.filter(
        (x) =>
          suggestionKey(x.suggestion.suggestionId, x.suggestion.authorId) !==
          key,
      ),
    );
    return true;
  };

  const select = (id: string, authorId?: string) => {
    const s = find(id, authorId);
    if (!s) return;
    setActiveKey(suggestionKey(s.suggestionId, s.authorId));
    const d = editorRef.current.deck;
    const idx = d ? slideIndexOf(d, s.slideId) : -1;
    if (idx >= 0) onFocus(idx, s.elementId);
  };

  const beginResolveThreads = useCallback(
    (id: string, authorId: string, threadIds: readonly string[]) => {
      if (threadIds.length === 0) return;
      const key = suggestionKey(id, authorId);
      setResolved((prev) =>
        prev.map((r) =>
          suggestionKey(r.suggestion.suggestionId, r.suggestion.authorId) !==
          key
            ? r
            : {
                ...r,
                pendingResolveThreadIds: [
                  ...new Set([
                    ...(r.pendingResolveThreadIds ?? []),
                    ...threadIds.filter(
                      (t) => !r.resolvedThreadIds.includes(t),
                    ),
                  ]),
                ],
              },
        ),
      );
    },
    [],
  );
  const recordResolvedThread = useCallback(
    (id: string, authorId: string, threadId: string) => {
      const key = suggestionKey(id, authorId);
      setResolved((prev) =>
        prev.map((r) =>
          suggestionKey(r.suggestion.suggestionId, r.suggestion.authorId) !==
          key
            ? r
            : {
                ...r,
                resolvedThreadIds: r.resolvedThreadIds.includes(threadId)
                  ? r.resolvedThreadIds
                  : [...r.resolvedThreadIds, threadId],
                pendingResolveThreadIds: r.pendingResolveThreadIds?.filter(
                  (t) => t !== threadId,
                ),
              },
        ),
      );
    },
    [],
  );
  const finishResolveThread = useCallback(
    (id: string, authorId: string, threadId: string) => {
      const key = suggestionKey(id, authorId);
      setResolved((prev) =>
        prev.map((r) =>
          suggestionKey(r.suggestion.suggestionId, r.suggestion.authorId) !==
            key || !r.pendingResolveThreadIds?.includes(threadId)
            ? r
            : {
                ...r,
                pendingResolveThreadIds: r.pendingResolveThreadIds.filter(
                  (t) => t !== threadId,
                ),
              },
        ),
      );
    },
    [],
  );

  // Latest closures behind stable identities, so the context only changes with data.
  const actions = useRef({ accept, reject, undo, select });
  actions.current = { accept, reject, undo, select };
  const stableAccept = useCallback(
    (id: string, a?: string) => actions.current.accept(id, a),
    [],
  );
  const stableReject = useCallback(
    (id: string, a?: string) => actions.current.reject(id, a),
    [],
  );
  const stableUndo = useCallback(
    (id: string, a?: string) => actions.current.undo(id, a),
    [],
  );
  const stableSelect = useCallback(
    (id: string, a?: string) => actions.current.select(id, a),
    [],
  );

  const context = useMemo<DocSuggestionsContextValue | null>(
    () =>
      enabled
        ? {
            suggestions: railItems,
            resolvedSuggestions: resolved,
            canEdit,
            canComment,
            viewerId,
            activeSuggestionKey: activeKey,
            selectSuggestion: stableSelect,
            accept: stableAccept,
            reject: stableReject,
            beginResolveThreads,
            recordResolvedThread,
            finishResolveThread,
            undo: stableUndo,
          }
        : null,
    [
      enabled,
      railItems,
      resolved,
      canEdit,
      canComment,
      viewerId,
      activeKey,
      stableSelect,
      stableAccept,
      stableReject,
      beginResolveThreads,
      recordResolvedThread,
      finishResolveThread,
      stableUndo,
    ],
  );

  /**
   * Posts a tracked edit. The viewer's own pending suggestion of the same
   * kind on the same element is withdrawn first, so repeated drags or color
   * cycles leave one card.
   */
  const suggest = useCallback(
    async (
      slideId: string,
      elementId: string,
      op: SlideEdit["op"],
      edit: SlideEdit | null,
    ) => {
      if (!enabled || !canComment) return;
      const d = editorRef.current.deck;
      const idx = d ? slideIndexOf(d, slideId) : -1;
      if (idx < 0) return;
      const superseded = pendingRef.current.filter(
        (s) =>
          s.slideId === slideId &&
          s.elementId === elementId &&
          s.edit.op === op &&
          viewerId !== null &&
          s.authorId === viewerId,
      );
      setPostError(null);
      try {
        for (const s of superseded) {
          await setStatus.mutateAsync({
            thread: s.threadId,
            status: "resolved",
          });
        }
        if (!edit) return;
        const suggestionId = newSlideSuggestionId();
        await createThread.mutateAsync({
          anchor: {
            kind: "note",
            suggestionId,
            slideId,
            elementId,
            slideEdit: edit,
          },
          body: slideSuggestionBody(edit, idx + 1),
          notifyPageAgent: false,
        });
      } catch {
        setPostError("Couldn't save your suggestion. Try again.");
      }
    },
    [enabled, canComment, viewerId, createThread, setStatus],
  );

  /** The deck Suggesting mode draws: pending suggestions applied in order. */
  const preview = useMemo(() => {
    if (!enabled || !editor.deck || editor.deckHtml === null) return null;
    if (pending.length === 0) {
      return { deck: editor.deck, html: editor.deckHtml };
    }
    return previewDeckWithSuggestions(
      editor.deck,
      editor.deckHtml,
      pending,
      (d, h, i) =>
        parseSlideCanvas(d, h, i, { usedIds: editor.usedElementIds }),
      { usedIds: editor.usedElementIds },
    );
  }, [enabled, editor.deck, editor.deckHtml, editor.usedElementIds, pending]);

  return {
    context,
    pending,
    preview,
    suggest,
    postError,
    clearPostError: () => setPostError(null),
  };
}
