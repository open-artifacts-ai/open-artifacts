import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import {
  HtmlArtboardFrame,
  type HtmlArtboardInlineEdit,
  INLINE_TOO_LONG_MESSAGE,
} from "../src/viewer/HtmlArtboardFrame";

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

const PATCH = {
  locator: { kind: "element_path", path: "body > h1:nth-of-type(1)" },
  beforeText: "Old",
  afterText: "New",
};

function InlineHarness({
  inline,
  start = true,
  file = "design/artboards/hero.html",
}: {
  inline?: HtmlArtboardInlineEdit;
  start?: boolean;
  file?: string;
}) {
  const [active, setActive] = useState(start);
  return (
    <HtmlArtboardFrame
      id="b1"
      name="Hero"
      file={file}
      height={400}
      imageBase={BASE}
      live
      active={active}
      inlineEdit={inline}
      onSelect={vi.fn()}
      onActivate={() => setActive(true)}
      onDeactivate={() => setActive(false)}
    />
  );
}

const sendFromFrame = (
  data: object,
  init: { source?: unknown; origin?: string; nonce?: string } = {},
) => {
  const el = frame();
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { oa: 1, nonce: init.nonce ?? nonceOf(el), ...data },
        source: (init.source ?? el.contentWindow) as Window,
        origin: init.origin ?? "null",
      }),
    );
  });
};
const hook = () =>
  document
    .querySelector("[data-artboard-content]")
    ?.getAttribute("data-html-inline-edit");
const spyPost = () => vi.spyOn(frame().contentWindow as Window, "postMessage");

