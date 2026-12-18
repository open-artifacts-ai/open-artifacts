import { type ArtifactToShell, ASK_SLOT_WHEEL_MAX } from "@oa/shared";
import type { Bridge } from "./bridge.js";

/** #2426 B: the first shell protocol that reads `ask.slots` (shared PROTOCOL_ASK_SLOTS; not imported to keep this chunk small). */
export const SHELL_ASK_SLOTS = 8;
/** At most this many slots are reported; the rest are dropped (shared ASK_SLOTS_MAX). */
export const SLOTS_MAX = 20;
/** The tallest a slot may be made (shared ASK_SLOT_H_MAX). */
export const SLOT_H_MAX = 2000;
const KEY = /^[a-z0-9-]{1,64}$/;
const SEL = "[data-oa-ask]";
export const SHELL_LIVE_ASKS = 13;
const LIVE_SEL =
  '[data-oa-ask-ref],[data-oa-ask-list],a[href^="#oa-ask-"],a[href^="#oa-list-"]';
const MARKERS = `${SEL},${LIVE_SEL}`;
const MARKER_ATTRIBUTES = [
  "data-oa-ask",
  "data-oa-ask-ref",
  "data-oa-ask-list",
  "href",
];

/** With no slots, only a new marker can make a report necessary. */
function addsMarker(record: MutationRecord): boolean {
  if (record.type === "attributes")
    return record.target instanceof Element && record.target.matches(MARKERS);
  for (let i = 0; i < record.addedNodes.length; i++) {
    const node = record.addedNodes[i];
    if (
      node instanceof Element &&
      (node.matches(MARKERS) || node.querySelector(MARKERS))
    )
      return true;
  }
  return false;
}

function marker(el: HTMLElement) {
  if (el.hasAttribute("data-oa-ask")) return { key: el.dataset.oaAsk };
  if (el.hasAttribute("data-oa-ask-list") || el.matches('a[href^="#oa-list-"]'))
    return {
      kind: "list" as const,
      key: el.dataset.oaAskList ?? el.getAttribute("href")?.slice(9),
    };
  if (el.hasAttribute("data-oa-ask-ref") || el.matches('a[href^="#oa-ask-"]'))
    return {
      kind: "reference" as const,
      key: el.dataset.oaAskRef ?? el.getAttribute("href")?.slice(8),
    };
  return { key: el.dataset.oaAsk };
}

const clamp = (n: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : 0));

type Slot = Extract<ArtifactToShell, { type: "ask.slots" }>["slots"][number];

function scrollSlot(el: HTMLElement, dx: number, dy: number, mode: 0 | 1 | 2) {
  const scale = mode === 1 ? 16 : 1;
  const left = clamp(
    dx * (mode === 2 ? window.innerWidth : scale),
    -ASK_SLOT_WHEEL_MAX,
    ASK_SLOT_WHEEL_MAX,
  );
  const top = clamp(
    dy * (mode === 2 ? window.innerHeight : scale),
    -ASK_SLOT_WHEEL_MAX,
    ASK_SLOT_WHEEL_MAX,
  );
  // A diagonal gesture may need different scrollers for its two axes.
  let x: HTMLElement | Window = window;
  let y: HTMLElement | Window = window;
  for (
    let p = el.parentElement;
    p && p !== document.scrollingElement;
    p = p.parentElement
  ) {
    const css = getComputedStyle(p);
    if (left && x === window && /^(auto|scroll|overlay)$/.test(css.overflowX)) {
      const room = p.scrollWidth - p.clientWidth;
      const start = css.direction === "rtl" ? -room : 0;
      if (
        room > 1 &&
        (left < 0 ? p.scrollLeft > start + 1 : p.scrollLeft < start + room - 1)
      )
        x = p;
    }
    if (top && y === window && /^(auto|scroll|overlay)$/.test(css.overflowY)) {
      const room = p.scrollHeight - p.clientHeight;
      if (room > 1 && (top < 0 ? p.scrollTop > 1 : p.scrollTop < room - 1))
        y = p;
    }
  }
  if (x === y) x.scrollBy({ left, top, behavior: "instant" });
  else {
    if (left) x.scrollBy({ left, behavior: "instant" });
    if (top) y.scrollBy({ top, behavior: "instant" });
  }
}

/**
 * #2426 B: the page marks places for asks with `<div data-oa-ask="key">`. The
 * runtime tells the shell where they are (never what is in them) and lets the
 * shell set their height, so the shell's card, drawn over the frame, takes room
 * in the page's flow. A key means nothing until the shell maps it to an ask.
 */
