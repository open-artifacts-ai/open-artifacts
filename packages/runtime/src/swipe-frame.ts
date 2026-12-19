import { EDITABLE } from "@oa/shared";

// Capture pristine DOM intrinsics synchronously at boot (before any artifact
// script executes) so untrusted code cannot spoof `isTrusted`, intercept the
// private MessagePort transfer, or tamper with port delivery.
const IS_TRUSTED =
  Object.getOwnPropertyDescriptor(Event.prototype, "isTrusted")?.get ??
  Object.getOwnPropertyDescriptor(new Event(""), "isTrusted")?.get;
const PORTS_OF = Object.getOwnPropertyDescriptor(
  MessageEvent.prototype,
  "ports",
)?.get;
const PORT_POST =
  typeof MessagePort !== "undefined" ? MessagePort.prototype.postMessage : null;
const STOP_IMM = Event.prototype.stopImmediatePropagation;

const PAN =
  "canvas,[role=application],[data-canvas-pan-surface],[data-artboard-content],[data-html-active],.oa-design-canvas";
const isEdit = (n: EventTarget) =>
  n instanceof HTMLElement &&
  (n.isContentEditable ||
    (n.getAttribute("contenteditable") !== "false" &&
      n.matches(`${EDITABLE},[role=combobox],[role=searchbox],.cm-content`)));
const pathOf = (e: Event) => {
  const p = e.composedPath();
  return p.length ? p : e.target ? [e.target] : [];
};
const trusted = (e: Event) =>
  IS_TRUSTED ? IS_TRUSTED.call(e) === true : e.isTrusted;
const consumesPan = (n: EventTarget, dx: number) => {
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
 */
export function installSwipeRelay(nonce: string, signal?: AbortSignal) {
  let active = false;
  let last = -Infinity;
  let port: MessagePort | null = null;
  const onPort = (e: MessageEvent) => {
    if (port || e.source !== window.parent) return;
    const data = e.data as {
      oa?: unknown;
      t?: unknown;
      nonce?: unknown;
    } | null;
    if (data?.oa !== 1 || data.t !== "swipe.port" || data.nonce !== nonce)
      return;
    const ports = PORTS_OF ? PORTS_OF.call(e) : e.ports;
    const p = ports?.[0];
    if (!p) return;
    STOP_IMM.call(e);
    port = p;
  };
  const onWheel = (e: WheelEvent) => {
    if (!trusted(e) || !port || !PORT_POST) return;
    const start = e.timeStamp - last > 180;
    last = e.timeStamp;
    if (
      e.defaultPrevented ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey ||
      e.metaKey ||
      e.deltaMode
    ) {
      active = false;
      return;
    }
    if (start)
      active =
        Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.2 &&
        !pathOf(e).some((n) => consumesPan(n, e.deltaX));
    if (active)
      PORT_POST.call(port, {
        oa: 1,
        type: "swipe.wheel",
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        cancelable: e.cancelable,
      });
  };
  const onKey = (e: KeyboardEvent) => {
    if (
      !trusted(e) ||
      e.defaultPrevented ||
      e.isComposing ||
      !e.metaKey ||
      e.shiftKey ||
      e.altKey ||
      e.ctrlKey ||
      pathOf(e).some(isEdit)
    )
      return;
    const d =
      e.key === "ArrowLeft" ? "back" : e.key === "ArrowRight" ? "forward" : 0;
    if (d)
      window.parent.postMessage(
        { oa: 1, protocol: 1, nonce, type: "swipe.key", direction: d },
        "*",
      );
  };
  window.addEventListener("message", onPort, true);
  window.addEventListener("wheel", onWheel, { passive: true });
  window.addEventListener("keydown", onKey);
  signal?.addEventListener(
    "abort",
    () => {
      window.removeEventListener("message", onPort, true);
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey);
      port?.close();
      port = null;
    },
    { once: true },
  );
}
