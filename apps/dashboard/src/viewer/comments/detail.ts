import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { lastWasTouch, useInputKind } from "./inputKind";

/**
 * Open on hover and focus, toggle on tap or click, close on Escape or leaving.
 * A touch tap toggles on its own (a second tap closes), whatever hover or focus
 * the browser fakes after it; the next keydown or mouse move (a hybrid device)
 * ends "touch", so the keyboard and the mouse open it again (#2247). Escape
 * while open is swallowed, so it does not also close the panel, sheet or full
 * screen behind it. `float` keeps the details inside the comment's column.
 */
export function useDetail() {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [tap, setTap] = useState(false);
  useInputKind();
  const float = useRef<HTMLSpanElement>(null);
  const [shift, setShift] = useState(0);
  const open = hover || focus || tap;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setHover(false);
      setFocus(false);
      setTap(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured once per opening
  useLayoutEffect(() => {
    const t = float.current;
    const box = t?.closest("[data-comment]");
    if (!open || !t || !box) {
      setShift(0);
      return;
    }
    const r = t.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const left = r.left - shift;
    const right = r.right - shift;
    setShift(
      right > b.right ? b.right - right : left < b.left ? b.left - left : 0,
    );
  }, [open]);
  return {
    open,
    float: {
      ref: float,
      style: shift ? { transform: `translateX(${shift}px)` } : undefined,
    },
    props: {
      onMouseEnter: () => {
        if (!lastWasTouch()) setHover(true);
      },
      onMouseLeave: () => {
        setHover(false);
        setTap(false);
      },
      onFocus: () => {
        if (!lastWasTouch()) setFocus(true);
      },
      onBlur: () => {
        setFocus(false);
        setTap(false);
      },
      onClick: () => setTap((t) => !t),
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.key === "Escape" && open) {
          e.preventDefault();
          e.stopPropagation();
          setHover(false);
          setFocus(false);
          setTap(false);
        }
      },
    },
  };
}

export const FLOAT =
  "absolute top-full z-20 mt-1 flex min-w-max flex-col gap-1 rounded-md border bg-popover px-2 py-1.5 text-popover-foreground shadow-md";
