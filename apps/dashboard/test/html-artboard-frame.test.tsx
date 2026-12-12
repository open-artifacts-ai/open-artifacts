import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { HtmlArtboardFrame } from "../src/viewer/HtmlArtboardFrame";

const BASE = "https://content.example.test/c/abc/";

function Harness({
  chrome = false,
  selected = false,
  live = true,
  onSelect = vi.fn(),
  start = false,
  scale,
  width,
  compact = false,
}: {
  chrome?: boolean;
  selected?: boolean;
  live?: boolean;
  onSelect?: () => void;
  start?: boolean;
  scale?: number;
  width?: number;
  compact?: boolean;
}) {
  const [active, setActive] = useState(start);
  return (
    <div>
      <button type="button" data-testid="outside">
        outside
      </button>
      <HtmlArtboardFrame
        id="b1"
        name="Hero"
        file="design/artboards/hero.html"
        height={400}
        width={width}
        scale={scale}
        imageBase={BASE}
        live={live}
        chrome={chrome}
        selected={selected}
        compact={compact}
        active={active}
        onSelect={onSelect}
        onActivate={() => setActive(true)}
        onDeactivate={() => setActive(false)}
      />
    </div>
  );
}

const frame = () => document.querySelector("iframe") as HTMLIFrameElement;
const shield = () => document.querySelector("[data-html-shield]");
const nonceOf = (el: HTMLIFrameElement) =>
  new URL(el.src).hash.replace("#oa=", "");

