import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useIsPhoneViewport } from "../src/library/useIsPhoneViewport";

afterEach(() => vi.unstubAllGlobals());

it("matches the initial width and tracks both inclusive breakpoints across resizes", () => {
  let width = 520;
  const changes = new EventTarget();
  vi.stubGlobal("matchMedia", (query: string) => {
    const max = Number(query.match(/max-width: (\d+)px/)?.[1]);
    return {
      get matches() {
        return width <= max;
      },
      addEventListener: changes.addEventListener.bind(changes),
      removeEventListener: changes.removeEventListener.bind(changes),
    };
  });
  const { result } = renderHook(() => [
    useIsPhoneViewport(),
    useIsPhoneViewport(767),
  ]);
  expect(result.current).toEqual([true, true]);
  for (width of [519, 520, 521, 766, 767, 768, 520]) {
    act(() => {
      changes.dispatchEvent(new Event("change"));
    });
    expect(result.current).toEqual([width <= 520, width <= 767]);
  }
});

it("removes the previous listener on breakpoint change and unmount", () => {
  const addEventListener = vi.fn();
  const removeEventListener = vi.fn();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(max-width: 767px)",
    addEventListener,
    removeEventListener,
  }));
  const { result, rerender, unmount } = renderHook(
    (max: number) => useIsPhoneViewport(max),
    { initialProps: 520 },
  );
  expect(result.current).toBe(false);
  rerender(767);
  expect(result.current).toBe(true);
  expect(removeEventListener.mock.calls).toEqual([
    addEventListener.mock.calls[0],
  ]);
  unmount();
  expect(addEventListener).toHaveBeenCalledTimes(2);
  expect(removeEventListener.mock.calls).toEqual(addEventListener.mock.calls);
});

it("falls back to desktop without matchMedia", () => {
  vi.stubGlobal("matchMedia", undefined);
  const { result } = renderHook(() => useIsPhoneViewport());
  expect(result.current).toBe(false);
});
