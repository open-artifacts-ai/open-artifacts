import { EDITABLE } from "@oa/shared";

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
 * #5227: Relays trusted horizontal edge-wheel samples and editable-safe macOS
 * Cmd+Arrow intents from sandboxed artifact iframes to the parent dashboard.
 */
export function installSwipeRelay(nonce: string, signal?: AbortSignal) {
  let active = false;
  let last = -Infinity;
  const post = (m: object) =>
    window.parent.postMessage({ oa: 1, protocol: 1, nonce, ...m }, "*");
  const onWheel = (e: WheelEvent) => {
    if (!e.isTrusted) return;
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
      post({
        type: "swipe.wheel",
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        cancelable: e.cancelable,
      });
  };
  const onKey = (e: KeyboardEvent) => {
    if (
      !e.isTrusted ||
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
    if (d) post({ type: "swipe.key", direction: d });
  };
  window.addEventListener("wheel", onWheel, { passive: true });
  window.addEventListener("keydown", onKey);
  signal?.addEventListener(
    "abort",
    () => {
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey);
    },
    { once: true },
  );
}
