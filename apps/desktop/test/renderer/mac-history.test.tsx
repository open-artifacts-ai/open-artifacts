import { expect, it, vi } from "vitest";
import { commandArrow, edgeSwipe } from "../../src/preload/mac-history.ts";

it("reserves Cmd+Arrow for caret movement inside editors", () => {
  for (const tag of ["textarea", "input", "div"]) {
    const target = document.createElement(tag);
    const key = new KeyboardEvent("keydown", {
      metaKey: true,
      key: "ArrowLeft",
    });
    target.addEventListener("keydown", (event) => {
      expect(commandArrow(event)).toBe(tag === "div" ? "back" : undefined);
    });
    target.dispatchEvent(key);
  }
});

it("claims one edge swipe, leaving horizontal panning, canvases and pinch zoom alone", () => {
  const navigate = vi.fn();
  const swipe = edgeSwipe(navigate);
  const el = document.createElement("div");
  let time = 0;
  function wheel(
    target: HTMLElement,
    deltaX: number,
    delay = 300,
    ctrlKey = false,
  ) {
    const event = new WheelEvent("wheel", {
      deltaX,
      cancelable: true,
      ctrlKey,
    });
    time += delay;
    Object.defineProperty(event, "timeStamp", { value: time });
    target.addEventListener("wheel", swipe, { once: true });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }
  expect(wheel(document.createElement("canvas"), -120)).toBe(false);
  expect(wheel(el, -120, 300, true)).toBe(false);
  Object.defineProperty(el, "scrollWidth", { value: 300 });
  el.style.overflowX = "auto";
  el.scrollLeft = 40;
  expect(wheel(el, -90)).toBe(false);
  el.scrollLeft = 0;
  expect(wheel(el, -90, 10)).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  expect(wheel(el, -45)).toBe(true);
  wheel(el, -50, 15);
  wheel(el, -120, 25);
  expect(navigate).toHaveBeenCalledExactlyOnceWith("back");
  el.scrollLeft = 300;
  wheel(el, 100);
  expect(navigate).toHaveBeenLastCalledWith("forward");
});
