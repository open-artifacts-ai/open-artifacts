import {
  ArtifactToShellSchema,
  type InlineEditPatch,
  withShellNonce,
} from "@oa/shared";
import { useEffect, useRef, useState } from "react";

const newNonce = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
};

/**
 * Inline text editing for this board (#4539). The board owns no src or write
 * path: the host binds the src, so frame A can never write board B. Patches
 * arrive only while `on` is true for this board.
 */
export type HtmlArtboardInlineEdit = {
  on: boolean;
  onPatches: (patches: InlineEditPatch[]) => void;
  onState?: (state: { active: boolean; editableCount: number }) => void;
  onFlushed?: (flushed: { requestId: string; hasError: boolean }) => void;
  onError?: (message: string) => void;
  /** Every frame-side validation error has been fixed. */
  onErrorCleared?: () => void;
  /** Esc while editing: leave inline edit for Interactive instead of the whole board. */
  onEscape?: () => void;
  /** A new id asks the frame to flush pending edits; `onFlushed` answers with it. */
  flushRequest?: string;
};

/** The only error copy the app shows for a frame's text-too-long report. */
export const INLINE_TOO_LONG_MESSAGE =
  "Edited text is too long to save. Shorten it.";

const INLINE_TYPES = new Set([
  "inlineEdit.errorCleared",
  "inlineEdit.patch",
  "inlineEdit.state",
  "inlineEdit.focus",
  "inlineEdit.flushed",
  "inlineEdit.error",
]);

const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 10;

/**
 * An HTML Artboard: a sandboxed frame on the content origin. At rest a
 * transparent shield sits over it so the canvas keeps pan, zoom and selection.
 * Double-clicking drops the shield for this board only. A board that is not
 * live (outside the viewport set, or the flag is off) shows a placeholder.
 */