export function createAskSlots(
  bridge: Pick<Bridge, "on" | "send"> & Partial<Pick<Bridge, "shellProtocol">>,
  signal?: AbortSignal,
) {
  /** The heights the shell asked for, by key: they stick to a slot that appears later. */
  const sizes = new Map<string, number>();
  let last = "[]";
  let raf = 0;
  let ended = false;
  let parsing = document.readyState === "loading";

  const instances = new WeakMap<HTMLElement, number>();
  let nextInstance = 1;

  // Preserve the original first-wins card budget even when live markers
  // precede the cards. Each live occurrence has its own stable React identity.
  const find = (): [string, HTMLElement][] => {
    const seen = new Set<string>();
    const out: [string, HTMLElement][] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(SEL))) {
      const key = el.dataset.oaAsk ?? "";
      if (!KEY.test(key) || seen.has(key)) continue;
      seen.add(key);
      out.push([key, el]);
      if (out.length === SLOTS_MAX) return out;
    }
    if ((bridge.shellProtocol?.() ?? 0) >= SHELL_LIVE_ASKS) {
      for (const el of Array.from(
        document.querySelectorAll<HTMLElement>(LIVE_SEL),
      )) {
        const { key, kind } = marker(el);
        if (!kind || !key || !KEY.test(key)) continue;
        if (!instances.has(el)) instances.set(el, nextInstance++);
        out.push([key, el]);
        if (out.length === SLOTS_MAX) break;
      }
    }
    return out;
  };

  // Inline and important: the page's own styles cannot collapse a slot the
  // shell sized, or stretch one it closed.
  const set = (el: HTMLElement, p: string, v: string) => {
    if (
      el.style.getPropertyValue(p) !== v ||
      el.style.getPropertyPriority(p) !== "important"
    )
      el.style.setProperty(p, v, "important");
  };
  const size = (el: HTMLElement, h: number) => {
    const px = `${h}px`;
    set(el, "display", "block");
    set(el, "box-sizing", "border-box");
    set(el, "height", px);
    set(el, "min-height", px);
    set(el, "max-height", px);
    set(el, "overflow", "hidden");
    if (h === 0) {
      for (const p of ["padding", "margin", "border-width"]) set(el, p, "0");
    }
    if (el.dataset.oaAskSized !== String(h)) el.dataset.oaAskSized = String(h);
  };

  // Keep the frame's reservation independent of private labels, answer
  // state and row count. The viewer lays out its contents inside this budget.
  const liveStyle = document.createElement("style");
  liveStyle.textContent = `
    [data-oa-live-slot] { visibility: hidden !important; box-sizing: border-box !important; overflow: hidden !important; }
    [data-oa-live-slot="reference"] { display: inline-block !important; height: 24px !important; width: fit-content !important;
      min-width: min(18ch, 100%) !important; max-width: min(32ch, 100%) !important; padding-inline: 9px !important; vertical-align: middle !important; white-space: nowrap !important; }
    [data-oa-live-slot="list"] { display: block !important; min-height: min(70vh, 640px) !important; }
  `;
  let liveElements: HTMLElement[] = [];
  /**
   * The slots the ResizeObserver watches. Re-observing every report would fire
   * its initial callback for each element each time, which reports again: a
   * loop at rAF speed with nothing changing.
   */
  let watched: HTMLElement[] = [];
  const watchSlots = (els: HTMLElement[]) => {
    if (
      els.length === watched.length &&
      els.every((el, i) => el === watched[i])
    )
      return;
    ro?.disconnect();
    for (const el of els) ro?.observe(el);
    watched = els;
  };

  let tracked: { el: HTMLElement; slot: Omit<Slot, "rect"> }[] = [];
  /** #4373: cached sticky/fixed candidates refreshed on DOM mutations/resizes, not on every scroll frame. */
  let cachedOccluders: Element[] = [];
  const refreshOccluders = () => {
    if (tracked.length === 0) {
      cachedOccluders = [];
      return;
    }
    const out: Element[] = [];
    const all = document.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      const pos = getComputedStyle(el).position;
      if (pos === "sticky" || pos === "fixed") out.push(el);
    }
    cachedOccluders = out;
  };
  const refresh = () => {
    const slots = find();
    const live = slots.filter(([, el]) => marker(el).kind).map(([, el]) => el);
    if (live.length && !liveStyle.isConnected) document.head.append(liveStyle);
    for (const el of liveElements) {
      if (!live.includes(el)) delete el.dataset.oaLiveSlot;
    }
    liveElements = live;
    for (const [key, el] of slots) {
      const kind = marker(el).kind;
      if (kind) {
        if (el.dataset.oaLiveSlot !== kind) el.dataset.oaLiveSlot = kind;
        continue;
      }
      const h = sizes.get(key);
      if (h !== undefined) size(el, h);
    }
    watchSlots(slots.map(([, el]) => el));
    tracked = slots.map(([key, el]) => {
      const { kind } = marker(el);
      const filter = (value: string | undefined, max: number) =>
        value?.slice(0, max);
      return {
        el,
        slot: {
          key,
          ...(kind && { kind, instance: instances.get(el) }),
          ...(kind === "list" && {
            pins: el.dataset.oaPins
              ?.split(",")
              .filter((k) => KEY.test(k))
              .slice(0, SLOTS_MAX),
            person: filter(el.dataset.oaPerson, 64),
            agent: filter(el.dataset.oaAgent, 128),
            page: filter(el.dataset.oaPage, 64),
          }),
        },
      };
    });
    watchDocument();
    refreshOccluders();
  };

  /** #4373: measure currently visible cached position:sticky / position:fixed elements. */
  const measureOccluders = (): { el: Element; rect: DOMRect }[] => {
    const out: { el: Element; rect: DOMRect }[] = [];
    for (let i = 0; i < cachedOccluders.length; i++) {
      const el = cachedOccluders[i];
      if (!el.isConnected) continue;
      const style = getComputedStyle(el);
      if (
        (style.position !== "sticky" && style.position !== "fixed") ||
        style.display === "none" ||
        style.visibility === "hidden" ||
        Number.parseFloat(style.opacity) === 0
      )
        continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      out.push({ el, rect });
    }
    return out;
  };

  /**
   * #4373: how many px of `slotRect` a sticky/fixed bar occludes at top and
   * bottom. An occluder must horizontally overlap the slot, not contain it
   * (ancestors don't occlude), and sit above it in hit-test order inside the
   * visible viewport overlap (including when slotRect.top <= 0).
   */
  const measureClip = (
    slotEl: Element,
    slotRect: DOMRect,
    occluders: { el: Element; rect: DOMRect }[],
  ): { clipTop: number; clipBottom: number } => {
    if (slotRect.width === 0 || slotRect.height === 0 || occluders.length === 0)
      return { clipTop: 0, clipBottom: 0 };

    let clipTop = 0;
    let clipBottom = 0;
    const vh = window.innerHeight || 100_000;
    const vw = window.innerWidth || 100_000;

    for (const occ of occluders) {
      if (occ.el.contains(slotEl) || slotEl.contains(occ.el)) continue;
      const hLeft = Math.max(occ.rect.left, slotRect.left, 0);
      const hRight = Math.min(occ.rect.right, slotRect.right, vw);
      if (hRight <= hLeft) continue;

      const overlapTop = Math.max(occ.rect.top, slotRect.top);
      const overlapBottom = Math.min(occ.rect.bottom, slotRect.bottom);
      if (overlapBottom <= overlapTop) continue;

      const visTop = Math.max(overlapTop, 0);
      const visBottom = Math.min(overlapBottom, vh);
      if (visBottom <= visTop) continue;

      const probeX = (hLeft + hRight) / 2;
      const probeY = (visTop + visBottom) / 2;
      if (
        typeof document.elementsFromPoint !== "function" ||
        !hitsAbove(probeX, probeY, occ.el, slotEl)
      )
        continue;

      // Top-anchored occluder: covers the top of the slot (or top of viewport while slot scrolls above y=0).
      if (occ.rect.top <= Math.max(0, slotRect.top) + 1) {
        clipTop = Math.max(
          clipTop,
          clamp(occ.rect.bottom - slotRect.top, 0, slotRect.height),
        );
      } else if (occ.rect.bottom >= Math.min(vh, slotRect.bottom) - 1) {
        // Bottom-anchored occluder: covers the bottom of the slot (or bottom of viewport).
        clipBottom = Math.max(
          clipBottom,
          clamp(slotRect.bottom - occ.rect.top, 0, slotRect.height),
        );
      }
    }
    return { clipTop, clipBottom };
  };

  /** True when `occluder` sits above `slot` in hit-test order at (x, y). */
  const hitsAbove = (
    x: number,
    y: number,
    occluder: Element,
    slot: Element,
  ): boolean => {
    const stack = document.elementsFromPoint(x, y);
    for (const el of stack) {
      if (el === occluder || occluder.contains(el)) return true;
      if (el === slot || slot.contains(el)) return false;
    }
    return false;
  };

  // Measure the cached slots so ordinary scroll events skip DOM discovery.
  const report = (force: boolean) => {
    if (ended || (bridge.shellProtocol?.() ?? 0) < SHELL_ASK_SLOTS) return;
    const occluders = measureOccluders();
    const list = tracked.map(({ el, slot }) => {
      const r = el.getBoundingClientRect();
      const { clipTop, clipBottom } = measureClip(el, r, occluders);
      return {
        ...slot,
        rect: {
          x: clamp(r.left, -100_000, 100_000),
          y: clamp(r.top, -100_000, 100_000),
          width: clamp(r.width, 0, 100_000),
          height: clamp(r.height, 0, 100_000),
          ...(clipTop > 0 ? { clipTop: clamp(clipTop, 0, 100_000) } : {}),
          ...(clipBottom > 0
            ? { clipBottom: clamp(clipBottom, 0, 100_000) }
            : {}),
        },
      };
    });
    const sig = JSON.stringify(list);
    if (!force && sig === last) return;
    last = sig;
    bridge.send({ oa: 1, type: "ask.slots", slots: list });
  };

  let force = false;
  const schedule = (f = false) => {
    force ||= f;
    if (raf || ended || parsing) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (ended) return;
      const f2 = force;
      force = false;
      refresh();
      report(f2);
    });
  };

  const ro =
    typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver(() => schedule());
  const mo =
    typeof MutationObserver === "undefined"
      ? undefined
      : new MutationObserver((records) => {
          if (tracked.length || records.some(addsMarker)) schedule();
        });
  // Keep discovering late slots on an empty page without subscribing to
  // every class/style change. Switch filters only on the first or last slot.
  let watchingGeometry: boolean | undefined;
  function watchDocument() {
    const geometry = tracked.length > 0;
    if (parsing || ended || watchingGeometry === geometry) return;
    if (!geometry && (bridge.shellProtocol?.() ?? 0) < SHELL_ASK_SLOTS) return;
    mo?.disconnect();
    watchingGeometry = geometry;
    mo?.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributeFilter: geometry
        ? [
            ...MARKER_ATTRIBUTES,
            "data-oa-pins",
            "data-oa-person",
            "data-oa-agent",
            "data-oa-page",
            "style",
            "class",
          ]
        : MARKER_ATTRIBUTES,
    });
  }
  const start = () => {
    parsing = false;
    watchDocument();
    schedule();
  };
  const onMove = () => schedule();
  const onScroll = () => {
    if (!tracked.length) return;
    if (tracked.some(({ el }) => !el.isConnected)) refresh();
    report(false);
  };
  addEventListener("resize", onMove, { passive: true });
  addEventListener("scroll", onScroll, { passive: true, capture: true });

  const off = bridge.on((m) => {
    if (m.type === "shell.protocol") {
      watchDocument();
      schedule(true);
    } else if (m.type === "ask.slotWheel") {
      const match = tracked.find(
        ({ slot }) => slot.key === m.key && slot.instance === m.instance,
      );
      if (match?.el.isConnected)
        scrollSlot(match.el, m.deltaX, m.deltaY, m.deltaMode);
    } else if (m.type === "ask.slotSize") {
      watchDocument();
      const h = clamp(m.h, 0, SLOT_H_MAX);
      sizes.set(m.key, h);
      if (parsing) return;
      const hit = find().find(([k, el]) => k === m.key && !marker(el).kind);
      if (hit) size(hit[1], h);
      schedule();
    }
  });

  const stop = () => {
    ended = true;
    document.removeEventListener("DOMContentLoaded", start);
    off();
    liveStyle.remove();
    for (const el of liveElements) delete el.dataset.oaLiveSlot;
    mo?.disconnect();
    ro?.disconnect();
    cancelAnimationFrame(raf);
    removeEventListener("resize", onMove);
    removeEventListener("scroll", onScroll, true);
  };
  if (signal?.aborted) stop();
  else {
    signal?.addEventListener("abort", stop);
    if (parsing)
      document.addEventListener("DOMContentLoaded", start, { once: true });
    else start();
  }
  return { dispose: stop };
}
