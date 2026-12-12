import { initialDesign } from "@oa/render/design";
import {
  DEFAULT_RUNTIME_FLAGS,
  DESIGN_HTML_ARTBOARDS_FLAG,
  type DesignSource,
  type Me,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { DesignCanvas } from "../src/viewer/DesignCanvas";
import { installHarness, lastClient, wrapper } from "./harness";

installHarness();

// CodeMirror needs a real layout engine; a textarea stands in for the buffer.
vi.mock("../src/viewer/source/CodeMirrorEditor", () => ({
  CodeMirrorEditor: ({
    value,
    ariaLabel,
    onChange,
    onSaveShortcut,
  }: {
    value: string;
    ariaLabel: string;
    onChange: (next: string) => void;
    onSaveShortcut?: () => void;
  }) => (
    <textarea
      aria-label={ariaLabel}
      data-test-source=""
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "s") {
          event.preventDefault();
          onSaveShortcut?.();
        }
      }}
    />
  ),
}));

// jsdom has no FontFaceSet; the plain artboard calls addEventListener on it.
Object.defineProperty(document, "fonts", {
  configurable: true,
  value: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
});

const field = <T,>(value: T) => ({ value, revision: "r1" });
const board = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Hero",
  device: "desktop" as const,
  kind: "html" as const,
  src: "artboards/hero.html",
  size: { width: 320, height: 200 },
  position: { x: 0, y: 0 },
  elements: [],
};
const base = initialDesign("blank");
const native = {
  ...base.native,
  layout: field([
    {
      id: "22222222-2222-4222-8222-222222222222",
      name: "Page 1",
      boards: [
        board,
        {
          id: "33333333-3333-4333-8333-333333333333",
          name: "Plain",
          device: "desktop" as const,
          position: { x: 400, y: 0 },
          elements: [],
        },
      ],
    },
  ]),
  elements: {},
  html: field({ "artboards/hero.html": "<p>x</p>" }),
} as unknown as NonNullable<DesignSource["native"]>;

const selectSpy = vi.fn();
const mount = (
  flags: Record<string, boolean>,
  mode = "read-only",
  artboard = board.id,
  value: NonNullable<DesignSource["native"]> = native,
  pinned: boolean | number = false,
  commitOverride: Record<string, unknown> = {},
  compact = false,
) => {
  lastClient.setQueryData<Me>(qk.me, {
    ...fixtures.me,
    flags: { ...DEFAULT_RUNTIME_FLAGS, ...flags },
  });
  const commit = {
    status: "idle",
    mode,
    canSubmit: true,
    clearError: vi.fn(),
    undo: vi.fn(),
    submit: vi.fn(),
    ...commitOverride,
  } as never;
  const comments = {
    enabled: false,
    threads: [],
    onPositions: vi.fn(),
  } as never;
  return render(
    <DesignCanvas
      artifactId="a1"
      commit={commit}
      source={{ ...base, native: value }}
      native={value}
      imageBase="https://content.example.test/c/abc/"
      selection={{ page: value.layout.value[0]?.id, artboard }}
      onSelect={selectSpy}
      cameras={
        [
          pinned
            ? {
                [value.layout.value[0]?.id ?? ""]: {
                  x: 32,
                  y: 48,
                  scale: pinned === true ? 1 : pinned,
                },
              }
            : {},
          vi.fn(),
        ] as never
      }
      shown
      compact={compact}
      commentsOpen={false}
      comments={comments}
      version={1}
    />,
    { wrapper },
  );
};

it("renders a placeholder and no iframe when the html flag is off", () => {
  const { container } = mount({ "design.enabled": true });
  expect(container.querySelector("[data-html-placeholder]")).not.toBeNull();
  expect(container.querySelector("iframe")).toBeNull();
});

it("renders a placeholder and no iframe when only the html flag is on", () => {
  const { container } = mount({ [DESIGN_HTML_ARTBOARDS_FLAG]: true });
  expect(container.querySelector("[data-html-placeholder]")).not.toBeNull();
  expect(container.querySelector("iframe")).toBeNull();
});

it("renders the sandboxed frame when both flags are on", () => {
  const { container } = mount({
    "design.enabled": true,
    [DESIGN_HTML_ARTBOARDS_FLAG]: true,
  });
  expect(container.querySelector("iframe")).not.toBeNull();
  expect(container.querySelector("[data-html-placeholder]")).toBeNull();
});

