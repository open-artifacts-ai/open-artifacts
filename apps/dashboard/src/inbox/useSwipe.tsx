// #4554 swipe left to snooze, shared by For you and the Inbox. Design of
// record: https://artifacts.leourbina.com/a/cjAfvXMs7iv8Rccz v3, Mockup 1
// ("Tray + full swipe", locked by Leo 2026-12-12). The row itself slides; its
// tray grows into the space it leaves (as in iOS Mail), so each surface keeps
// its own row markup.
// Touch and pen drag, plus a trackpad's sideways scroll; a mouse keeps the
// Later and Snooze buttons. The list around the rows clips sideways overflow.
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@oa/ui/shadcn";
import {
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  canStartSwipe,
  clampOffset,
  isFull,
  lockDirection,
  releaseOutcome,
  type SwipeKind,
  swipeLimits,
} from "./swipeModel";
import "./swipe-row.css";

/** One choice behind Pick time. */
export type SwipePick = {
  key: string;
  label: string;
  detail?: string;
  onSelect: () => void;
};

/** A trackpad's sideways scroll has ended once it has been quiet this long. */
const WHEEL_END_MS = 140;
/** Momentum after a wheel swipe ends never starts the next row's. */
const WHEEL_QUIET_MS = 250;
let wheelQuietUntil = 0;
/** A click this soon after a swipe's pointer-up is that swipe's, not a tap. */
const CLICK_AFTER_UP_MS = 400;

export type SwipeRowProps = {
  ref: (el: HTMLElement | null) => void;
  className: string;
  style: CSSProperties | undefined;
  "data-swipe": "closed" | "open" | "dragging" | undefined;
  onPointerDown: (e: PointerEvent<HTMLElement>) => void;
  onPointerMove: (e: PointerEvent<HTMLElement>) => void;
  onPointerUp: (e: PointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: PointerEvent<HTMLElement>) => void;
  onClickCapture: (e: MouseEvent<HTMLElement>) => void;
};

type Gesture = {
  id: number;
  x0: number;
  y0: number;
  base: number;
  lock: "swipe" | "scroll" | null;
};

const NONE: SwipeRowProps = {
  ref: () => {},
  className: "",
  style: undefined,
  "data-swipe": undefined,
  onPointerDown: () => {},
  onPointerMove: () => {},
  onPointerUp: () => {},
  onPointerCancel: () => {},
  onClickCapture: () => {},
};

/**
 * Off (`enabled` false): no handlers, no tray, the row exactly as before.
 * On: spread `row` on the row's element and render `tray` inside it.
 * `onCommit`: a full swipe, or the tray's 1 h or Wake now button.
 */