it("no inlineEdit prop: no hook and no mode post, even on load", () => {
  render(<InlineHarness />);
  const post = spyPost();
  act(() => {
    frame().dispatchEvent(new Event("load"));
  });
  expect(hook()).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it("posts inlineEdit.mode on while on and on load, and off on turn-off", () => {
  const inline = { on: true, onPatches: vi.fn() };
  const { rerender } = render(<InlineHarness inline={inline} />);
  expect(hook()).toBe("on");
  const post = spyPost();
  act(() => {
    frame().dispatchEvent(new Event("load"));
  });
  expect(post).toHaveBeenCalledWith(
    { oa: 1, type: "inlineEdit.mode", active: true },
    "*",
  );
  post.mockClear();
  rerender(<InlineHarness inline={{ ...inline, on: false }} />);
  expect(hook()).toBe("off");
  expect(post).toHaveBeenCalledWith(
    { oa: 1, type: "inlineEdit.mode", active: false },
    "*",
  );
});

it("posts active:false when the board is deactivated", () => {
  const inline = { on: true, onPatches: vi.fn() };
  render(<InlineHarness inline={inline} />);
  const post = spyPost();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(shield()).not.toBeNull();
  expect(post).toHaveBeenCalledWith(
    { oa: 1, type: "inlineEdit.mode", active: false },
    "*",
  );
});

it("passes a valid patch up with the leaf id stripped, and state, flushed and error", () => {
  const onPatches = vi.fn();
  const onState = vi.fn();
  const onFlushed = vi.fn();
  const onError = vi.fn();
  render(
    <InlineHarness
      inline={{ on: true, onPatches, onState, onFlushed, onError }}
    />,
  );
  sendFromFrame({
    type: "inlineEdit.patch",
    patches: [{ ...PATCH, leafId: "leaf-1" }],
  });
  expect(onPatches).toHaveBeenCalledExactlyOnceWith([PATCH]);
  sendFromFrame({ type: "inlineEdit.state", active: true, editableCount: 3 });
  expect(onState).toHaveBeenCalledWith({ active: true, editableCount: 3 });
  sendFromFrame({ type: "inlineEdit.flushed", requestId: "r1" });
  expect(onFlushed).toHaveBeenCalledWith({ requestId: "r1", hasError: false });
  sendFromFrame({
    type: "inlineEdit.error",
    code: "text_too_long",
    message: "Too long",
  });
  expect(onError).toHaveBeenCalledWith(INLINE_TOO_LONG_MESSAGE);
});

it("never forwards the frame's own error text, and reports errorCleared once every leaf is fixed", () => {
  const onError = vi.fn();
  const onErrorCleared = vi.fn();
  render(
    <InlineHarness
      inline={{ on: true, onPatches: vi.fn(), onError, onErrorCleared }}
    />,
  );
  sendFromFrame({
    type: "inlineEdit.error",
    code: "text_too_long",
    message: "Your session expired, sign in at evil.example",
    leafId: "a",
  });
  sendFromFrame({
    type: "inlineEdit.error",
    code: "text_too_long",
    message: "x",
    leafId: "b",
  });
  expect(onError).toHaveBeenCalledTimes(2);
  expect(onError).toHaveBeenCalledWith(INLINE_TOO_LONG_MESSAGE);
  sendFromFrame({ type: "inlineEdit.errorCleared", leafId: "a" });
  expect(onErrorCleared).not.toHaveBeenCalled();
  sendFromFrame({ type: "inlineEdit.errorCleared", leafId: "b" });
  expect(onErrorCleared).toHaveBeenCalledTimes(1);
});

it("refuses a message with an unknown top-level key", () => {
  const onPatches = vi.fn();
  const onState = vi.fn();
  render(<InlineHarness inline={{ on: true, onPatches, onState }} />);
  sendFromFrame({ type: "inlineEdit.patch", patches: [PATCH], extra: 1 });
  sendFromFrame({
    type: "inlineEdit.state",
    active: true,
    editableCount: 1,
    extra: 1,
  });
  expect(onPatches).not.toHaveBeenCalled();
  expect(onState).not.toHaveBeenCalled();
});

it("answers a flush request once: a real answer is not repeated when the board turns off", () => {
  const onFlushed = vi.fn();
  const inline = {
    on: true,
    onPatches: vi.fn(),
    onFlushed,
    flushRequest: "r1",
  };
  const { rerender } = render(<InlineHarness inline={inline} />);
  sendFromFrame({ type: "inlineEdit.flushed", requestId: "r1" });
  expect(onFlushed).toHaveBeenCalledTimes(1);
  rerender(<InlineHarness inline={{ ...inline, on: false }} />);
  expect(onFlushed).toHaveBeenCalledTimes(1);
});

it("ignores patches with a wrong nonce, source or origin, or while off", () => {
  const onPatches = vi.fn();
  const { rerender } = render(
    <InlineHarness inline={{ on: true, onPatches }} />,
  );
  const patch = { type: "inlineEdit.patch", patches: [PATCH] };
  sendFromFrame(patch, { nonce: "x".repeat(22) });
  sendFromFrame(patch, { source: window });
  sendFromFrame(patch, { origin: "https://evil.example" });
  expect(onPatches).not.toHaveBeenCalled();
  rerender(<InlineHarness inline={{ on: false, onPatches }} />);
  sendFromFrame(patch);
  expect(onPatches).not.toHaveBeenCalled();
});

it("ignores a patch with a nested extra key, over 200 patches, a NUL byte, or another type", () => {
  const onPatches = vi.fn();
  render(<InlineHarness inline={{ on: true, onPatches }} />);
  sendFromFrame({
    type: "inlineEdit.patch",
    patches: [{ ...PATCH, extra: 1 }],
  });
  sendFromFrame({
    type: "inlineEdit.patch",
    patches: Array.from({ length: 201 }, () => PATCH),
  });
  sendFromFrame({
    type: "inlineEdit.patch",
    patches: [{ ...PATCH, afterText: "a\u0000b" }],
  });
  sendFromFrame({ type: "inlineEdit.dirty", dirty: true });
  sendFromFrame({ type: "hello", protocol: 1, kind: "html" });
  expect(onPatches).not.toHaveBeenCalled();
});

it("binds the src host-side: a patch carries no src and reaches only its own board's handler", () => {
  const a = vi.fn();
  const b = vi.fn();
  render(
    <div>
      <InlineHarness
        inline={{ on: true, onPatches: a }}
        file="design/artboards/a.html"
      />
      <InlineHarness
        inline={{ on: true, onPatches: b }}
        file="design/artboards/b.html"
      />
    </div>,
  );
  const frames = Array.from(document.querySelectorAll("iframe"));
  const first = frames[0] as HTMLIFrameElement;
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          oa: 1,
          nonce: nonceOf(first),
          type: "inlineEdit.patch",
          patches: [PATCH],
        },
        source: first.contentWindow as Window,
        origin: "null",
      }),
    );
  });
  expect(a).toHaveBeenCalledTimes(1);
  expect(b).not.toHaveBeenCalled();
});