it.each([
  [board.id, "true"],
  ["33333333-3333-4333-8333-333333333333", undefined],
])(
  "Duplicate Artboard for board %s is disabled: %s",
  async (selected, disabled) => {
    mount(
      { "design.enabled": true, [DESIGN_HTML_ARTBOARDS_FLAG]: true },
      "current",
      selected,
    );
    const trigger = screen.getByRole("button", { name: "Artboard actions" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const item = await screen.findByRole("menuitem", {
      name: /Duplicate Artboard/,
    });
    if (disabled) expect(item).toHaveAttribute("aria-disabled", disabled);
    else expect(item).not.toHaveAttribute("aria-disabled");
  },
);

const withBoards = (html: number, primitive: number) => {
  const htmlBoards = Array.from({ length: html }, (_, i) => ({
    ...board,
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    name: `H${i}`,
    src: `artboards/h${i}.html`,
    position: { x: i * 400, y: 0 },
  }));
  const plain = Array.from({ length: primitive }, (_, i) => ({
    id: `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`,
    name: `P${i}`,
    device: "desktop" as const,
    position: { x: i * 400, y: 600 },
    elements: [],
  }));
  const ref = (i: number) => ({
    file: `design/artboards/${String(i).padStart(64, "a")}.html`,
    bytes: 5,
  });
  return {
    ...native,
    layout: field([
      {
        id: "22222222-2222-4222-8222-222222222222",
        name: "Page 1",
        boards: [...htmlBoards, ...plain],
      },
    ]),
    html: field(Object.fromEntries(htmlBoards.map((b, i) => [b.src, ref(i)]))),
  } as unknown as NonNullable<DesignSource["native"]>;
};
const both = { "design.enabled": true, [DESIGN_HTML_ARTBOARDS_FLAG]: true };

it("frames a referenced file at its content path and a legacy file at its slug path", () => {
  const sha = "b".repeat(64);
  const mixed = {
    ...native,
    html: field({
      "artboards/hero.html": { file: `design/artboards/${sha}.html`, bytes: 5 },
    }),
  } as unknown as NonNullable<DesignSource["native"]>;
  const ref = mount(both, "read-only", board.id, mixed);
  expect(ref.container.querySelector("iframe")?.getAttribute("src")).toContain(
    `/c/abc/design/artboards/${sha}.html`,
  );
  ref.unmount();
  const legacy = mount(both);
  expect(
    legacy.container.querySelector("iframe")?.getAttribute("src"),
  ).toContain("/c/abc/design/artboards/hero.html");
});

it("shows at most 12 live frames on a page of 20 HTML boards", () => {
  const { container } = mount(
    both,
    "read-only",
    "00000000-0000-4000-8000-000000000000",
    withBoards(20, 0),
  );
  expect(container.querySelectorAll("iframe")).toHaveLength(12);
  expect(
    container.querySelectorAll("[data-html-placeholder]").length,
  ).toBeGreaterThan(0);
});

it.each([
  [12, 1, undefined],
  [0, 12, "true"],
  [30, 12, "true"],
])(
  "board limit counts primitive boards only: %i HTML, %i primitive",
  async (html, primitive, disabled) => {
    const value = withBoards(html, primitive);
    const target = value.layout.value[0]?.boards.find((b) => b.kind !== "html");
    mount(both, "current", target?.id, value);
    const trigger = screen.getByRole("button", { name: "Artboard actions" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const item = await screen.findByRole("menuitem", {
      name: /Duplicate Artboard/,
    });
    if (disabled) expect(item).toHaveAttribute("aria-disabled", disabled);
    else expect(item).not.toHaveAttribute("aria-disabled");
  },
);

const HINT = "[data-design-canvas-hint='interactive']";
const secondId = "33333333-3333-4333-8333-333333333333";

it("flag on: the HTML board shows a kind badge and its src, the plain board does not", () => {
  const { container } = mount(both, "read-only", board.id, native, true);
  const badges = container.querySelectorAll("[data-design-board-kind='html']");
  expect(badges).toHaveLength(1);
  expect(badges[0]?.textContent).toBe("HTML · 320×200");
  expect(container.querySelector("[data-design-board-src]")?.textContent).toBe(
    "artboards/hero.html",
  );
  expect(container.querySelector("[data-html-shield-chip]")).not.toBeNull();
});

it("flag on: a narrow HTML board header drops the src path and device preset, keeps the name", () => {
  // 320px board at 65% zoom renders a 208px header.
  const { container } = mount(both, "read-only", board.id, native, 0.65);
  const header = container.querySelector(
    `#board-${board.id} [data-artboard-select]`,
  );
  expect(header?.textContent).toContain("Hero");
  expect(header?.querySelector("[data-design-board-src]")).toBeNull();
  expect(header?.querySelector("[data-design-board-device]")).toBeNull();
  expect(header?.querySelector("[data-design-board-kind]")).not.toBeNull();
  // The plain board's header is not an HTML header: its preset stays.
  expect(
    container.querySelector(`#board-${secondId} [data-design-board-device]`),
  ).not.toBeNull();
});

it("flag on: activating a board shows the hint, dims siblings and Esc clears both", () => {
  const { container } = mount(both);
  expect(container.querySelector(HINT)).toBeNull();
  fireEvent.doubleClick(
    container.querySelector("[data-html-shield]") as Element,
  );
  expect(container.querySelector(HINT)?.textContent).toContain(
    "Interactive: Hero (shield off)",
  );
  expect(container.querySelector("[data-html-active]")).not.toBeNull();
  const dimmed = container.querySelectorAll("[data-html-dimmed]");
  expect(dimmed).toHaveLength(1);
  expect(dimmed[0]?.id).toBe(`board-${secondId}`);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(container.querySelector(HINT)).toBeNull();
  expect(container.querySelector("[data-html-dimmed]")).toBeNull();
});

it("flag off: none of the html chrome hooks exist", () => {
  const { container } = mount({ "design.enabled": true });
  for (const hook of [
    "[data-design-board-kind]",
    "[data-design-board-src]",
    "[data-html-shield-chip]",
    "[data-html-dimmed]",
    "[data-html-active]",
    HINT,
  ])
    expect(container.querySelector(hook)).toBeNull();
});

const VIRT = "[data-html-virtualized]";
const HINT_VIRT = "[data-design-canvas-hint='virtualized']";

it("flag on: 20 HTML boards show virtualized cards, badges and the count hint", () => {
  const { container } = mount(
    both,
    "read-only",
    "00000000-0000-4000-8000-000000000000",
    withBoards(20, 0),
    true,
  );
  const live = container.querySelectorAll("iframe").length;
  expect(live).toBeGreaterThan(0);
  expect(container.querySelectorAll(VIRT)).toHaveLength(20 - live);
  expect(container.querySelector(HINT_VIRT)?.textContent).toBe(
    `Viewport Virtualization: ${live} / 20 live iframes mounted (cap = 12)`,
  );
  const badges = [...container.querySelectorAll("[data-design-board-live]")];
  expect(badges.filter((b) => b.textContent === "Virtualized")).toHaveLength(
    20 - live,
  );
  expect(
    badges.filter((b) => /^Live #\d+$/.test(b.textContent ?? "")),
  ).toHaveLength(live);
  expect(container.querySelector(VIRT)?.textContent).toContain(
    "0 iframe cost · Zoom in or click to hydrate",
  );
});

it("flag on: the fit-all camera on 20 boards shows 12 live and 8 virtualized", () => {
  const { container } = mount(
    both,
    "read-only",
    "00000000-0000-4000-8000-000000000000",
    withBoards(20, 0),
  );
  expect(container.querySelectorAll(VIRT)).toHaveLength(8);
  expect(container.querySelector(HINT_VIRT)?.textContent).toContain("12 / 20");
});

it("flag on: clicking a virtualized card selects that board", () => {
  selectSpy.mockClear();
  const { container } = mount(
    both,
    "read-only",
    "00000000-0000-4000-8000-000000000000",
    withBoards(20, 0),
  );
  const card = container.querySelector(VIRT) as HTMLElement;
  const section = card.closest("section") as HTMLElement;
  fireEvent.click(card);
  expect(selectSpy).toHaveBeenCalledWith(
    expect.objectContaining({ artboard: section.id.replace("board-", "") }),
  );
});

it("flag on: no count hint while 12 or fewer HTML boards exist", () => {
  const { container } = mount(
    both,
    "read-only",
    "00000000-0000-4000-8000-000000000000",
    withBoards(12, 0),
  );
  expect(container.querySelector(HINT_VIRT)).toBeNull();
  expect(container.querySelector(VIRT)).toBeNull();
});

it("flag off: the placeholder is not a button and there is no count hint", () => {
  const { container } = mount(
    { "design.enabled": true },
    "read-only",
    "00000000-0000-4000-8000-000000000000",
    withBoards(20, 0),
  );
  expect(container.querySelector("[data-html-placeholder]")).not.toBeNull();
  for (const hook of [VIRT, HINT_VIRT, "[data-design-board-live]"])
    expect(container.querySelector(hook)).toBeNull();
  expect(container.querySelector("button[data-html-placeholder]")).toBeNull();
});

const PILL = "[data-design-float-pill]";

it("draws the floating pill with Select, Hand and zoom in order when both flags are on", () => {
  const { container } = mount(
    { "design.enabled": true, [DESIGN_HTML_ARTBOARDS_FLAG]: true },
    "current",
  );
  const pill = container.querySelector(PILL) as HTMLElement;
  expect(pill.classList.contains("oa-float-pill")).toBe(true);
  const select = screen.getByRole("button", { name: "Select" });
  const hand = screen.getByRole("button", { name: /Pan Canvas/ });
  const zoom = screen.getByRole("button", { name: /^Canvas zoom/ });
  for (const button of [select, hand, zoom]) {
    expect(pill.contains(button)).toBe(true);
  }
  const order = (a: Node, b: Node) =>
    a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING;
  expect(order(select, hand)).toBeTruthy();
  expect(order(hand, zoom)).toBeTruthy();
  const presentButton = container.querySelector("[data-design-tool='present']");
  expect(presentButton).not.toBeNull();
  expect(order(zoom, presentButton as Node)).toBeTruthy();
  expect(screen.getByRole("group", { name: "Canvas controls" })).toBeTruthy();
});

it("keeps the top-right zoom and the old pill when the html flag is off", () => {
  const { container } = mount({ "design.enabled": true }, "current");
  expect(container.querySelector(PILL)).toBeNull();
  expect(container.querySelector(".oa-float-pill")).toBeNull();
  expect(container.querySelector(".absolute.top-3.right-4")).not.toBeNull();
  expect(container.querySelector("[data-design-tool]")).toBeNull();
  expect(screen.getByRole("button", { name: "Pan Canvas" })).toBeTruthy();
});

const saving = { status: "saving", canSubmit: false };
const html = { "design.enabled": true, [DESIGN_HTML_ARTBOARDS_FLAG]: true };

it("saves silently with the html flag on: no text, a data attribute", () => {
  const { container } = mount(html, "current", board.id, native, false, saving);
  expect(screen.queryByText("Saving Canvas…")).toBeNull();
  expect(
    container
      .querySelector('section[aria-label="Canvas"]')
      ?.hasAttribute("data-design-saving"),
  ).toBe(true);
});

it("shows the Saving Canvas text with the html flag off, and the same data attribute", () => {
  const { container } = mount(
    { "design.enabled": true },
    "current",
    board.id,
    native,
    false,
    saving,
  );
  expect(screen.getByText("Saving Canvas…")).toBeTruthy();
  expect(
    container
      .querySelector('section[aria-label="Canvas"]')
      ?.hasAttribute("data-design-saving"),
  ).toBe(true);
});

it("flag on: a conflict commit renders the error bar in flow above the workspace", () => {
  const clearError = vi.fn();
  const { container } = mount(
    both,
    "current",
    "00000000-0000-4000-8000-000000000000",
    withBoards(2, 0),
    false,
    {
      status: "conflict",
      error: "Save conflict",
      intent: {
        source: "canvas",
        target: { operation: "geometry", page: "p", artboard: "b" },
        command: {},
      },
      errorDetails: { currentVersion: 7 },
      clearError,
    },
  );
  const bar = container.querySelector("[data-design-save-error]");
  expect(bar?.textContent).toContain("v7");
  const workspace = container.querySelector("[data-design-workspace]");
  expect(bar?.parentElement).toBe(workspace?.parentElement);
  expect(bar?.nextElementSibling).toBe(workspace);
  fireEvent.click(
    container.querySelector("[data-design-reload-latest]") as HTMLElement,
  );
  expect(clearError).toHaveBeenCalledWith("canvas");
});

it("flag on: a virtualized card shows only the Virtualized badge", () => {
  const { container } = mount(
    both,
    "read-only",
    "00000000-0000-4000-8000-000000000000",
    withBoards(20, 0),
    true,
  );
  const virtualized = container.querySelectorAll(
    "[data-design-board-live='virtualized']",
  ).length;
  expect(virtualized).toBeGreaterThan(0);
  expect(container.querySelectorAll("[data-design-board-kind]")).toHaveLength(
    20 - virtualized,
  );
  expect(container.querySelectorAll("[data-design-board-src]")).toHaveLength(
    20 - virtualized,
  );
});

it("flag on: the compact virtualization hint is one short line", () => {
  const { container } = mount(
    both,
    "read-only",
    "00000000-0000-4000-8000-000000000000",
    withBoards(20, 0),
    true,
    {},
    true,
  );
  const live = container.querySelectorAll("iframe").length;
  const hint = container.querySelector(HINT_VIRT);
  expect(hint?.hasAttribute("data-compact")).toBe(true);
  expect(hint?.textContent).toBe(`${live} / 20 live iframes (cap 12)`);
});

const STAGE = "[data-design-present-stage]";
const POS = "[data-design-present-position]";
const present = () =>
  fireEvent.click(screen.getByRole("button", { name: /Present/ }));
const stageFrames = () => document.querySelectorAll(`${STAGE} iframe`);

it("present: the stage mounts one frame, the canvas frees its own, and the first board is the selected one", () => {
  const { container } = mount(both);
  expect(container.querySelectorAll("iframe")).toHaveLength(1);
  present();
  const stage = document.querySelector(STAGE);
  expect(stage?.getAttribute("role")).toBe("dialog");
  expect(stage?.getAttribute("aria-label")).toBe("Present");
  expect(stageFrames()).toHaveLength(1);
  expect(container.querySelectorAll("iframe")).toHaveLength(0);
  expect(stage?.querySelector("[data-html-shield]")).toBeNull();
  expect(document.querySelector(POS)?.textContent).toBe("1 / 2");
  expect(
    document.querySelector("[data-design-present-bar]")?.textContent,
  ).toContain("Hero (320×200)");
});

it("present: the arrows, Home and End step and Esc leaves, restoring the canvas frames", () => {
  const { container } = mount(both);
  present();
  fireEvent.click(
    document.querySelector("[data-design-present-next]") as Element,
  );
  expect(document.querySelector(POS)?.textContent).toBe("2 / 2");
  expect(stageFrames()).toHaveLength(0);
  fireEvent.keyDown(document, { key: "ArrowLeft" });
  expect(document.querySelector(POS)?.textContent).toBe("1 / 2");
  fireEvent.keyDown(document, { key: "End" });
  expect(document.querySelector(POS)?.textContent).toBe("2 / 2");
  fireEvent.keyDown(document, { key: "Home" });
  expect(document.querySelector(POS)?.textContent).toBe("1 / 2");
  fireEvent.keyDown(document, { key: "ArrowRight" });
  expect(document.querySelector(POS)?.textContent).toBe("2 / 2");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(document.querySelector(STAGE)).toBeNull();
  expect(container.querySelectorAll("iframe")).toHaveLength(1);
});

it("present: a pointerdown on the bar does not exit, and the frame's Escape does", () => {
  mount(both);
  present();
  fireEvent.pointerDown(
    document.querySelector("[data-design-present-bar]") as Element,
  );
  expect(document.querySelector(STAGE)).not.toBeNull();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(document.querySelector(STAGE)).toBeNull();
});

it("present: no Present button with the html flag off", () => {
  mount({ "design.enabled": true });
  expect(screen.queryByRole("button", { name: /Present/ })).toBeNull();
});

const touchTap = (el: Element, timeStamp: number, x = 5, downX = x) => {
  fireEvent(
    el,
    createEvent.pointerDown(el, {
      pointerType: "touch",
      isPrimary: true,
      clientX: downX,
      clientY: 5,
    }),
  );
  const event = createEvent.pointerUp(el, {
    pointerType: "touch",
    isPrimary: true,
    clientX: x,
    clientY: 5,
  });
  Object.defineProperty(event, "timeStamp", { value: timeStamp });
  fireEvent(el, event);
};

it("phone: one board fits, the stepper moves, tap twice shows the Done bar and Done restores the shield", () => {
  const { container } = mount(
    both,
    "read-only",
    board.id,
    native,
    false,
    {},
    true,
  );
  const stepper = () =>
    container.querySelector("[data-design-stepper]")?.textContent;
  expect(stepper()).toBe("1 / 2");
  expect(
    container.querySelector("[data-design-float-pill]")?.textContent,
  ).toContain("Present");
  expect(screen.queryByRole("button", { name: "Pages and layers" })).toBeNull();
  fireEvent.click(
    container.querySelector("[data-design-step-next]") as HTMLElement,
  );
  expect(stepper()).toBe("2 / 2");
  expect(selectSpy).toHaveBeenLastCalledWith(
    expect.objectContaining({
      artboard: "33333333-3333-4333-8333-333333333333",
    }),
  );
  fireEvent.click(
    container.querySelector("[data-design-step-prev]") as HTMLElement,
  );
  const shield = container.querySelector("[data-html-shield]") as Element;
  expect(shield.textContent).toContain("Tap twice to interact");
  touchTap(shield, 100);
  touchTap(shield, 300);
  expect(container.querySelector("[data-html-shield]")).toBeNull();
  expect(
    container.querySelector("[data-design-done-bar]")?.textContent,
  ).toContain("Interactive · Hero");
  expect(container.querySelector("[data-design-stepper-bar]")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Canvas zoom/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Locate selection" })).toBeNull();
  fireEvent.click(container.querySelector("[data-design-done]") as HTMLElement);
  expect(screen.queryByRole("button", { name: /^Canvas zoom/ })).not.toBeNull();
  expect(container.querySelector("[data-html-shield]")).not.toBeNull();
  expect(container.querySelector("[data-design-done-bar]")).toBeNull();
});

it("phone: a release after finger travel, or a second tap far away, is not a double tap", () => {
  const { container } = mount(
    both,
    "read-only",
    board.id,
    native,
    false,
    {},
    true,
  );
  const shield = container.querySelector("[data-html-shield]") as Element;
  touchTap(shield, 100, 80, 5);
  touchTap(shield, 200, 80);
  expect(container.querySelector("[data-html-shield]")).not.toBeNull();
  touchTap(shield, 300, 5);
  touchTap(shield, 400, 30);
  expect(container.querySelector("[data-html-shield]")).not.toBeNull();
});

it("present: the workspace is inert, Tab stays in the stage, focus returns on exit, Cmd+J does nothing", () => {
  const { container } = mount(both);
  const opener = screen.getByRole("button", { name: /Present/ });
  opener.focus();
  fireEvent.click(opener);
  expect(
    (container.querySelector("[data-design-workspace]") as HTMLElement).closest(
      "[inert]",
    ),
  ).not.toBeNull();
  const next = document.querySelector(
    "[data-design-present-next]",
  ) as HTMLElement;
  next.focus();
  fireEvent.keyDown(document, { key: "Tab" });
  expect(document.querySelector(STAGE)?.contains(document.activeElement)).toBe(
    true,
  );
  fireEvent.keyDown(window, { key: "j", metaKey: true });
  expect(document.querySelector("[data-design-ask-composer]")).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(document.querySelector(STAGE)).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it("present: leaving fullscreen exits", async () => {
  let fullscreen: Element | null = null;
  Object.defineProperty(document, "fullscreenElement", {
    configurable: true,
    get: () => fullscreen,
  });
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
    configurable: true,
    value(this: Element) {
      fullscreen = this;
      return Promise.resolve();
    },
  });
  try {
    mount(both);
    present();
    await act(async () => {});
    expect(document.querySelector(STAGE)).not.toBeNull();
    fullscreen = null;
    fireEvent(document, new Event("fullscreenchange"));
    expect(document.querySelector(STAGE)).toBeNull();
  } finally {
    Reflect.deleteProperty(document, "fullscreenElement");
    Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen");
  }
});

it("phone: a conflict still renders the save error bar", () => {
  const { container } = mount(
    both,
    "current",
    board.id,
    native,
    false,
    {
      status: "conflict",
      error: "Save conflict",
      intent: {
        source: "canvas",
        target: { operation: "geometry", page: "p", artboard: "b" },
        command: {},
      },
      clearError: vi.fn(),
    },
    true,
  );
  expect(container.querySelector("[data-design-save-error]")).not.toBeNull();
});

it("phone with the html flag off: the old pill stays and there is no stepper", () => {
  const { container } = mount(
    { "design.enabled": true },
    "read-only",
    board.id,
    native,
    false,
    {},
    true,
  );
  expect(
    screen.getByRole("button", { name: "Pages and layers" }),
  ).not.toBeNull();
  expect(container.querySelector("[data-design-stepper-bar]")).toBeNull();
  expect(container.querySelector("[data-design-float-pill]")).toBeNull();
});

it("phone with the html flag on: primitive-only pages keep the pill, a page with an HTML board gets the stepper", () => {
  const plainOnly = {
    ...native,
    layout: field([
      {
        id: "22222222-2222-4222-8222-222222222222",
        name: "Page 1",
        boards: [
          {
            id: secondId,
            name: "Plain",
            device: "desktop" as const,
            position: { x: 0, y: 0 },
            elements: [],
          },
        ],
      },
    ]),
  } as unknown as NonNullable<DesignSource["native"]>;
  const first = mount(both, "read-only", secondId, plainOnly, false, {}, true);
  expect(
    screen.getByRole("button", { name: "Pages and layers" }),
  ).not.toBeNull();
  expect(first.container.querySelector("[data-design-stepper-bar]")).toBeNull();
  expect(first.container.querySelector("[data-design-stepper]")).toBeNull();
  first.unmount();
  const { container } = mount(
    both,
    "read-only",
    board.id,
    native,
    false,
    {},
    true,
  );
  expect(container.querySelector("[data-design-stepper]")).not.toBeNull();
});

const TOGGLE = "[data-design-inline-edit-toggle]";
const PATCH = {
  locator: { kind: "element_path", path: "body > h1:nth-of-type(1)" },
  beforeText: "Old",
  afterText: "New",
};
const activate = (container: HTMLElement) =>
  fireEvent.doubleClick(
    container.querySelector("[data-html-shield]") as Element,
  );
const frameEl = () => document.querySelector("iframe") as HTMLIFrameElement;
const fromFrame = (data: object) => {
  const el = frameEl();
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          oa: 1,
          nonce: new URL(el.src).hash.replace("#oa=", ""),
          ...data,
        },
        source: el.contentWindow as Window,
        origin: "null",
      }),
    );
  });
};