export function HtmlArtboardFrame({
  id,
  name,
  file,
  height,
  width,
  imageBase,
  live,
  active,
  present = false,
  outline,
  chrome = false,
  scale = 1,
  selected = false,
  compact = false,
  onSelect,
  onActivate,
  onDeactivate,
  onHydrate,
  inlineEdit,
  source,
}: {
  id: string;
  name: string;
  /** Served path of the board's file, such as design/artboards/<sha256>.html. */
  file: string;
  height: number;
  /** Board width in canvas units; with scale it hides the chip on tiny boards. */
  width?: number;
  imageBase?: string;
  live: boolean;
  active: boolean;
  /** Present mode: no shield, no outside-click exit; Esc still leaves. */
  present?: boolean;
  outline?: number;
  /** The html-artboards chrome (shield chip, active ring) is drawn. */
  chrome?: boolean;
  /** Canvas scale, so the chip and ring keep a constant screen size. */
  scale?: number;
  /** This board is the selected one (the chip then names the gesture). */
  selected?: boolean;
  /** Phone layout: a double tap drops the shield and the chip says so. */
  compact?: boolean;
  onSelect: () => void;
  onActivate: (id: string) => void;
  onDeactivate: () => void;
  /** Click on a virtualized card: bring this board into the live set. */
  onHydrate?: () => void;
  /** Turns on in-place text editing inside the active board. */
  inlineEdit?: HtmlArtboardInlineEdit;
  /** The board's own file name, such as artboards/hero.html, for the editing caption. */
  source?: string;
}) {
  const [nonce] = useState(newNonce);
  const frame = useRef<HTMLIFrameElement>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const showing = live && !!imageBase;
  const armed = active || present;
  // The last touch release, to pair two taps by their event timeStamps.
  const lastTap = useRef<{ t: number; x: number; y: number }>(undefined);
  const downAt = useRef<{ x: number; y: number }>(undefined);
  const restore = useRef(onDeactivate);
  restore.current = onDeactivate;
  const inlineRef = useRef(inlineEdit);
  inlineRef.current = inlineEdit;
  const inlineOn = armed && showing && !!inlineEdit?.on;
  const erroredLeaves = useRef(new Set<string>());
  // A leaf of this board holds the caret. The frame reports no leaf position,
  // so the caption sits at the board's top edge.
  const [editingLeaf, setEditingLeaf] = useState(false);
  // A silent save changes `file`; the frame keeps the file it loaded with while
  // editing so the caret and the DOM survive, and reloads once edit mode ends.
  const frozenFile = useRef<string>(undefined);
  if (!inlineOn) {
    if (editingLeaf) setEditingLeaf(false);
    frozenFile.current = undefined;
    erroredLeaves.current.clear();
  } else frozenFile.current ??= file;
  const servedFile = frozenFile.current ?? file;
  const flushRequest = inlineEdit?.flushRequest;
  const answeredFlush = useRef<string>(undefined);
  useEffect(() => {
    if (!flushRequest || answeredFlush.current === flushRequest) return;
    const win = frame.current?.contentWindow;
    if (!inlineOn || !win) {
      // Nothing to flush: answer once, so the host never waits on a dead frame.
      answeredFlush.current = flushRequest;
      inlineRef.current?.onFlushed?.({
        requestId: flushRequest,
        hasError: false,
      });
      return;
    }
    win.postMessage(
      { oa: 1, type: "inlineEdit.flush", requestId: flushRequest },
      "*",
    );
  }, [flushRequest, inlineOn]);
  // The frame's origin is opaque, so the mode message targets "*"; it carries no secret.
  // A save that changes `file` reloads the frame, so the mode is posted again on load.
  useEffect(() => {
    const el = frame.current;
    if (!inlineOn || !el) return;
    const post = (active: boolean) =>
      el.contentWindow?.postMessage(
        { oa: 1, type: "inlineEdit.mode", active },
        "*",
      );
    const onLoad = () => post(true);
    post(true);
    el.addEventListener("load", onLoad);
    return () => {
      el.removeEventListener("load", onLoad);
      post(false);
    };
  }, [inlineOn]);
  useEffect(() => {
    if (armed && !showing) restore.current();
  }, [armed, showing]);
  useEffect(() => {
    if (!armed) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      const inline = inlineRef.current;
      if (inline?.on && inline.onEscape) inline.onEscape();
      else restore.current();
    };
    const onPointer = (event: PointerEvent) => {
      if (
        present ||
        (event.target instanceof Node &&
          wrapper.current?.contains(event.target)) ||
        (event.target instanceof Element &&
          event.target.closest("[data-design-inline-edit-toggle]"))
      )
        return;
      restore.current();
    };
    const onMessage = (event: MessageEvent) => {
      const data = event.data as
        | { oa?: unknown; type?: unknown; nonce?: unknown }
        | null
        | undefined;
      if (
        !frame.current ||
        event.source !== frame.current.contentWindow ||
        !data ||
        data.oa !== 1 ||
        data.nonce !== nonce
      )
        return;
      const inline = inlineRef.current;
      if (data.type === "design.escape") {
        const scope = (data as { scope?: unknown }).scope;
        // The leaf's own Esc is only ever about inline edit; anything else
        // carrying a scope is refused.
        if (scope === "inline") {
          setEditingLeaf(false);
          if (inline?.on && inline.onEscape) inline.onEscape();
          return;
        }
        if (scope !== undefined) return;
        if (inline?.on && inline.onEscape) inline.onEscape();
        else restore.current();
        return;
      }
      // The runtime says hello once its listeners exist: a load event can come
      // first, so a frame under load needs the mode again. Nothing is answered
      // beyond the mode.
      if (data.type === "hello" && inline?.on) {
        frame.current.contentWindow?.postMessage(
          { oa: 1, type: "inlineEdit.mode", active: true },
          "*",
        );
        return;
      }
      if (
        !inline?.on ||
        typeof data.type !== "string" ||
        !INLINE_TYPES.has(data.type) ||
        event.origin !== "null"
      )
        return;
      // Strict on purpose: an unknown top-level key refuses the whole message.
      const parsed = ArtifactToShellSchema.safeParse(data);
      if (!parsed.success) return;
      const message = parsed.data;
      // Only the typed fields pass up; the leaf id and any extra stay here.
      if (message.type === "inlineEdit.patch")
        inline.onPatches(
          message.patches.map(({ locator, beforeText, afterText }) => ({
            locator,
            beforeText,
            afterText,
          })),
        );
      else if (message.type === "inlineEdit.focus")
        setEditingLeaf(message.leafId !== null);
      else if (message.type === "inlineEdit.state")
        inline.onState?.({
          active: message.active,
          editableCount: message.editableCount,
        });
      else if (message.type === "inlineEdit.flushed") {
        answeredFlush.current = message.requestId;
        inline.onFlushed?.({
          requestId: message.requestId,
          hasError: message.hasError === true,
        });
      } else if (message.type === "inlineEdit.error") {
        // The frame's own words never reach the app's error bar.
        if (erroredLeaves.current.size < 1000)
          erroredLeaves.current.add(message.leafId ?? "");
        inline.onError?.(INLINE_TOO_LONG_MESSAGE);
      } else if (message.type === "inlineEdit.errorCleared") {
        erroredLeaves.current.delete(message.leafId);
        if (erroredLeaves.current.size === 0) inline.onErrorCleared?.();
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("message", onMessage);
    };
  }, [armed, present, nonce]);
  // The chip never clips or collides on a board drawn under 140px or zoomed far out.
  // On the phone the one board is fit to the screen, so its chip always shows.
  const showChip =
    compact || (scale >= 0.35 && (width === undefined || width * scale >= 140));
  const style = {
    height,
    outline: outline ? `${outline}px solid var(--oa-accent)` : undefined,
  };
  if (!showing && chrome)
    return (
      <button
        type="button"
        data-artboard-content
        data-html-placeholder=""
        data-html-virtualized=""
        aria-label={`Show ${name}`}
        className="oa-design-virt-card"
        style={style}
        onClick={onHydrate}
      >
        <span className="oa-design-virt-wire" aria-hidden="true">
          <span className="oa-design-virt-bar" style={{ width: "55%" }} />
          <span className="oa-design-virt-bar" style={{ width: "85%" }} />
          <span className="oa-design-virt-bar" style={{ width: "70%" }} />
        </span>
        <span className="oa-design-virt-copy">
          0 iframe cost · Zoom in or click to hydrate
        </span>
      </button>
    );
  if (!showing)
    return (
      <div
        data-artboard-content
        data-html-placeholder=""
        className="flex items-center justify-center overflow-clip rounded-md border border-border bg-white px-5 text-zinc-900"
        style={style}
      >
        <span className="truncate">{name}</span>
      </div>
    );
  return (
    <div
      ref={wrapper}
      data-artboard-content
      data-html-active={chrome && active ? "" : undefined}
      data-html-inline-edit={inlineEdit ? (inlineOn ? "on" : "off") : undefined}
      className="relative overflow-clip rounded-md border border-border bg-white"
      style={
        chrome && active
          ? {
              ...style,
              borderColor: "var(--oa-accent)",
              boxShadow: `0 0 0 ${2 / scale}px var(--oa-accent)`,
            }
          : style
      }
    >
      <iframe
        ref={frame}
        title={name}
        sandbox="allow-scripts allow-forms"
        loading="lazy"
        referrerPolicy="no-referrer"
        src={withShellNonce(new URL(servedFile, imageBase).href, nonce)}
        className="block size-full border-0 bg-white"
      />
      {inlineOn && editingLeaf && (
        <span
          data-design-inline-caption=""
          className="pointer-events-none absolute z-10 inline-flex items-center rounded-md font-mono font-semibold leading-none whitespace-nowrap"
          style={{
            maxWidth: `calc(100% - ${16 / scale}px)`,
            overflow: "hidden",
            textOverflow: "ellipsis",
            left: `${8 / scale}px`,
            top: `${8 / scale}px`,
            padding: "0.4em 0.8em",
            background: "var(--oa-accent)",
            color: "var(--oa-accent-text)",
            fontSize: 10.5 / scale,
          }}
        >
          {`Editing text node · ${source ?? `artboards/${file.split("/").pop()}`} · Enter commits`}
        </span>
      )}
      {!armed && (
        // biome-ignore lint/a11y/noStaticElementInteractions: a pointer-only shield; the board's name button is the keyboard route to selection.
        // biome-ignore lint/a11y/useKeyWithClickEvents: see above.
        <div
          data-html-shield=""
          className={`absolute inset-0${chrome ? " cursor-grab" : ""}`}
          onClick={onSelect}
          onDoubleClick={() => onActivate(id)}
          onPointerDown={
            chrome && compact
              ? (event) => {
                  downAt.current = { x: event.clientX, y: event.clientY };
                }
              : undefined
          }
          onPointerUp={
            chrome && compact
              ? (event) => {
                  if (event.pointerType !== "touch") return;
                  const down = downAt.current;
                  downAt.current = undefined;
                  if (
                    down &&
                    Math.hypot(event.clientX - down.x, event.clientY - down.y) >
                      DOUBLE_TAP_PX
                  ) {
                    // A pan or pinch release, not a tap.
                    lastTap.current = undefined;
                    return;
                  }
                  const previous = lastTap.current;
                  const near =
                    previous &&
                    event.timeStamp - previous.t <= DOUBLE_TAP_MS &&
                    Math.hypot(
                      event.clientX - previous.x,
                      event.clientY - previous.y,
                    ) <= DOUBLE_TAP_PX;
                  if (near) {
                    lastTap.current = undefined;
                    onActivate(id);
                  } else {
                    lastTap.current = {
                      t: event.timeStamp,
                      x: event.clientX,
                      y: event.clientY,
                    };
                  }
                }
              : undefined
          }
        >
          {chrome && showChip && (
            <span
              data-html-shield-chip=""
              className="oa-design-shield-chip"
              style={{ fontSize: Math.max(10.5, 10.5 / scale) }}
            >
              {compact
                ? "Tap twice to interact"
                : selected
                  ? "Shield on · Double-click to interact"
                  : "Shield on"}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
