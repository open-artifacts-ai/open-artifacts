// #5688: a popover over the artifact iframe must stay dismissable. A tap inside
// the iframe never reaches the parent document.
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useDetail } from "../src/viewer/comments/detail";
import { useProfilePopover } from "../src/viewer/presence/useProfilePopover";

function Profile() {
  const popup = useProfilePopover<string>();
  return (
    <>
      <button type="button" {...popup.trigger("pinned", "preview")}>
        Face
      </button>
      {popup.render("Others here", <span>Roster</span>)}
    </>
  );
}

function Detail() {
  const detail = useDetail();
  return (
    <span>
      <button type="button" {...detail.props}>
        Mark
      </button>
      {detail.open && <span>Details</span>}
    </span>
  );
}

const face = () => screen.getByRole("button", { name: "Face" });
const panel = () => screen.queryByRole("dialog", { name: "Others here" });
const layer = () => document.querySelector<HTMLElement>(".vp-backdrop");
// jsdom has no PointerEvent, so the pointer fields go on a MouseEvent.
const pointer = (
  target: Element,
  type: string,
  at?: { clientX: number; clientY: number },
) => {
  const event = new MouseEvent(type, { bubbles: true, ...at });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  fireEvent(target, event);
};
const hover = (at?: { clientX: number; clientY: number }) =>
  pointer(face(), "pointerover", at);

describe("profile popover dismissal", () => {
  it("puts a dismiss layer behind a pinned popover and closes on its click", () => {
    const parent = vi.fn();
    render(
      // biome-ignore lint/a11y: stands in for a clickable comment row
      <div onClick={parent}>
        <Profile />
      </div>,
    );
    fireEvent.click(face());
    parent.mockClear();
    const backdrop = layer() as HTMLElement;
    expect(backdrop).toHaveAttribute("aria-hidden", "true");

    // The layer outlives the press, so the click it ends in cannot land on
    // whatever is underneath.
    fireEvent.pointerDown(backdrop);
    expect(panel()).toBeTruthy();
    expect(layer()).toBe(backdrop);

    fireEvent.click(backdrop);
    expect(panel()).toBeNull();
    expect(layer()).toBeNull();
    expect(face()).toHaveFocus();
    expect(parent).not.toHaveBeenCalled();
  });

  // WebKit sends no click for a touch whose pointerdown was cancelled.
  it.each([
    ["mouse", true],
    ["touch", false],
    ["pen", false],
  ])("cancels a %s press on the layer: %s", (pointerType, cancelled) => {
    render(<Profile />);
    fireEvent.click(face());
    const down = new MouseEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(down, "pointerType", { value: pointerType });
    fireEvent(layer() as HTMLElement, down);
    expect(down.defaultPrevented).toBe(cancelled);
    expect(panel()).toBeTruthy();
  });

  it("has no layer under a hover preview", () => {
    render(<Profile />);
    hover();
    expect(panel()).toBeTruthy();
    expect(layer()).toBeNull();
  });

  it("closes, without reopening, when the active face is pressed again", () => {
    render(<Profile />);
    fireEvent.click(face());
    fireEvent.click(face());
    expect(panel()).toBeNull();
    expect(layer()).toBeNull();
  });

  it.each([
    ["a click on the layer", () => fireEvent.click(layer() as HTMLElement)],
    ["Escape", () => fireEvent.keyDown(document, { key: "Escape" })],
  ])("does not preview under a resting mouse after %s", (_, dismiss) => {
    render(<Profile />);
    const at = { clientX: 40, clientY: 20 };
    fireEvent.click(face());
    pointer(layer() as HTMLElement, "pointermove", at);
    dismiss();
    hover(at);
    expect(panel()).toBeNull();
    // Chromium "enters" twice as the layer and the panel go.
    hover(at);
    expect(panel()).toBeNull();
    // Once the mouse has left, the same spot is a real hover again.
    pointer(face(), "pointerout", at);
    hover(at);
    expect(panel()).toBeTruthy();
  });

  it("removes the layer on Escape and returns focus to the face", () => {
    render(<Profile />);
    fireEvent.click(face());
    fireEvent.keyDown(document, { key: "Escape" });
    expect(panel()).toBeNull();
    expect(layer()).toBeNull();
    expect(face()).toHaveFocus();
  });

  it.each([
    ["pinned", () => fireEvent.click(face())],
    ["preview", hover],
  ])("closes a %s popover when the window blurs", (_, open) => {
    render(<Profile />);
    open();
    expect(panel()).toBeTruthy();
    fireEvent.blur(window);
    expect(panel()).toBeNull();
    expect(layer()).toBeNull();
  });
});

describe("detail dismissal", () => {
  it.each([
    ["tapped", (mark: HTMLElement) => fireEvent.click(mark)],
    ["hovered", (mark: HTMLElement) => fireEvent.mouseEnter(mark)],
    ["focused", (mark: HTMLElement) => fireEvent.focus(mark)],
  ])("closes %s details when the window blurs", (_, open) => {
    render(<Detail />);
    open(screen.getByRole("button", { name: "Mark" }));
    expect(screen.getByText("Details")).toBeTruthy();
    fireEvent.blur(window);
    expect(screen.queryByText("Details")).toBeNull();
  });
});
