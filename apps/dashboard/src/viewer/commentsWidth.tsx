// #1986: one width for the comments margin column and the side panel,
// resizable from 960px up and remembered per browser.
import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

export const KEY = "oa.comments.width";
export const DEFAULT_WIDTH = 352;
const FLAT_WIDTH = 344;
export const MIN_WIDTH = 300;
const MAX_WIDTH = 900;
/** The artifact always keeps this much room. */
const KEEP = 480;
/** Below this window width the layout is the old fixed one. */
export const RESIZE_FROM = 960;
const STEP = 16;
const STEP_SHIFT = 64;

export const maxWidth = (win: number) =>
  Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, win - KEEP));
export const clampWidth = (w: number, win: number) =>
  Math.round(Math.min(maxWidth(win), Math.max(MIN_WIDTH, w)));

/** The stored width, or null when it is missing, unreadable or not a positive number. */
function storedWidth(): number | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null || raw.trim() === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function loadWidth() {
  return storedWidth() ?? DEFAULT_WIDTH;
}
type Snap = {
  preferred: number | null;
  width: number;
  min: number;
  max: number;
  enabled: boolean;
};
let raw: number | null = null;
let draft: number | null = null;
let win = 1280;
let snap: Snap = {
  preferred: null,
  width: DEFAULT_WIDTH,
  min: MIN_WIDTH,
  max: MAX_WIDTH,
  enabled: true,
};
const subs = new Set<() => void>();

function recompute() {
  const preferred = draft ?? raw;
  const width = clampWidth(preferred ?? DEFAULT_WIDTH, win);
  const max = maxWidth(win);
  if (
    preferred !== snap.preferred ||
    width !== snap.width ||
    max !== snap.max ||
    win >= RESIZE_FROM !== snap.enabled
  ) {
    snap = {
      preferred,
      width,
      min: MIN_WIDTH,
      max,
      enabled: win >= RESIZE_FROM,
    };
    for (const f of subs) f();
  }
}

/** Reload from storage and the window (first use, and tests). */
export function resetWidthStore() {
  raw = storedWidth();
  draft = null;
  win = typeof window === "undefined" ? 1280 : window.innerWidth;
  recompute();
}

if (typeof window !== "undefined") {
  resetWidthStore();
  // Desktop can open the full viewer in another tab of this workspace.
  window.addEventListener("storage", (event) => {
    if (event.key !== KEY && event.key !== null) return;
    raw = storedWidth();
    recompute();
  });
  window.addEventListener("resize", () => {
    win = window.innerWidth;
    recompute();
  });
}

function commit(w: number | null) {
  raw = w;
  draft = null;
  try {
    if (raw === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, String(raw));
  } catch {
    // Storage blocked: the width lasts for this page only.
  }
  recompute();
}

const subscribe = (f: () => void) => {
  subs.add(f);
  return () => {
    subs.delete(f);
  };
};

/** The width to use now, whether resizing is on, and its limits. */
export function useCommentsWidth(): Snap {
  return useSyncExternalStore(
    subscribe,
    () => snap,
    () => snap,
  );
}

function currentWidth(flat: boolean) {
  return flat && snap.preferred === null ? FLAT_WIDTH : snap.width;
}

/**
 * Keep --oa-comments-w on `ref`'s element current without re-rendering the
 * caller: a drag moves the width on every pointermove.
 */
export function useCommentsWidthVar(
  ref: RefObject<HTMLElement | null>,
  flat = false,
) {
  // Every render (the element may be a different one), plus every change.
  useLayoutEffect(() => {
    const apply = () =>
      ref.current?.style.setProperty(
        "--oa-comments-w",
        `${currentWidth(flat)}px`,
      );
    apply();
    return subscribe(apply);
  });
}

/** The drag handle on the comments column's left edge. Renders nothing below 960px. */
export function CommentsResizer({
  flat = false,
  tray = false,
}: {
  flat?: boolean;
  tray?: boolean;
}) {
  const { enabled, preferred } = useCommentsWidth();
  const handle = useRef<HTMLDivElement>(null);
  const [bodyWidth, setBodyWidth] = useState<number>();
  useLayoutEffect(() => {
    const parent = handle.current?.parentElement;
    if (!enabled || !tray || !parent) return;
    const measure = () =>
      setBodyWidth(Math.floor(parent.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [tray, enabled]);

  // Apply the shared preference within the measured tray body.
  const available = tray ? (bodyWidth ?? win) : win;
  const width = tray
    ? clampWidth(
        preferred ?? Math.min(360, Math.max(320, win * 0.32)),
        available,
      )
    : currentWidth(flat);
  useLayoutEffect(() => {
    const parent = handle.current?.parentElement;
    if (!enabled || !tray || !parent || preferred === null) return;
    // Leave the responsive CSS default in place until the first resize.
    parent.style.setProperty("--oa-comments-w", `${width}px`);
    return () => {
      parent.style.removeProperty("--oa-comments-w");
    };
  }, [tray, enabled, preferred, width]);
  const resetWidth = tray ? null : flat ? FLAT_WIDTH : DEFAULT_WIDTH;
  const start = useRef<{ x: number; w: number } | null>(null);
  const body = useRef<HTMLElement | null>(null);
  // The handle going away mid-drag (window under 960px, column closed) must
  // not leave the frame inert or an unsaved width behind.
  useEffect(() => {
    if (!enabled) return;
    return () => {
      if (!start.current) return;
      start.current = null;
      if (body.current) delete body.current.dataset.resizing;
      body.current = null;
      draft = null;
      recompute();
    };
  }, [enabled]);
  if (!enabled) return null;
  const setDragging = (el: HTMLElement, on: boolean) => {
    if (on) {
      body.current = el.parentElement;
      if (body.current) body.current.dataset.resizing = "";
    } else {
      if (body.current) delete body.current.dataset.resizing;
      body.current = null;
    }
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? STEP_SHIFT : STEP;
    let v: number | null;
    // The handle is on the column's left edge: left widens, right narrows.
    if (e.key === "ArrowLeft") v = width + step;
    else if (e.key === "ArrowRight") v = width - step;
    else if (e.key === "Home") v = MIN_WIDTH;
    else if (e.key === "End") v = maxWidth(available);
    else if (e.key === "Enter") v = resetWidth;
    else return;
    e.preventDefault();
    commit(v === null ? null : clampWidth(v, available));
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    start.current = null;
    setDragging(e.currentTarget, false);
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    // A click with no movement changes and stores nothing.
    if (draft !== null) commit(draft);
  };
  return (
    // A focusable, valued separator is a splitter widget; <hr> cannot carry that.
    // biome-ignore lint/a11y/useSemanticElements: window splitter pattern
    <div
      ref={handle}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize comments"
      aria-valuenow={width}
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={maxWidth(available)}
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
      className="oa-resizer"
      onKeyDown={onKey}
      onDoubleClick={() => commit(resetWidth)}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        start.current = { x: e.clientX, w: width };
        e.currentTarget.setPointerCapture?.(e.pointerId);
        setDragging(e.currentTarget, true);
      }}
      onPointerMove={(e) => {
        if (!start.current) return;
        draft = clampWidth(
          start.current.w + (start.current.x - e.clientX),
          available,
        );
        recompute();
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
    />
  );
}