it("inline edit: Edit text sits in the Interactive hint and toggles the pill copy", () => {
  const { container } = mount(both, "current");
  activate(container);
  const toggle = container.querySelector(TOGGLE) as HTMLElement;
  expect(toggle.textContent).toBe("Edit text");
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  expect(container.querySelector(HINT)?.textContent).toBe(
    "Interactive: Hero (shield off)Edit textEscto pan canvas",
  );
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  const hint = container.querySelector("[data-design-canvas-hint='inline']");
  expect(hint?.textContent).toBe(
    "Inline edit: Click text to edit (silent auto-save)Edit textEsc",
  );
  expect(
    container
      .querySelector("[data-artboard-content]")
      ?.getAttribute("data-html-inline-edit"),
  ).toBe("on");
  const post = vi.spyOn(frameEl().contentWindow as Window, "postMessage");
  fireEvent.click(toggle);
  const flush = post.mock.calls
    .map(([message]) => message as { type?: string; requestId?: string })
    .find((message) => message.type === "inlineEdit.flush");
  fromFrame({ type: "inlineEdit.flushed", requestId: flush?.requestId });
  expect(container.querySelector(HINT)).not.toBeNull();
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
});

it("inline edit: the toggle is absent when read-only, pinned, or the flag is off", () => {
  for (const [flags, mode] of [
    [both, "read-only"],
    [both, "pinned"],
    [{ "design.enabled": true }, "current"],
  ] as const) {
    const { container, unmount } = mount(flags, mode);
    if (container.querySelector("[data-html-shield]")) activate(container);
    expect(container.querySelector(TOGGLE)).toBeNull();
    expect(container.querySelector("[data-html-inline-edit]")).toBeNull();
    unmount();
  }
});

