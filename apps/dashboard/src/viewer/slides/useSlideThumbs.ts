import type { SlidesManifest } from "@oa/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SlideEditCommand, SlideEditFrameMessage } from "../bridge";
import { resolveSlideDeck } from "./slideDeckHtml";

/** Longer than any capture that will finish; a stuck one must not hold up the rest. */
const THUMB_MS = 20_000;
const CACHE_MAX = 300;

export type SlideThumb =
  | { status: "ready"; src: string }
  | { status: "loading"; src?: string }
  | { status: "failed" }
  /** This deck cannot be drawn (its player is not one the frame knows). */
  | { status: "none" };

function hash(s: string): string {
  let a = 0x811c9dc5;
  let b = 0x1b873593;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
}

/** One key per slide, changing only when that slide, or the styles all slides share, change. */
export function slideThumbKeys(
  deck: SlidesManifest | null,
  html: string | null,
): Map<string, string> {
  const keys = new Map<string, string>();
  const resolved = deck && html !== null ? resolveSlideDeck(deck, html) : null;
  if (!deck || !resolved) return keys;
  const slides = deck.slides.map((s, i) => {
    const node = resolved.nodeForSlide(s.id, i);
    const copy = node?.cloneNode(true) as HTMLElement | undefined;
    // Where a slide stands in the deck does not change how it looks.
    copy?.removeAttribute("hidden");
    copy?.removeAttribute("data-idx");
    return [s.id, copy?.outerHTML ?? ""] as const;
  });
  for (const node of resolved.ctx.nodes) node.remove();
  const shared = hash(resolved.ctx.doc.documentElement.outerHTML);
  for (const [id, own] of slides) keys.set(id, `${shared}.${hash(own)}`);
  return keys;
}

export interface UseSlideThumbsOptions {
  enabled: boolean;
  deck: SlidesManifest | null;
  deckHtml: string | null;
  /** The frame shows exactly the deck the editor holds. */
  synced: boolean;
  /** Goes up with every frame that can draw slides; 0 before the first. */
  epoch: number;
  /** The frame has loaded, so one that never says it can draw slides will not. */
  loaded: boolean;
  currentIndex: number;
  /** Something is being dragged or typed: wait, so the picture is of the finished slide. */
  paused: boolean;
  send: (command: SlideEditCommand) => boolean;
}

/**
 * #5257: small still pictures of the real slides, drawn by the slide frame
 * itself. One at a time, the slides in view first, kept until a slide changes.
 */
export function useSlideThumbs({
  enabled,
  deck,
  deckHtml,
  synced,
  epoch,
  loaded,
  currentIndex,
  paused,
  send,
}: UseSlideThumbsOptions) {
  const keys = useMemo(
    () =>
      enabled ? slideThumbKeys(deck, deckHtml) : new Map<string, string>(),
    [enabled, deck, deckHtml],
  );
  const cache = useRef(new Map<string, string | null>());
  /** The last picture of each slide, shown while a new one is drawn. */
  const latest = useRef(new Map<string, string>());
  const inView = useRef(new Set<string>());
  const job = useRef<{
    requestId: string;
    key: string;
    slideId: string;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const seq = useRef(0);
  const [, redraw] = useState(0);
  const bump = useCallback(() => redraw((n) => n + 1), []);

  const next = useRef<() => void>(() => {});
  next.current = () => {
    if (!enabled || !synced || !epoch || paused || job.current || !deck) return;
    const wanted = deck.slides
      .map((s, index) => ({ slideId: s.id, index, key: keys.get(s.id) }))
      .filter(
        (s): s is { slideId: string; index: number; key: string } =>
          s.key !== undefined &&
          !cache.current.has(s.key) &&
          (s.index === currentIndex || inView.current.has(s.slideId)),
      )
      .sort(
        (a, b) =>
          Number(b.index === currentIndex) - Number(a.index === currentIndex) ||
          a.index - b.index,
      )[0];
    if (!wanted) return;
    const requestId = `st-${epoch}-${++seq.current}`;
    if (!send({ type: "slideEdit.thumb", requestId, index: wanted.index }))
      return;
    job.current = {
      requestId,
      key: wanted.key,
      slideId: wanted.slideId,
      timer: setTimeout(() => finish(requestId, null), THUMB_MS),
    };
  };

  const finish = useCallback(
    (requestId: string, src: string | null) => {
      const j = job.current;
      if (!j || j.requestId !== requestId) return;
      clearTimeout(j.timer);
      job.current = null;
      // The slide may have changed while it was being drawn.
      if (keysRef.current.get(j.slideId) === j.key && syncedRef.current) {
        cache.current.set(j.key, src);
        if (src) latest.current.set(j.slideId, src);
        for (const k of cache.current.keys()) {
          if (cache.current.size <= CACHE_MAX) break;
          cache.current.delete(k);
        }
      }
      bump();
      next.current();
    },
    [bump],
  );
  const keysRef = useRef(keys);
  keysRef.current = keys;
  const syncedRef = useRef(synced);
  syncedRef.current = synced;

  const onMessage = useCallback(
    (m: SlideEditFrameMessage) => {
      if (m.type === "slideEdit.thumb") finish(m.requestId, m.dataUrl);
    },
    [finish],
  );

  // A new frame never answers what the last one was asked.
  // biome-ignore lint/correctness/useExhaustiveDependencies: strictly when the frame is replaced
  useEffect(() => {
    clearTimeout(job.current?.timer);
    job.current = null;
  }, [epoch]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each of these can make the next picture possible
  useEffect(
    () => next.current(),
    [enabled, synced, epoch, paused, keys, currentIndex],
  );
  useEffect(() => () => clearTimeout(job.current?.timer), []);

  const setInView = useCallback((slideId: string, visible: boolean) => {
    if (visible) inView.current.add(slideId);
    else inView.current.delete(slideId);
    if (visible) next.current();
  }, []);

  const get = (slideId: string): SlideThumb => {
    const key = keys.get(slideId);
    const known = key === undefined ? undefined : cache.current.get(key);
    if (known) return { status: "ready", src: known };
    if (known === null) return { status: "failed" };
    if (deckHtml !== null && (key === undefined || (loaded && !epoch)))
      return { status: "none" };
    const src = latest.current.get(slideId);
    return src ? { status: "loading", src } : { status: "loading" };
  };
  const failed = [...keys.values()].some((k) => cache.current.get(k) === null);
  const retry = useCallback(() => {
    for (const [k, v] of cache.current) if (v === null) cache.current.delete(k);
    bump();
    next.current();
  }, [bump]);

  return { get, failed, retry, setInView, onMessage };
}