it("renders a sandboxed cross-origin frame with exactly the pinned sandbox", () => {
  render(<Harness />);
  const el = frame();
  expect(el.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  expect(el.hasAttribute("srcdoc")).toBe(false);
  expect(el.getAttribute("referrerpolicy")).toBe("no-referrer");
  const url = new URL(el.src);
  expect(url.origin).toBe("https://content.example.test");
  expect(url.origin).not.toBe(window.location.origin);
  expect(url.pathname).toBe("/c/abc/design/artboards/hero.html");
  expect(nonceOf(el)).toMatch(/^[A-Za-z0-9_-]{22}$/);
});

it("shields the frame at rest, selects on click and drops the shield on double click", () => {
  const onSelect = vi.fn();
  render(<Harness onSelect={onSelect} />);
  expect(shield()).not.toBeNull();
  fireEvent.click(shield() as Element);
  expect(onSelect).toHaveBeenCalledTimes(1);
  fireEvent.doubleClick(shield() as Element);
  expect(shield()).toBeNull();
  expect(frame()).not.toBeNull();
});

it("restores the shield on Escape", () => {
  render(<Harness start />);
  expect(shield()).toBeNull();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(shield()).not.toBeNull();
});

it("restores the shield on a pointerdown outside the board", () => {
  render(<Harness start />);
  fireEvent.pointerDown(screen.getByTestId("outside"));
  expect(shield()).not.toBeNull();
});

it("restores on a design.escape from its own frame with the matching nonce", () => {
  render(<Harness start />);
  const el = frame();
  const message = (init: MessageEventInit) =>
    act(() => {
      window.dispatchEvent(new MessageEvent("message", init));
    });
  const data = { oa: 1, type: "design.escape", protocol: 1 };
  message({
    data: { ...data, nonce: "x".repeat(22) },
    source: el.contentWindow,
  });
  expect(shield()).toBeNull();
  message({ data: { ...data, nonce: nonceOf(el) }, source: window });
  expect(shield()).toBeNull();
  message({
    data: { ...data, nonce: nonceOf(el) },
    source: el.contentWindow,
  });
  expect(shield()).not.toBeNull();
});

it("shows only a placeholder with the board name when not live", () => {
  render(<Harness live={false} />);
  expect(frame()).toBeNull();
  const placeholder = document.querySelector("[data-html-placeholder]");
  expect(placeholder?.textContent).toBe("Hero");
});

it("drops an active board that leaves the live set", () => {
  const { rerender } = render(<Harness start />);
  expect(frame()).not.toBeNull();
  rerender(<Harness start live={false} />);
  expect(frame()).toBeNull();
});

const chip = () => document.querySelector("[data-html-shield-chip]");

it("chrome on: the shield has a chip whose text follows selection", () => {
  const ref = render(<Harness chrome selected />);
  expect(shield()?.className).toContain("cursor-grab");
  expect(chip()?.textContent).toBe("Shield on · Double-click to interact");
  ref.unmount();
  render(<Harness chrome />);
  expect(chip()?.textContent).toBe("Shield on");
});

it("chrome on: the chip hides under 140px rendered width or scale 0.35", () => {
  const ref = render(<Harness chrome width={400} scale={0.5} />);
  expect(chip()).not.toBeNull();
  ref.unmount();
  const narrow = render(<Harness chrome width={400} scale={0.3} />);
  expect(chip()).toBeNull();
  narrow.unmount();
  render(<Harness chrome width={200} scale={0.6} />);
  expect(chip()).toBeNull();
});

it("chrome off: no chip and no grab cursor", () => {
  render(<Harness selected />);
  expect(chip()).toBeNull();
  expect(shield()?.className).toBe("absolute inset-0");
  expect(document.querySelector("[data-html-active]")).toBeNull();
});

it("chrome on: data-html-active appears after a double click, off it never does", () => {
  const ref = render(<Harness chrome />);
  expect(document.querySelector("[data-html-active]")).toBeNull();
  fireEvent.doubleClick(shield() as Element);
  expect(document.querySelector("[data-html-active]")).not.toBeNull();
  expect(chip()).toBeNull();
  ref.unmount();
  render(<Harness />);
  fireEvent.doubleClick(shield() as Element);
  expect(document.querySelector("[data-html-active]")).toBeNull();
});

it("chrome on: a non-live board is a virtualized button that hydrates on click", () => {
  const onHydrate = vi.fn();
  render(
    <HtmlArtboardFrame
      id="b1"
      name="Hero"
      file="design/artboards/hero.html"
      height={400}
      imageBase={BASE}
      live={false}
      chrome
      active={false}
      onSelect={vi.fn()}
      onActivate={vi.fn()}
      onDeactivate={vi.fn()}
      onHydrate={onHydrate}
    />,
  );
  const card = screen.getByRole("button", { name: "Show Hero" });
  expect(card).toHaveAttribute("data-html-virtualized");
  expect(card.querySelectorAll(".oa-design-virt-bar")).toHaveLength(3);
  expect(card.textContent).toBe("0 iframe cost · Zoom in or click to hydrate");
  fireEvent.click(card);
  expect(onHydrate).toHaveBeenCalledTimes(1);
  expect(frame()).toBeNull();
});

it("chrome off: a non-live board keeps the plain placeholder", () => {
  render(<Harness live={false} />);
  expect(screen.queryByRole("button", { name: "Show Hero" })).toBeNull();
  expect(document.querySelector("[data-html-virtualized]")).toBeNull();
  expect(document.querySelector("[data-html-placeholder]")?.tagName).toBe(
    "DIV",
  );
});

it("present: no shield, an outside pointerdown does not leave, Escape does", () => {
  const onDeactivate = vi.fn();
  render(
    <HtmlArtboardFrame
      id="b1"
      name="Hero"
      file="design/artboards/hero.html"
      height={400}
      imageBase={BASE}
      live
      active={false}
      present
      onSelect={vi.fn()}
      onActivate={vi.fn()}
      onDeactivate={onDeactivate}
    />,
  );
  expect(shield()).toBeNull();
  expect(frame()).not.toBeNull();
  fireEvent.pointerDown(document.body);
  expect(onDeactivate).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(onDeactivate).toHaveBeenCalledTimes(1);
});

const tap = (el: Element, timeStamp: number, pointerType = "touch") => {
  const event = createEvent.pointerUp(el, {
    pointerType,
    isPrimary: true,
    clientX: 10,
    clientY: 10,
  });
  Object.defineProperty(event, "timeStamp", { value: timeStamp });
  fireEvent(el, event);
};

it("compact: two touch taps within 300ms activate; a slow pair, or a mouse, does not", () => {
  render(<Harness chrome compact />);
  expect(shield()?.textContent).toBe("Tap twice to interact");
  tap(shield() as Element, 100);
  tap(shield() as Element, 500);
  expect(shield()).not.toBeNull();
  tap(shield() as Element, 600);
  expect(shield()).toBeNull();
});

it("compact: mouse pointer releases never activate", () => {
  render(<Harness chrome compact />);
  tap(shield() as Element, 100, "mouse");
  tap(shield() as Element, 200, "mouse");
  expect(shield()).not.toBeNull();
});
