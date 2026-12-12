import { initialDesign } from "@oa/render/design";
import {
  type CommentThread,
  DEFAULT_RUNTIME_FLAGS,
  DESIGN_HTML_ARTBOARDS_FLAG,
  type DesignSource,
  type Me,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { pinNumberOf } from "../src/viewer/comments/model";
import { DesignCanvas } from "../src/viewer/DesignCanvas";
import { installHarness, lastClient, wrapper } from "./harness";

// #4540: artboard-relative pins on Design boards, behind design.html_artboards.

installHarness();

Object.defineProperty(document, "fonts", {
  configurable: true,
  value: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
});

const field = <T,>(value: T) => ({ value, revision: "r1" });
const BOARD = "11111111-1111-4111-8111-111111111111";
const GONE = "33333333-3333-4333-8333-333333333333";
const base = initialDesign("blank");
const native = {
  ...base.native,
  layout: field([
    {
      id: "22222222-2222-4222-8222-222222222222",
      name: "Page 1",
      boards: [
        {
          id: BOARD,
          name: "Checkout",
          device: "desktop" as const,
          kind: "html" as const,
          src: "artboards/checkout.html",
          size: { width: 320, height: 200 },
          position: { x: 0, y: 0 },
          elements: [],
        },
      ],
    },
  ]),
  elements: {},
  html: field({ "artboards/checkout.html": "<p>x</p>" }),
} as unknown as NonNullable<DesignSource["native"]>;

const pinThread = (
  id: string,
  createdAt: string,
  artboardId = BOARD,
  status: "open" | "resolved" = "open",
) =>
  ({
    id,
    createdAt,
    status,
    version: 1,
    anchor: {
      kind: "pin",
      version: 1,
      artboardId,
      x: 0.72,
      y: 0.28,
      contentHash: null,
    },
    comments: [],
  }) as unknown as CommentThread;

const on = { "design.enabled": true, [DESIGN_HTML_ARTBOARDS_FLAG]: true };

const mount = (
  flags: Record<string, boolean>,
  extra: Record<string, unknown> = {},
  canComment = true,
) => {
  lastClient.setQueryData<Me>(qk.me, {
    ...fixtures.me,
    flags: { ...DEFAULT_RUNTIME_FLAGS, ...flags },
  });
  const comments = {
    enabled: true,
    canComment,
    canMention: false,
    guest: false,
    threads: [] as CommentThread[],
    draft: null,
    active: null,
    onPositions: vi.fn(),
    onBoardPin: vi.fn(),
    select: vi.fn(),
    reveal: vi.fn(),
    ...extra,
  };
  const openComments = vi.fn();
  const view = render(
    <DesignCanvas
      artifactId="a1"
      commit={
        {
          status: "idle",
          mode: "current",
          canSubmit: true,
          clearError: vi.fn(),
          undo: vi.fn(),
          submit: vi.fn(),
        } as never
      }
      source={{ ...base, native }}
      native={native}
      selection={{ page: native.layout.value[0]?.id, artboard: BOARD }}
      onSelect={vi.fn()}
      cameras={[{}, vi.fn()] as never}
      shown
      compact={false}
      commentsOpen={false}
      openComments={openComments}
      comments={comments as never}
      version={1}
    />,
    { wrapper },
  );
  return { ...view, comments, openComments };
};

const pinButton = () =>
  document.querySelector<HTMLButtonElement>('[data-design-tool="pin"]');
const target = () =>
  document.querySelector<HTMLButtonElement>(
    `[data-design-pin-target="${BOARD}"]`,
  );

it("the Pin tool places a pin at the clicked fraction of the board", () => {
  const { comments } = mount(on);
  const pin = pinButton();
  expect(pin).not.toBeNull();
  expect(pin?.getAttribute("aria-pressed")).toBe("false");
  expect(target()).toBeNull();
  fireEvent.click(pin as HTMLButtonElement);
  expect(pin?.getAttribute("aria-pressed")).toBe("true");
  expect(
    document
      .querySelector('[data-design-tool="select"]')
      ?.getAttribute("aria-pressed"),
  ).toBe("false");
  const board = target() as HTMLButtonElement;
  expect(board.getAttribute("aria-label")).toBe("Place pin on Checkout");
  board.getBoundingClientRect = () =>
    ({ left: 100, top: 50, width: 320, height: 200 }) as DOMRect;
  fireEvent.click(board, { detail: 1, clientX: 100 + 230.4, clientY: 50 + 56 });
  expect(comments.onBoardPin).toHaveBeenCalledWith({
    artboardId: BOARD,
    x: 0.72,
    y: 0.28,
  });
});

it("a keyboard press on the board places the pin at its centre", () => {
  const { comments } = mount(on);
  fireEvent.click(pinButton() as HTMLButtonElement);
  fireEvent.click(target() as HTMLButtonElement, { detail: 0 });
  expect(comments.onBoardPin).toHaveBeenCalledWith({
    artboardId: BOARD,
    x: 0.5,
    y: 0.5,
  });
});

it("Select and Hand leave the Pin tool", () => {
  mount(on);
  fireEvent.click(pinButton() as HTMLButtonElement);
  expect(target()).not.toBeNull();
  fireEvent.click(
    document.querySelector('[data-design-tool="hand"]') as Element,
  );
  expect(target()).toBeNull();
  expect(pinButton()?.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(pinButton() as HTMLButtonElement);
  fireEvent.click(
    document.querySelector('[data-design-tool="select"]') as Element,
  );
  expect(target()).toBeNull();
});

it("draws numbered dots on their board and opens the thread from one", () => {
  const threads = [
    pinThread("t2", "2026-12-12T10:00:02Z"),
    pinThread("t1", "2026-12-12T10:00:01Z"),
    pinThread("t3", "2026-12-12T10:00:03Z", BOARD, "resolved"),
  ];
  const { comments, openComments } = mount(on, { threads });
  const dots = [...document.querySelectorAll<HTMLElement>("[data-design-pin]")];
  expect(dots.map((d) => d.textContent)).toEqual(["2", "1"]);
  expect(dots[0]?.style.left).toBe("72%");
  expect(dots[0]?.style.top).toBe("28%");
  fireEvent.click(screen.getByRole("button", { name: "Pin #1" }));
  expect(comments.select).toHaveBeenCalledWith("t1");
  expect(comments.reveal).toHaveBeenCalledWith("t1");
  expect(openComments).toHaveBeenCalled();
});

it("draws the pin being composed dimmed and unnumbered", () => {
  mount(on, { draft: { pin: { artboardId: BOARD, x: 0.1, y: 0.9 } } });
  const ghost = document.querySelector<HTMLElement>("[data-design-pin-draft]");
  expect(ghost).not.toBeNull();
  expect(ghost?.textContent).toBe("");
  expect(ghost?.style.left).toBe("10%");
});

it("reports a pin whose board is gone as an orphan", () => {
  const { comments } = mount(on, {
    threads: [
      pinThread("t1", "2026-12-12T10:00:01Z"),
      pinThread("t2", "2026-12-12T10:00:02Z", GONE),
    ],
  });
  const last = comments.onPositions.mock.calls.at(-1)?.[0];
  expect(last).toEqual(
    expect.arrayContaining([
      { id: "t1", top: null, state: "pin" },
      { id: "t2", top: null, state: "orphan" },
    ]),
  );
  expect(document.querySelectorAll("[data-design-pin]")).toHaveLength(1);
});

it("no Pin tool for a viewer who may not comment", () => {
  mount(on, {}, false);
  expect(pinButton()).toBeNull();
});

it("flag off: no Pin tool and no dots (fails closed)", () => {
  mount(
    { "design.enabled": true },
    { threads: [pinThread("t1", "2026-12-12T10:00:01Z")] },
  );
  expect(pinButton()).toBeNull();
  expect(document.querySelector("[data-design-pin]")).toBeNull();
});

it("pin numbers count pins only, by creation order", () => {
  const threads = [
    pinThread("b", "2026-12-12T10:00:02Z"),
    {
      ...pinThread("note", "2026-12-12T10:00:00Z"),
      anchor: { kind: "note" },
    } as CommentThread,
    pinThread("a", "2026-12-12T10:00:01Z"),
  ];
  expect(pinNumberOf(threads, "a")).toBe(1);
  expect(pinNumberOf(threads, "b")).toBe(2);
  expect(pinNumberOf(threads, "note")).toBeUndefined();
});
