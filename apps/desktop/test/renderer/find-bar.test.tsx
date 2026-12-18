import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { FindBridge, FindUpdate } from "../../src/preload/find.ts";
import { FindBar } from "../../src/renderer/components/FindBar.tsx";

function setup() {
  let receive: (update: FindUpdate) => void;
  const request = vi.fn<FindBridge["request"]>();
  const stop = vi.fn();
  const { unmount } = render(
    <FindBar
      bridge={{
        request,
        observe(update) {
          receive = update;
          return stop;
        },
      }}
    />,
  );
  const update = (value: FindUpdate) => act(() => receive(value));
  const field = screen.getByRole<HTMLInputElement>("textbox", {
    name: "Find in page",
  });
  const button = (name: string) => screen.getByRole("button", { name });
  return {
    request,
    stop,
    unmount,
    update,
    field,
    count: screen.getByRole("status"),
    previous: button("Previous match"),
    next: button("Next match"),
    close: button("Close Find"),
  };
}

it("opens a search landmark without a dialog, selects the same-page query and waits for its own results", () => {
  const { request, update, field, count, previous, next, unmount, stop } =
    setup();
  update({ kind: "open", query: "ridge", compact: false });
  const bar = screen.getByRole("search", { name: "Find in page" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(bar.closest(".oa-glass-scrim")).toBeNull();
  expect(field).toHaveFocus();
  expect(field).toHaveValue("ridge");
  expect([field.selectionStart, field.selectionEnd]).toEqual([0, 5]);
  expect(count).toBeEmptyDOMElement();
  expect(previous).toBeDisabled();
  expect(next).toBeDisabled();
  update({ kind: "result", query: "ridge", activeMatchOrdinal: 1, matches: 7 });
  expect(count).toHaveTextContent("1 / 7");
  expect(next).toBeEnabled();
  field.setSelectionRange(2, 2);
  update({ kind: "layout", compact: true });
  expect(bar).toHaveAttribute("data-compact");
  expect(field.selectionEnd).toBe(2);
  next.focus();
  update({ kind: "focus" });
  expect(field).toHaveFocus();
  expect([field.selectionStart, field.selectionEnd]).toEqual([0, 5]);
  expect(count).toHaveTextContent("1 / 7");
  expect(request).not.toHaveBeenCalled();
  unmount();
  expect(stop).toHaveBeenCalledOnce();
});

it("searches on every change and clears without closing, including after a no-match response", () => {
  const { request, update, field, count, previous, next } = setup();
  update({ kind: "open", query: "", compact: true });
  for (const value of ["g", "glacier"]) {
    fireEvent.change(field, { target: { value } });
    expect(request).toHaveBeenLastCalledWith({ query: value });
  }
  update({ kind: "result", query: "g", activeMatchOrdinal: 1, matches: 3 });
  expect(count).toBeEmptyDOMElement();
  update({
    kind: "result",
    query: "glacier",
    activeMatchOrdinal: 0,
    matches: 0,
  });
  expect(count).toHaveTextContent("0 / 0");
  expect(count).toHaveClass("none");
  expect(previous).toBeDisabled();
  expect(next).toBeDisabled();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(request).toHaveBeenCalledTimes(2);
  fireEvent.change(field, { target: { value: "" } });
  expect(request).toHaveBeenLastCalledWith({ query: "" });
  expect(field).toHaveFocus();
  expect(count).toBeEmptyDOMElement();
});

it("steps from the input or buttons, preserves focus, respects IME and dismisses on Escape or Close", () => {
  const { request, update, field, previous, next, close } = setup();
  update({ kind: "open", query: "ridge", compact: false });
  update({ kind: "result", query: "ridge", activeMatchOrdinal: 2, matches: 7 });
  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  fireEvent.keyDown(field, { key: "Escape", isComposing: true });
  expect(request).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter" });
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  for (const button of [next, previous, close]) {
    expect(fireEvent.mouseDown(button)).toBe(false);
    fireEvent.click(button);
  }
  fireEvent.keyDown(field, { key: "Escape" });
  expect(request.mock.calls.flat()).toEqual([
    "next",
    "previous",
    "next",
    "previous",
    "close",
    "close",
  ]);
});
