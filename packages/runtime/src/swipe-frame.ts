import { EDITABLE } from "@oa/shared";

// Capture pristine DOM intrinsics synchronously at module load (before any
// artifact script runs) via an uncurried bind so runtime tampering with
// `Function.prototype.call`, prototypes, or `window.parent` cannot steal the
// private MessagePort or spoof event checks.
const fp = Function.prototype;
const uc = fp.bind.bind(fp.call) as <S, A extends unknown[], R>(
  fn: (this: S, ...args: A) => R,
) => (self: S, ...args: A) => R;
const { getOwnPropertyDescriptor: getOwn, hasOwn } = Object;
const win = window;
const PARENT = win.parent;
const MP = typeof MessagePort > "u" ? null : MessagePort;
const getter = (o: object, k: string) => {
  const g = getOwn(o, k)?.get;
  return g ? uc(g as (this: Event) => unknown) : null;
};
const ep = Event.prototype;
const mp = MessageEvent.prototype;
const getTrusted =
  getter(new Event(""), "isTrusted") ?? getter(ep, "isTrusted");
const getSource = getter(mp, "source");
const getData = getter(mp, "data");
const getPorts = getter(mp, "ports");
const stopImm = uc(ep.stopImmediatePropagation);
const preventDef = uc(ep.preventDefault);
const portPost = MP && uc(MP.prototype.postMessage);
const portClose = MP && uc(MP.prototype.close);
const addEvt = win.addEventListener.bind(win);
const remEvt = win.removeEventListener.bind(win);
const portAt = (ports: readonly unknown[], i: number) =>
  MP && hasOwn(ports, i) && ports[i] instanceof MP
    ? (ports[i] as MessagePort)
    : null;
const badMod = (e: WheelEvent | KeyboardEvent) =>
  e.defaultPrevented || e.ctrlKey || e.shiftKey || e.altKey;

const PAN =
  "canvas,[role=application],[data-canvas-pan-surface],[data-artboard-content],[data-html-active],.oa-design-canvas";
const isEdit = (n: EventTarget | null) =>
  n instanceof HTMLElement &&
  (n.isContentEditable ||
    (n.getAttribute("contenteditable") !== "false" &&
      n.matches(`${EDITABLE},[role=combobox],[role=searchbox],.cm-content`)));
const pathOf = (e: Event) => {
  const p = e.composedPath();
  return p.length ? p : [e.target];
};
const consumesPan = (n: EventTarget | null, dx: number) => {
  if (!(n instanceof HTMLElement)) return false;
  if (isEdit(n) || n.matches(PAN)) return true;
  const s = getComputedStyle(n);
  if (/contain|none/.test(s.overscrollBehaviorX)) return true;
  const ox = s.overflowX;
  const ext = n.scrollWidth - n.clientWidth;
  if (
    ext <= 0 ||
    !(
      /auto|scroll|overlay/.test(ox) ||
      (ox === "visible" && n === n.ownerDocument?.scrollingElement)
    )
  )
    return false;
  const left = s.direction === "rtl" ? ext + n.scrollLeft : n.scrollLeft;
  return dx < 0 ? left > 1 : left < ext - 1;
};

/**
 * #5227: Relays trusted horizontal edge-wheel samples over a private
 * MessagePort captured before any artifact script runs (so untrusted scripts
 * cannot obtain the port or forge wheel gestures), plus editable-safe macOS
 * Cmd+Arrow intents (strictly gated by Electron main's before-input-event).
 *
 * The non-passive `wheel` listener is attached ONLY after Desktop transfers
 * the private port, avoiding any non-passive wheel overhead in web browsers.
 */
export function installSwipeRelay(nonce: string, signal?: AbortSignal) {
  let active = false;
  let last = -Infinity;
  let port: MessagePort | null = null;
  const onWheel = (e: WheelEvent) => {
    if (!getTrusted?.(e) || !port || !portPost) return;
    const start = e.timeStamp - last > 180;
    last = e.timeStamp;
    if (badMod(e) || e.metaKey || e.deltaMode) {
      active = false;
      return;
    }
    if (start)
      active =
        Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.2 &&
        !pathOf(e).some((n) => consumesPan(n, e.deltaX));
    if (active) {
      if (e.cancelable) preventDef(e);
      portPost(port, {
        oa: 1,
        type: "swipe.wheel",
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        cancelable: e.cancelable,
      });
    }
  };
  const onPort = (e: Event) => {
    if (!getTrusted?.(e) || getSource?.(e) !== PARENT) return;
    const d = getData?.(e) as {
      oa?: unknown;
      t?: unknown;
      nonce?: unknown;
    } | null;
    if (d?.oa !== 1 || d.t !== "swipe.port" || d.nonce !== nonce) return;
    // Unconditionally swallow matching trusted transfers so duplicate ports
    // can never reach late artifact listeners.
    stopImm(e);
    const ports = getPorts?.(e) as readonly unknown[] | null;
    if (!MP || !portPost || !portClose || !ports) return;
    let i = 0;
    if (!port) {
      const p = portAt(ports, 0);
      if (!p) return;
      port = p;
      i = 1;
      addEvt("wheel", onWheel, { passive: false });
    }
    for (; i < ports.length; i++) {
      const p = portAt(ports, i);
      if (p) portClose(p);
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (
      !getTrusted?.(e) ||
      badMod(e) ||
      e.isComposing ||
      !e.metaKey ||
      pathOf(e).some(isEdit)
    )
      return;
    const d =
      e.key === "ArrowLeft" ? "back" : e.key === "ArrowRight" ? "forward" : 0;
    if (d)
      PARENT.postMessage(
        { oa: 1, protocol: 1, nonce, type: "swipe.key", direction: d },
        "*",
      );
  };
  addEvt("message", onPort, true);
  addEvt("keydown", onKey);
  signal?.addEventListener(
    "abort",
    () => {
      remEvt("message", onPort, true);
      remEvt("wheel", onWheel);
      remEvt("keydown", onKey);
      if (port && portClose) portClose(port);
      port = null;
    },
    { once: true },
  );
}