it("inline edit: the toggle is not hidden by a pointerdown and keeps the board active", () => {
  const { container } = mount(both, "current");
  activate(container);
  fireEvent.pointerDown(container.querySelector(TOGGLE) as Element);
  expect(container.querySelector(HINT)).not.toBeNull();
});

it("inline edit: a patch from the frame submits html.<slug> {patches} silently", () => {
  const submit = vi.fn().mockResolvedValue({ version: 2 });
  const { container } = mount(both, "current", board.id, native, false, {
    submit,
  });
  activate(container);
  fromFrame({ type: "inlineEdit.patch", patches: [PATCH] });
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(container.querySelector(TOGGLE) as Element);
  fromFrame({
    type: "inlineEdit.patch",
    patches: [{ ...PATCH, leafId: "leaf-1" }],
  });
  expect(submit).toHaveBeenCalledTimes(1);
  const intent = submit.mock.calls[0]?.[0];
  expect(intent.command).toEqual({
    baseVersion: 1,
    changes: [
      { field: "html.hero", revision: "r1", value: { patches: [PATCH] } },
    ],
  });
  expect(intent.target).toEqual({
    artboard: board.id,
    operation: "html-inline-text",
  });
  expect(container.querySelector("[data-design-save-error]")).toBeNull();
});

