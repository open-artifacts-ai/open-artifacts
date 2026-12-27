// #4812 Slice 1 (DoR A5ZTAxjtCUSB6zHg v5) + Slice 2 (DoR 1PGhwMPwMxXAaP1u v2):
// the shell's one top bar. At the top of a page it is today's header; once
// scrolled it takes the page name and controls, and search shrinks to a button.
// A page opts in by rendering <StickyTopBar>; every other route keeps today's
// header. With dashboard.sticky_top_bar off there is no context and nothing
// here renders. Inside the desktop app (window.oaDesktop.isDesktop), the bar
// runs flush below the 40px Desktop Titlebar with no duplicate navigation.
import {
  createContext,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { useFlag } from "../api/useFlag";
import { useIsPhoneViewport } from "../library/useIsPhoneViewport";
import { shortcutsBlocked, useShortcutsEnabled } from "./shortcuts";
import "../library/libraryHeaderV2.css";
import "./stickyTopBar.css";

/** Scroll distance that morphs the bar, from the design (desktop, phone). */
const PAST = { desktop: 150, phone: 170 };
/** How far back above that it returns, so jitter at the line cannot flap. */
const DEADBAND = 24;
/** Below this width the bar holds the phone set: search, Filter and New. */
const COMPACT_MAX = 1100;
/** Below this width the selection bar is the fixed bottom bar, as today. */
const SELECT_PHONE_MAX = 600;
const EASE = "cubic-bezier(.2,.8,.2,1)";

export type StickyMode = "top" | "bar" | "search" | "selecting";

type Ctx = {
  slot: HTMLElement | null;
  selectionSlot: HTMLElement | null;
  subbarSlot: HTMLElement | null;
  mode: StickyMode;
  /** A page on screen has opted in. */
  hasPage: boolean;
  setPage: (on: boolean) => void;
  setScrolled: (on: boolean) => void;
  setSelecting: (on: boolean) => void;
  openSearch: () => void;
};

const StickyContext = createContext<Ctx | null>(null);

export function useStickyMode(): StickyMode {
  return useContext(StickyContext)?.mode ?? "top";
}

const canAnimate = (el: Element) =>
  typeof el.animate === "function" &&
  !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** A fading, inert copy of what is about to leave the bar. */
function ghost(el: HTMLElement | null) {
  if (!el || !canAnimate(el)) return;
  const r = el.getBoundingClientRect();
  if (!r.width) return;
  const copy = el.cloneNode(true) as HTMLElement;
  for (const node of [copy, ...copy.querySelectorAll<HTMLElement>("*")]) {
    node.removeAttribute("id");
    for (const name of node.getAttributeNames())
      if (name.startsWith("data-library") || name.startsWith("data-create"))
        node.removeAttribute(name);
  }
  copy.classList.remove("oa-sticky-slot");
  copy.classList.add("oa-sticky-ghost");
  copy.setAttribute("aria-hidden", "true");
  copy.inert = true;
  Object.assign(copy.style, {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    left: `${r.left}px`,
    top: `${r.top}px`,
    width: `${r.width}px`,
    height: `${r.height}px`,
  });
  const done = () => copy.remove();
  // Attached only when it animates, so an unused copy is never left behind.
  return (to: Keyframe, ms: number) => {
    document.body.appendChild(copy);
    copy
      .animate([{ opacity: 1, transform: "none", width: `${r.width}px` }, to], {
        duration: ms,
        easing: EASE,
        fill: "forwards",
      })
      .finished.then(done, done);
  };
}

const searchField = (header: HTMLElement | null) =>
  header?.querySelector<HTMLInputElement>("input[data-library-search]") ?? null;
const searchButton = (header: HTMLElement | null) =>
  header?.querySelector<HTMLButtonElement>(".oa-sticky-search-btn") ?? null;

/** The shell's half: which state the header is in, and where pages draw. */
export function useStickyTopBarShell(headerRef: RefObject<HTMLElement | null>) {
  const enabled = useFlag("dashboard.sticky_top_bar");
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [selectionSlot, setSelectionSlot] = useState<HTMLElement | null>(null);
  const [subbarSlot, setSubbarSlot] = useState<HTMLElement | null>(null);
  const [hasPage, setPage] = useState(false);
  const [scrolled, setScrolledState] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [searching, setSearching] = useState(false);
  if (searching && !scrolled) setSearching(false);

  const mode: StickyMode = selecting
    ? "selecting"
    : !scrolled
      ? "top"
      : searching
        ? "search"
        : "bar";

  const wasScrolled = useRef(false);
  const setScrolled = useCallback(
    (on: boolean) => {
      if (on === wasScrolled.current) return;
      wasScrolled.current = on;
      const leaving = on
        ? searchField(headerRef.current)?.parentElement
        : headerRef.current?.querySelector<HTMLElement>(".oa-sticky-slot");
      ghost(leaving ?? null)?.(
        { opacity: 0, transform: "translateY(-6px)" },
        140,
      );
      setScrolledState(on);
    },
    [headerRef],
  );

  const openSearch = useCallback(() => {
    const header = headerRef.current;
    const from = searchButton(header)?.getBoundingClientRect();
    // Synchronous, so a phone raises its keyboard for this same tap.
    flushSync(() => setSearching(true));
    const input = searchField(header);
    input?.focus({ preventScroll: true });
    const field = input?.parentElement;
    if (!field || !from || !canAnimate(field)) return;
    const to = field.getBoundingClientRect();
    field.animate(
      [
        {
          width: `${from.width}px`,
          flex: "0 0 auto",
          transform: `translateX(${from.left - to.left}px)`,
          overflow: "hidden",
        },
        { width: `${to.width}px`, flex: "0 0 auto", transform: "none" },
      ],
      { duration: 280, easing: EASE },
    );
  }, [headerRef]);

  const closeSearch = useCallback(
    (refocus: boolean) => {
      const header = headerRef.current;
      const field = searchField(header)?.parentElement ?? null;
      const from = field?.getBoundingClientRect();
      const leave = ghost(field);
      flushSync(() => setSearching(false));
      // The box narrows onto the search button that takes its place.
      const to = searchButton(header)?.getBoundingClientRect();
      if (from && to)
        leave?.(
          {
            opacity: 0,
            transform: `translateX(${to.left - from.left}px)`,
            width: `${to.width}px`,
          },
          260,
        );
      if (refocus) searchButton(header)?.focus({ preventScroll: true });
    },
    [headerRef],
  );

  // "/" reaches the search box at the top; scrolled, it opens it.
  const shortcuts = useShortcutsEnabled();
  useEffect(() => {
    if (!shortcuts || mode !== "bar") return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.defaultPrevented || e.isComposing || shortcutsBlocked(e.target))
        return;
      e.preventDefault();
      openSearch();
    };
    // Capture: ahead of the hidden search box's own "/" listener.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [shortcuts, mode, openSearch]);

  const value = useMemo<Ctx>(
    () => ({
      slot,
      selectionSlot,
      subbarSlot,
      mode,
      hasPage,
      setPage,
      setScrolled,
      setSelecting,
      openSearch,
    }),
    [slot, selectionSlot, subbarSlot, mode, hasPage, setScrolled, openSearch],
  );

  const searchProps = {
    // Safari does not focus a tapped button: without this, the scope chip
    // inside the box would blur it away before its click.
    onMouseDown: (e: MouseEvent) => {
      if (mode === "search" && (e.target as Element).closest("button"))
        e.preventDefault();
    },
    onKeyDown: (e: KeyboardEvent) => {
      if (mode !== "search" || e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeSearch(true);
    },
    onBlur: (e: FocusEvent<HTMLElement>) => {
      if (mode !== "search") return;
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      closeSearch(false);
    },
  };

  return {
    context: enabled ? value : null,
    enabled,
    mode: enabled ? mode : "top",
    searchProps,
    setSlot,
    setSelectionSlot,
    setSubbarSlot,
  };
}

export const StickyTopBarProvider = StickyContext.Provider;

/** Where the header draws a page's bar and selection actions. */
export function StickySlots({
  setSlot,
  setSelectionSlot,
}: {
  setSlot: (el: HTMLElement | null) => void;
  setSelectionSlot: (el: HTMLElement | null) => void;
}) {
  const compact = useIsPhoneViewport(COMPACT_MAX);
  return (
    <>
      <div
        ref={setSlot}
        className={`oa-sticky-slot oa-sticky-content${compact ? " oa-sticky-compact" : ""}`}
      />
      <div ref={setSelectionSlot} className="oa-sticky-selection" />
    </>
  );
}

/** Secondary sticky slot directly below the 48px header (e.g. mobile chip strip). */
export function StickySubbarSlot({
  setSubbarSlot,
  mode,
}: {
  setSubbarSlot: (el: HTMLElement | null) => void;
  mode: StickyMode;
}) {
  return (
    <div
      ref={setSubbarSlot}
      className="oa-sticky-subbar"
      data-sticky-subbar={mode}
    />
  );
}

type BarProps = {
  /** The page name, or the folder path. `compact` is the phone set. */
  title: (compact: boolean) => ReactNode;
  /** Optional inline content right after the title (e.g. desktop filter chips). */
  inline?: (compact: boolean) => ReactNode;
  /** Optional right-aligned element immediately before the search button (e.g. Memory budget). */
  beforeSearch?: (compact: boolean) => ReactNode;
  /** Optional controls after the search button. */
  controls?: (compact: boolean) => ReactNode;
  /** Optional secondary bar pinned directly beneath the 48px scrolled bar (e.g. mobile chip strip). */
  subbar?: (compact: boolean) => ReactNode;
};

/** A page's half: opts it in and draws its name and controls when scrolled. */
export function StickyTopBar(props: BarProps) {
  const ctx = useContext(StickyContext);
  return ctx ? <ScrolledBar ctx={ctx} {...props} /> : null;
}

function ScrolledBar({
  ctx,
  title,
  inline,
  beforeSearch,
  controls,
  subbar,
}: BarProps & { ctx: Ctx }) {
  const compact = useIsPhoneViewport(COMPACT_MAX);
  const phone = useIsPhoneViewport();
  const [scrolled, setScrolled] = useState(false);
  const wasPast = useRef(false);
  const { setPage, setScrolled: report } = ctx;

  useLayoutEffect(() => {
    setPage(true);
    return () => {
      setPage(false);
      report(false);
    };
  }, [setPage, report]);

  useEffect(() => {
    // From 768px #oa-main scrolls; below it the page does.
    const main = document.getElementById("oa-main");
    const past = phone ? PAST.phone : PAST.desktop;
    const read = () => {
      const y = Math.max(main?.scrollTop ?? 0, window.scrollY);
      const on = y > (wasPast.current ? past - DEADBAND : past);
      wasPast.current = on;
      setScrolled(on);
      report(on);
    };
    read();
    window.addEventListener("scroll", read, { passive: true });
    main?.addEventListener("scroll", read, { passive: true });
    return () => {
      window.removeEventListener("scroll", read);
      main?.removeEventListener("scroll", read);
    };
  }, [phone, report]);

  if (!scrolled || !ctx.slot) return null;
  const beforeSearchContent = beforeSearch?.(compact);
  const subbarContent = subbar?.(compact);
  return (
    <>
      {createPortal(
        <>
          {title(compact)}
          {inline?.(compact)}
          {beforeSearchContent && (
            <div className="oa-sticky-before-search">{beforeSearchContent}</div>
          )}
          <button
            type="button"
            className="libv2-btn libv2-btn-icon oa-sticky-search-btn"
            aria-label="Search"
            onClick={ctx.openSearch}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
          </button>
          {controls?.(compact)}
        </>,
        ctx.slot,
      )}
      {subbarContent && ctx.subbarSlot
        ? createPortal(subbarContent, ctx.subbarSlot)
        : null}
    </>
  );
}

/**
 * On a page with the bar, from 601px, the header slot the selection actions
 * move into. Null keeps them where they are today.
 */
export function useStickySelectionSlot(selecting: boolean): HTMLElement | null {
  const ctx = useContext(StickyContext);
  const [phone, setPhone] = useState(false);
  // Listens only where there is a bar to move the actions into.
  useLayoutEffect(() => {
    if (!ctx) return;
    const mq = window.matchMedia(`(max-width: ${SELECT_PHONE_MAX}px)`);
    const read = () => setPhone(mq.matches);
    read();
    mq.addEventListener("change", read);
    return () => mq.removeEventListener("change", read);
  }, [ctx]);
  const on = Boolean(ctx?.hasPage) && selecting && !phone;
  const set = ctx?.setSelecting;
  useLayoutEffect(() => {
    if (!on || !set) return;
    set(true);
    return () => set(false);
  }, [on, set]);
  return on ? (ctx?.selectionSlot ?? null) : null;
}
