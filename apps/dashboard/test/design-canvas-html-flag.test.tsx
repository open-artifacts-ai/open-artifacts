import { initialDesign } from "@oa/render/design";
import {
  DEFAULT_RUNTIME_FLAGS,
  DESIGN_HTML_ARTBOARDS_FLAG,
  type DesignSource,
  type Me,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { DesignCanvas } from "../src/viewer/DesignCanvas";
import { installHarness, lastClient, wrapper } from "./harness";

installHarness();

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

const mount = (
  flags: Record<string, boolean>,
  mode = "read-only",
  artboard = board.id,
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
      source={{ ...base, native }}
      native={native}
      imageBase="https://content.example.test/c/abc/"
      selection={{ page: native.layout.value[0]?.id, artboard }}
      onSelect={vi.fn()}
      cameras={[{}, vi.fn()] as never}
      shown
      compact={false}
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