it("inline edit: patches wait while the commit cannot submit", () => {
  const submit = vi.fn().mockResolvedValue({ version: 2 });
  const { container } = mount(both, "current", board.id, native, false, {
    submit,
    canSubmit: false,
  });
  activate(container);
  fireEvent.click(container.querySelector(TOGGLE) as Element);
  fromFrame({ type: "inlineEdit.patch", patches: [PATCH] });
  fromFrame({
    type: "inlineEdit.patch",
    patches: [{ ...PATCH, beforeText: "New", afterText: "Newer" }],
  });
  expect(submit).not.toHaveBeenCalled();
});

it("inline edit: Esc leaves edit mode after the flush, then the next Esc leaves the board", () => {
  const { container } = mount(both, "current");
  activate(container);
  fireEvent.click(container.querySelector(TOGGLE) as Element);
  const post = vi.spyOn(frameEl().contentWindow as Window, "postMessage");
  fireEvent.keyDown(window, { key: "Escape" });
  const flush = post.mock.calls
    .map(([message]) => message as { type?: string; requestId?: string })
    .find((message) => message.type === "inlineEdit.flush");
  expect(flush?.requestId).toBeTruthy();
  // Still editing until the frame answers.
  expect(container.querySelector(TOGGLE)?.getAttribute("aria-pressed")).toBe(
    "true",
  );
  fromFrame({ type: "inlineEdit.flushed", requestId: flush?.requestId });
  expect(container.querySelector(TOGGLE)?.getAttribute("aria-pressed")).toBe(
    "false",
  );
  expect(container.querySelector(HINT)).not.toBeNull();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(container.querySelector(HINT)).toBeNull();
});