export function useSwipe({
  enabled,
  kind,
  onCommit,
  picks,
}: {
  enabled: boolean;
  kind: SwipeKind;
  onCommit: () => void;
  /** Snooze rows: the choices behind Pick time. */
  picks?: readonly SwipePick[];
}): { row: SwipeRowProps; tray: ReactNode } {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [offset, setOffsetState] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [pickOpen, setPickOpen] = useState(false);
  const offsetRef = useRef(0);
  const gesture = useRef<Gesture | null>(null);
  /** When a swipe or a closing tap ended: the click that follows it opens nothing. */
  const suppressFrom = useRef<number | null>(null);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;

  const setOffset = useCallback((x: number) => {
    offsetRef.current = x;
    setOffsetState(x);
  }, []);
  const limits = useCallback(
    () => swipeLimits(kind, el?.getBoundingClientRect().width ?? 0),
    [kind, el],
  );
  const finish = useCallback(
    (at: number) => {
      const l = limits();
      const out = releaseOutcome(at, l);
      if (out === "commit") {
        setOffset(0);
        commitRef.current();
      } else setOffset(out === "open" ? -l.tray : 0);
    },
    [limits, setOffset],
  );

  // A trackpad's sideways scroll (a native listener: React's wheel is passive,
  // and an unhandled sideways swipe would navigate back or forward).
  useEffect(() => {
    if (!enabled || !el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = false;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
      if (e.timeStamp < wheelQuietUntil) {
        wheelQuietUntil = e.timeStamp + WHEEL_QUIET_MS;
        e.preventDefault();
        return;
      }
      // A rightward scroll at rest is not ours.
      if (!active && e.deltaX < 0 && offsetRef.current === 0) return;
      e.preventDefault();
      const dx = e.deltaMode === 1 ? e.deltaX * 16 : e.deltaX;
      active = true;
      setDragging(true);
      setOffset(clampOffset(offsetRef.current - dx, limits()));
      clearTimeout(timer);
      timer = setTimeout(() => {
        active = false;
        wheelQuietUntil = e.timeStamp + WHEEL_QUIET_MS;
        setDragging(false);
        finish(offsetRef.current);
      }, WHEEL_END_MS);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      clearTimeout(timer);
      el.removeEventListener("wheel", onWheel);
    };
  }, [enabled, el, finish, limits, setOffset]);

  // An open tray closes on a tap elsewhere, or Escape.
  const open = offset < 0 && !dragging;
  useEffect(() => {
    if (!enabled || !open || pickOpen) return;
    const away = (e: Event) => {
      if (el && e.target instanceof Node && el.contains(e.target)) return;
      setOffset(0);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOffset(0);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [enabled, open, pickOpen, el, setOffset]);

  // Turning the flag off mid-gesture leaves no row moved.
  useEffect(() => {
    if (!enabled) setOffset(0);
  }, [enabled, setOffset]);

  if (!enabled) return { row: NONE, tray: null };

  const l = limits();
  const full = dragging && isFull(offset, l);
  const row: SwipeRowProps = {
    ref: setEl,
    className: `oa-swipe-row${dragging ? " is-dragging" : ""}`,
    style: offset ? { transform: `translateX(${offset}px)` } : undefined,
    "data-swipe": dragging ? "dragging" : offset < 0 ? "open" : "closed",
    onPointerDown: (e) => {
      suppressFrom.current = null;
      if (!canStartSwipe(e.pointerType, e.clientX)) return;
      if (e.target instanceof Element && e.target.closest("[data-swipe-tray]"))
        return;
      gesture.current = {
        id: e.pointerId,
        x0: e.clientX,
        y0: e.clientY,
        base: offsetRef.current,
        lock: null,
      };
    },
    onPointerMove: (e) => {
      const g = gesture.current;
      if (!g || g.id !== e.pointerId) return;
      const dx = e.clientX - g.x0;
      const dy = e.clientY - g.y0;
      if (g.lock === null) {
        g.lock = lockDirection(dx, dy, g.base < 0);
        if (g.lock === "scroll") {
          gesture.current = null;
          return;
        }
        if (g.lock === "swipe") {
          try {
            e.currentTarget.setPointerCapture?.(e.pointerId);
          } catch {
            // The pointer is already gone: the row still follows its moves.
          }
          setDragging(true);
        }
      }
      if (g.lock === "swipe") setOffset(clampOffset(g.base + dx, l));
    },
    onPointerUp: (e) => {
      const g = gesture.current;
      if (!g || g.id !== e.pointerId) return;
      gesture.current = null;
      if (g.lock === "swipe") {
        suppressFrom.current = e.timeStamp;
        setDragging(false);
        finish(offsetRef.current);
      } else if (g.base < 0) {
        // A tap on an open row closes its tray, and opens nothing.
        suppressFrom.current = e.timeStamp;
        setOffset(0);
      }
    },
    onPointerCancel: (e) => {
      const g = gesture.current;
      if (!g || g.id !== e.pointerId) return;
      gesture.current = null;
      setDragging(false);
      setOffset(g.base < 0 ? g.base : 0);
    },
    onClickCapture: (e) => {
      const from = suppressFrom.current;
      suppressFrom.current = null;
      // Only the click a pointer-up makes, at once; never a tray button's.
      if (from === null || e.timeStamp - from > CLICK_AFTER_UP_MS) return;
      if (e.target instanceof Element && e.target.closest("[data-swipe-tray]"))
        return;
      e.preventDefault();
      e.stopPropagation();
    },
  };

  const hidden = offset === 0;
  const tray = (
    <div
      data-swipe-tray={kind}
      data-swipe-full={full ? "" : undefined}
      aria-hidden={hidden || undefined}
      inert={hidden}
      className={`oa-swipe-tray${full ? " is-full" : ""}`}
      style={{ width: Math.max(0, -offset) }}
    >
      {full ? (
        <span className="oa-swipe-full">
          {kind === "snooze" ? (
            <>
              <span aria-hidden="true">◷</span> Snooze 1 h
            </>
          ) : (
            "Wake now"
          )}
        </span>
      ) : kind === "snooze" ? (
        <>
          <button
            type="button"
            data-swipe-hour=""
            className="oa-swipe-btn oa-swipe-hour"
            onClick={() => {
              setOffset(0);
              commitRef.current();
            }}
          >
            <span aria-hidden="true">◷</span> 1 h
          </button>
          <DropdownMenu open={pickOpen} onOpenChange={setPickOpen}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-swipe-pick=""
                className="oa-swipe-btn oa-swipe-pick"
              >
                Pick time
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[180px]">
              {(picks ?? []).map((p) => (
                <DropdownMenuItem
                  key={p.key}
                  onSelect={() => {
                    setOffset(0);
                    p.onSelect();
                  }}
                  className="justify-between gap-4"
                >
                  <span>{p.label}</span>
                  {p.detail && (
                    <span className="font-[family-name:var(--oa-font-mono)] text-[11px] text-[var(--oa-text-muted)]">
                      {p.detail}
                    </span>
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      ) : (
        <button
          type="button"
          data-swipe-wake=""
          className="oa-swipe-btn oa-swipe-wake"
          onClick={() => {
            setOffset(0);
            commitRef.current();
          }}
        >
          Wake now
        </button>
      )}
    </div>
  );
  return { row, tray };
}
