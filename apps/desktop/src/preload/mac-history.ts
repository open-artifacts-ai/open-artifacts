type Direction = "back" | "forward";
type Navigate = (direction: Direction) => void;

function editing(node: EventTarget) {
  return (
    node instanceof HTMLElement &&
    (node.isContentEditable ||
      node.matches("input,textarea,select,[role=textbox]"))
  );
}

export function commandArrow(event: KeyboardEvent): Direction | undefined {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    !event.metaKey ||
    event.shiftKey ||
    event.altKey ||
    event.ctrlKey ||
    event.composedPath().some(editing)
  )
    return;
  if (event.key === "ArrowLeft") return "back";
  if (event.key === "ArrowRight") return "forward";
}

function consumesPan(node: EventTarget, delta: number) {
  if (!(node instanceof HTMLElement)) return false;
  if (editing(node) || node.matches("canvas,[role=application]")) return true;
  const style = getComputedStyle(node);
  if (["contain", "none"].includes(style.overscrollBehaviorX)) return true;
  const extent = node.scrollWidth - node.clientWidth;
  if (extent <= 0 || ["hidden", "clip"].includes(style.overflowX)) return false;
  const left =
    style.direction === "rtl" ? extent + node.scrollLeft : node.scrollLeft;
  return delta < 0 ? left > 0 : left < extent;
}

// Some embedded WebContentsViews receive wheel events without a browser
// swipe delegate. Claim only a gesture that *starts* at the scroll edge.
// Cancel its native default so momentum cannot traverse a second entry.
export function edgeSwipe(navigate: Navigate) {
  let last = -Infinity;
  let distance = 0;
  let claimed = false;
  let traversed = false;
  return (event: WheelEvent) => {
    const start = event.timeStamp - last > 180;
    last = event.timeStamp;
    if (start) {
      distance = 0;
      traversed = false;
      claimed =
        event.deltaMode === 0 &&
        Math.abs(event.deltaX) > Math.abs(event.deltaY) * 1.5 &&
        !event.composedPath().some((node) => consumesPan(node, event.deltaX));
    }
    if (
      !event.cancelable ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.metaKey
    )
      claimed = false;
    if (!claimed) return;
    event.preventDefault();
    distance += event.deltaX;
    if (!traversed && Math.abs(distance) >= 80) {
      traversed = true;
      navigate(distance < 0 ? "back" : "forward");
    }
  };
}

export function installMacHistory(navigate: Navigate) {
  window.addEventListener("keydown", (event) => {
    if (!event.isTrusted) return;
    const direction = commandArrow(event);
    if (!direction) return;
    event.preventDefault();
    navigate(direction);
  });
  const wheel = edgeSwipe(navigate);
  window.addEventListener(
    "wheel",
    (event) => {
      if (event.isTrusted) wheel(event);
    },
    { passive: false },
  );
}