it("inline edit: a design.escape from the frame leaves edit mode first", () => {
  const { container } = mount(both, "current");
  activate(container);
  fireEvent.click(container.querySelector(TOGGLE) as Element);
  const post = vi.spyOn(frameEl().contentWindow as Window, "postMessage");
  fromFrame({ type: "design.escape", protocol: 1 });
  const flush = post.mock.calls
    .map(([message]) => message as { type?: string; requestId?: string })
    .find((message) => message.type === "inlineEdit.flush");
  fromFrame({ type: "inlineEdit.flushed", requestId: flush?.requestId });
  expect(container.querySelector(HINT)).not.toBeNull();
  expect(container.querySelector(TOGGLE)?.getAttribute("aria-pressed")).toBe(
    "false",
  );
});

it("inline edit: a 409 names artboards/<slug>.html", () => {
  const { container } = mount(both, "current", board.id, native, false, {
    status: "conflict",
    error: "Version conflict",
    errorDetails: { currentVersion: 5 },
    intent: {
      source: "canvas",
      requestId: "r",
      command: { baseVersion: 1, changes: [] },
      target: { artboard: board.id, operation: "html-inline-text" },
    },
  });
  expect(
    container.querySelector("[data-design-save-error]")?.textContent,
  ).toContain(
    "Another collaborator published v5 while you edited artboards/hero.html.",
  );
});