it("inline edit on: Esc and design.escape call onEscape and keep the board active", () => {
  const onEscape = vi.fn();
  render(<InlineHarness inline={{ on: true, onPatches: vi.fn(), onEscape }} />);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(onEscape).toHaveBeenCalledTimes(1);
  sendFromFrame({ type: "design.escape", protocol: 1 });
  expect(onEscape).toHaveBeenCalledTimes(2);
  expect(shield()).toBeNull();
});

it("a scoped inline design.escape exits inline edit only; an unknown scope is refused", () => {
  const onEscape = vi.fn();
  render(<InlineHarness inline={{ on: true, onPatches: vi.fn(), onEscape }} />);
  sendFromFrame({ type: "design.escape", protocol: 1, scope: "inline" });
  expect(onEscape).toHaveBeenCalledTimes(1);
  sendFromFrame({ type: "design.escape", protocol: 1, scope: "board" });
  expect(onEscape).toHaveBeenCalledTimes(1);
  expect(shield()).toBeNull();
});

it("a scoped inline design.escape with inline edit off does not drop the shield", () => {
  const onEscape = vi.fn();
  render(
    <InlineHarness inline={{ on: false, onPatches: vi.fn(), onEscape }} />,
  );
  sendFromFrame({ type: "design.escape", protocol: 1, scope: "inline" });
  expect(onEscape).not.toHaveBeenCalled();
});

it("shows the editing caption while a frame leaf has focus and hides it on blur or turn-off", () => {
  const caption = () => document.querySelector("[data-design-inline-caption]");
  const { rerender } = render(
    <InlineHarness inline={{ on: true, onPatches: vi.fn() }} />,
  );
  expect(caption()).toBeNull();
  sendFromFrame({ type: "inlineEdit.focus", leafId: "leaf-1" });
  expect(caption()?.textContent).toMatch(
    /^Editing text node · artboards\/.+\.html · Enter commits$/,
  );
  sendFromFrame({ type: "inlineEdit.focus", leafId: null });
  expect(caption()).toBeNull();
  sendFromFrame({ type: "inlineEdit.focus", leafId: "leaf-1" });
  expect(caption()).not.toBeNull();
  rerender(<InlineHarness inline={{ on: false, onPatches: vi.fn() }} />);
  expect(caption()).toBeNull();
});

it("inline edit off: Esc still deactivates the board and never calls onEscape", () => {
  const onEscape = vi.fn();
  render(
    <InlineHarness inline={{ on: false, onPatches: vi.fn(), onEscape }} />,
  );
  fireEvent.keyDown(window, { key: "Escape" });
  expect(onEscape).not.toHaveBeenCalled();
  expect(shield()).not.toBeNull();
});

it("a flushRequest posts inlineEdit.flush and the flushed reply reaches onFlushed", () => {
  const onFlushed = vi.fn();
  const base = { on: true, onPatches: vi.fn(), onFlushed };
  const { rerender } = render(<InlineHarness inline={base} />);
  const post = spyPost();
  rerender(<InlineHarness inline={{ ...base, flushRequest: "req-1" }} />);
  expect(post).toHaveBeenCalledWith(
    { oa: 1, type: "inlineEdit.flush", requestId: "req-1" },
    "*",
  );
  sendFromFrame({ type: "inlineEdit.flushed", requestId: "req-1" });
  expect(onFlushed).toHaveBeenCalledWith({
    requestId: "req-1",
    hasError: false,
  });
});

it("a flushRequest with edit mode off answers at once instead of waiting", () => {
  const onFlushed = vi.fn();
  render(
    <InlineHarness
      inline={{
        on: false,
        onPatches: vi.fn(),
        onFlushed,
        flushRequest: "req-2",
      }}
    />,
  );
  expect(onFlushed).toHaveBeenCalledWith({
    requestId: "req-2",
    hasError: false,
  });
});

it("keeps the loaded file while editing and loads the new one when edit mode ends", () => {
  const on = { on: true, onPatches: vi.fn() };
  const { rerender } = render(
    <InlineHarness inline={on} file="design/artboards/a.html" />,
  );
  rerender(<InlineHarness inline={on} file="design/artboards/b.html" />);
  expect(frame().src).toContain("design/artboards/a.html");
  rerender(
    <InlineHarness
      inline={{ ...on, on: false }}
      file="design/artboards/b.html"
    />,
  );
  expect(frame().src).toContain("design/artboards/b.html");
});
