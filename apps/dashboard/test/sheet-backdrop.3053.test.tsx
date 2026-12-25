import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SheetBackdrop,
  ShownLayerContext,
} from "../src/viewer/comments/surfaces";

/** A viewport whose width can change after mount, firing the change events. */
function viewport(initial: number) {
  let width = initial;
  const listeners = new Set<() => void>();
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        get matches() {
          return q === "(max-width: 600px)" ? width <= 600 : false;
        },
        media: q,
        addEventListener: (_: string, cb: () => void) => listeners.add(cb),
        removeEventListener: (_: string, cb: () => void) =>
          listeners.delete(cb),
      }) as unknown as MediaQueryList,
  );
  return (to: number) =>
    act(() => {
      width = to;
      for (const cb of [...listeners]) cb();
    });
}
const scrim = () => document.querySelector("[data-sheet-backdrop]");

afterEach(() => vi.restoreAllMocks());

describe("SheetBackdrop never outlives its sheet (#3053)", () => {
  it("is in the DOM only at phone width, following a resize both ways", () => {
    const resize = viewport(390);
    render(<SheetBackdrop flat onClose={() => {}} />);
    expect(scrim()).not.toBeNull();
    resize(1280);
    expect(scrim()).toBeNull();
    resize(600);
    expect(scrim()).not.toBeNull();
    resize(601);
    expect(scrim()).toBeNull();
  });

  it("is not drawn by a viewer layer that is not the shown one", () => {
    viewport(390);
    const onClose = vi.fn();
    render(
      <ShownLayerContext.Provider value={false}>
        <SheetBackdrop onClose={onClose} />
      </ShownLayerContext.Provider>,
    );
    expect(scrim()).toBeNull();
    // Nor does that layer answer Escape: the shown layer owns it.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("leaves the DOM when the layer stops being the shown one", () => {
    viewport(390);
    const view = (shown: boolean) => (
      <ShownLayerContext.Provider value={shown}>
        <SheetBackdrop onClose={() => {}} />
      </ShownLayerContext.Provider>
    );
    const { rerender } = render(view(true));
    expect(scrim()).not.toBeNull();
    rerender(view(false));
    expect(scrim()).toBeNull();
  });

  it("closes on a press and on Escape from the page, once", () => {
    viewport(390);
    const onClose = vi.fn();
    render(<SheetBackdrop onClose={onClose} />);
    fireEvent.click(scrim() as Element);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("removes its Escape listener when it unmounts", () => {
    viewport(390);
    const onClose = vi.fn();
    const { unmount } = render(<SheetBackdrop onClose={onClose} />);
    unmount();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(scrim()).toBeNull();
  });
});