const SOURCE_BTN = '[data-design-tool="edit-source"]';
const PANE = "[data-design-source-pane]";
const APPLY = "[data-design-source-apply]";
const textarea = () =>
  document.querySelector("[data-test-source]") as HTMLTextAreaElement;
const openSource = async (container: HTMLElement) => {
  fireEvent.click(container.querySelector(SOURCE_BTN) as Element);
  await screen.findByLabelText("Source of artboards/hero.html");
};
const type = (text: string) =>
  fireEvent.change(textarea(), { target: { value: text } });

it("edit source: flag off has no button and no pane", () => {
  const { container } = mount({ "design.enabled": true }, "current");
  expect(container.querySelector(SOURCE_BTN)).toBeNull();
  expect(container.querySelector(PANE)).toBeNull();
});

it("edit source: a primitive-only page has no button, so the pill does not widen", () => {
  const { container } = mount(
    both,
    "current",
    "33333333-3333-4333-8333-000000000000",
    withBoards(0, 2),
  );
  expect(container.querySelector("[data-design-float-pill]")).not.toBeNull();
  expect(container.querySelector(SOURCE_BTN)).toBeNull();
});

it("edit source: a mixed page shows it disabled while a primitive board is selected", () => {
  const { container } = mount(
    both,
    "current",
    "33333333-3333-4333-8333-000000000000",
    withBoards(1, 1),
  );
  const button = container.querySelector(SOURCE_BTN) as HTMLButtonElement;
  expect(button).not.toBeNull();
  expect(button.disabled).toBe(true);
  expect(button.title).toBe("Select an HTML Artboard");
});

it("edit source: the HTML flag alone does not show it either", () => {
  const { container } = mount(
    { [DESIGN_HTML_ARTBOARDS_FLAG]: true },
    "current",
  );
  expect(container.querySelector(SOURCE_BTN)).toBeNull();
});

it("edit source: read-only shows no button", () => {
  const { container } = mount(both, "read-only");
  expect(container.querySelector(SOURCE_BTN)).toBeNull();
});

it("edit source: disabled with a plain board selected, enabled with an HTML board", () => {
  const plain = mount(both, "current", secondId);
  const off = plain.container.querySelector(SOURCE_BTN) as HTMLButtonElement;
  expect(off.disabled).toBe(true);
  expect(off.title).toBe("Select an HTML Artboard");
  plain.unmount();
  const html = mount(both, "current");
  expect(
    (html.container.querySelector(SOURCE_BTN) as HTMLButtonElement).disabled,
  ).toBe(false);
});

it("edit source: opens the pane with the file name and Saves as v2, and Close leaves", async () => {
  const { container } = mount(both, "current");
  await openSource(container);
  expect(
    container.querySelector("[data-design-source-file]")?.textContent,
  ).toBe("artboards/hero.html");
  expect(container.querySelector(PANE)?.textContent).toContain("Saves as v2");
  expect(
    container.querySelector(SOURCE_BTN)?.getAttribute("aria-pressed"),
  ).toBe("true");
  await screen.findByDisplayValue("<p>x</p>");
  fireEvent.click(
    container.querySelector("[data-design-source-close]") as Element,
  );
  expect(container.querySelector(PANE)).toBeNull();
});

it("edit source: Apply is disabled until dirty, then submits html.<slug> with the revision and text", async () => {
  const submit = vi.fn().mockResolvedValue({ version: 2 });
  const { container } = mount(both, "current", board.id, native, false, {
    submit,
  });
  await openSource(container);
  await screen.findByDisplayValue("<p>x</p>");
  const apply = container.querySelector(APPLY) as HTMLButtonElement;
  expect(apply.disabled).toBe(true);
  type("<p>y</p>");
  expect(apply.disabled).toBe(false);
  fireEvent.click(apply);
  expect(submit).toHaveBeenCalledTimes(1);
  const intent = submit.mock.calls[0]?.[0];
  expect(intent.command).toEqual({
    baseVersion: 1,
    changes: [{ field: "html.hero", revision: "r1", value: "<p>y</p>" }],
  });
  expect(intent.target).toEqual({
    artboard: board.id,
    operation: "html-source",
  });
  await vi.waitFor(() => expect(apply.disabled).toBe(true));
});

it("edit source: Ctrl+S applies", async () => {
  const submit = vi.fn().mockResolvedValue({ version: 2 });
  const { container } = mount(both, "current", board.id, native, false, {
    submit,
  });
  await openSource(container);
  await screen.findByDisplayValue("<p>x</p>");
  type("<p>z</p>");
  fireEvent.keyDown(textarea(), { key: "s", ctrlKey: true });
  expect(submit).toHaveBeenCalledTimes(1);
});

it("edit source: a file over the cap disables Apply and says why", async () => {
  const submit = vi.fn();
  const { container } = mount(both, "current", board.id, native, false, {
    submit,
  });
  await openSource(container);
  await screen.findByDisplayValue("<p>x</p>");
  type("a".repeat(128 * 1024 + 1));
  expect((container.querySelector(APPLY) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(
    container.querySelector("[data-design-source-limit]")?.textContent,
  ).toContain("at most 131,072 bytes");
  expect(submit).not.toHaveBeenCalled();
});

it("edit source: Escape closes a clean pane, and asks first when dirty", async () => {
  const { container } = mount(both, "current");
  await openSource(container);
  await screen.findByDisplayValue("<p>x</p>");
  type("<p>edited</p>");
  fireEvent.keyDown(textarea(), { key: "Escape" });
  expect(container.querySelector(PANE)).not.toBeNull();
  expect(
    container.querySelector("[data-design-source-confirm]")?.textContent,
  ).toContain("Discard your unsaved changes to artboards/hero.html?");
  fireEvent.click(
    container.querySelector("[data-design-source-keep]") as Element,
  );
  expect(container.querySelector("[data-design-source-confirm]")).toBeNull();
  fireEvent.keyDown(textarea(), { key: "Escape" });
  fireEvent.click(
    container.querySelector("[data-design-source-discard]") as Element,
  );
  expect(container.querySelector(PANE)).toBeNull();

  await openSource(container);
  await screen.findByDisplayValue("<p>x</p>");
  fireEvent.keyDown(textarea(), { key: "Escape" });
  expect(container.querySelector(PANE)).toBeNull();
});

it("edit source: a 409 names artboards/<slug>.html and offers no Retry (a stale save is never resent)", () => {
  const { container } = mount(both, "current", board.id, native, false, {
    status: "conflict",
    error: "Version conflict",
    errorDetails: { currentVersion: 5 },
    intent: {
      source: "canvas",
      requestId: "r",
      command: { baseVersion: 1, changes: [] },
      target: { artboard: board.id, operation: "html-source" },
    },
  });
  const bar = container.querySelector("[data-design-save-error]");
  expect(bar?.textContent).toContain(
    "Another collaborator published v5 while you edited artboards/hero.html.",
  );
  expect(bar?.textContent).not.toContain("Retry");
});

it("edit source: a stored file is read as raw bytes from the version file route, never the content origin", async () => {
  const sha = "c".repeat(64);
  const stored = {
    ...native,
    html: field({
      "artboards/hero.html": { file: `design/artboards/${sha}.html`, bytes: 9 },
    }),
  } as unknown as NonNullable<DesignSource["native"]>;
  const fetchSpy = vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(new TextEncoder().encode("<h1>é</h1>")),
  );
  vi.stubGlobal("fetch", fetchSpy);
  try {
    const { container } = mount(both, "current", board.id, stored);
    await openSource(container);
    await screen.findByDisplayValue("<h1>é</h1>");
    const urls = fetchSpy.mock.calls.map(([url]) => String(url));
    expect(urls).toContain(
      `/api/v1/artifacts/a1/versions/1/files/design/artboards/${sha}.html`,
    );
    expect(urls.some((url) => url.includes("content.example.test"))).toBe(
      false,
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("edit source: the toolbar button asks before it closes a dirty pane", async () => {
  const { container } = mount(both, "current");
  await openSource(container);
  await screen.findByDisplayValue("<p>x</p>");
  type("<p>edited</p>");
  fireEvent.click(container.querySelector(SOURCE_BTN) as Element);
  expect(container.querySelector(PANE)).not.toBeNull();
  expect(
    container.querySelector("[data-design-source-confirm]"),
  ).not.toBeNull();
  expect(textarea().value).toBe("<p>edited</p>");
  fireEvent.click(
    container.querySelector("[data-design-source-discard]") as Element,
  );
  expect(container.querySelector(PANE)).toBeNull();
});

it("edit source: Present asks before it drops a dirty pane", async () => {
  const { container } = mount(both, "current");
  await openSource(container);
  await screen.findByDisplayValue("<p>x</p>");
  type("<p>edited</p>");
  present();
  expect(document.querySelector(STAGE)).toBeNull();
  expect(
    container.querySelector("[data-design-source-confirm]"),
  ).not.toBeNull();
});

it("inline edit: Present flushes the frame first and only then presents", () => {
  const submit = vi.fn().mockResolvedValue({ version: 2 });
  const { container } = mount(both, "current", board.id, native, false, {
    submit,
  });
  activate(container);
  fireEvent.click(container.querySelector(TOGGLE) as Element);
  const post = vi.spyOn(frameEl().contentWindow as Window, "postMessage");
  present();
  expect(document.querySelector(STAGE)).toBeNull();
  const flush = post.mock.calls
    .map(([message]) => message as { type?: string; requestId?: string })
    .find((message) => message.type === "inlineEdit.flush");
  expect(flush?.requestId).toBeTruthy();
  fromFrame({ type: "inlineEdit.patch", patches: [PATCH] });
  fromFrame({ type: "inlineEdit.flushed", requestId: flush?.requestId });
  expect(document.querySelector(STAGE)).not.toBeNull();
  // The last keystrokes were not lost: they reached the save queue.
  expect(submit).toHaveBeenCalledTimes(1);
});

it("edit source: while inline edit is active it flushes and exits first, then opens the pane", async () => {
  const submit = vi.fn().mockResolvedValue({ version: 2 });
  const { container } = mount(both, "current", board.id, native, false, {
    submit,
  });
  activate(container);
  fireEvent.click(container.querySelector(TOGGLE) as Element);
  const post = vi.spyOn(frameEl().contentWindow as Window, "postMessage");
  fireEvent.click(container.querySelector(SOURCE_BTN) as Element);
  expect(container.querySelector(PANE)).toBeNull();
  const flush = post.mock.calls
    .map(([message]) => message as { type?: string; requestId?: string })
    .find((message) => message.type === "inlineEdit.flush");
  expect(flush?.requestId).toBeTruthy();
  fromFrame({ type: "inlineEdit.patch", patches: [PATCH] });
  fromFrame({ type: "inlineEdit.flushed", requestId: flush?.requestId });
  await screen.findByLabelText("Source of artboards/hero.html");
  expect(container.querySelector(PANE)).not.toBeNull();
  expect(
    container
      .querySelector("[data-artboard-content]")
      ?.getAttribute("data-html-inline-edit"),
  ).not.toBe("on");
  expect(submit).toHaveBeenCalledTimes(1);
});
