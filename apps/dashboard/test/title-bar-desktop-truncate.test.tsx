// #4268: Desktop TitleBar (> 600px, including >= 960px / 1024px / 1280px+)
// stays strictly on a single row with flex-nowrap, shrinking `left` (min-w-0
// flex-1) and truncating long titles with ellipsis while keeping `right`
// (flex-none) on the same row, showing the full title in a tooltip on hover
// (for both editable and read-only titles), and preserving <= 600px mobile
// two-row layout.
import { DEFAULT_RUNTIME_FLAGS, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { PHONE_QUERY, WIDE_QUERY } from "../src/viewer/comments/surfaces";
import { PICTURE_ONLY, usePublisherStage } from "../src/viewer/PublisherLine";
import { BETWEEN, TitleBar } from "../src/viewer/TitleBar";
import { arts, installHarness, lastClient, server, wrapper } from "./harness";

// jsdom has no layout: TitleBar's useBarStage measures text ranges via Range.getBoundingClientRect.
Range.prototype.getBoundingClientRect ??= (() =>
  new DOMRect(0, 0, 0, 0)) as never;

installHarness();

const origMatchMedia = window.matchMedia;

const LONG_TITLE =
  "Quarterly planning notes: calibration study, harness results and the follow-ups nobody owns yet";

function mockViewportWidth(width: number) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => {
    let matches = false;
    if (query === PHONE_QUERY) matches = width <= 600;
    else if (query === "(width < 768px)") matches = width < 768;
    else if (query === BETWEEN) matches = width > 600 && width < 960;
    else if (query === WIDE_QUERY) matches = width >= 960;
    else if (query === PICTURE_ONLY) matches = width < 960;
    else if (query === "(max-width: 599.98px)") matches = width < 600;
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
  }) as typeof window.matchMedia;
}

afterEach(() => {
  window.matchMedia = origMatchMedia;
  vi.restoreAllMocks();
});

function serveLongTitleArtifact({ editable }: { editable: boolean }) {
  const handlers = createHandlers({
    hosted: false,
    seedFolders: true,
  });
  server.use(...handlers);
  const a = arts[0];
  if (!a) throw new Error("expected fixture artifact");
  const enriched = {
    ...a,
    title: LONG_TITLE,
    visibility: "public" as const,
    access: editable ? ("editor" as const) : ("viewer" as const),
    ...(editable
      ? {}
      : {
          can: {
            edit: false,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: false,
            comment: true,
          },
        }),
    folder: {
      id: "FldQ4Launch00001",
      name: "Q4 Launch",
      parentId: null,
    },
  };
  server.use(
    http.get(`*${R.artifact(a.id)}`, () => HttpResponse.json(enriched)),
    http.patch(`*${R.artifact(a.id)}`, async ({ request }) => {
      const body = (await request.json()) as { title?: string };
      return HttpResponse.json({
        ...enriched,
        title: body.title ?? enriched.title,
      });
    }),
  );
  return enriched;
}

function renderTitleBar(artifact: ReturnType<typeof serveLongTitleArtifact>) {
  lastClient.setQueryData(qk.me, {
    ...fixtures.me,
    flags: { ...DEFAULT_RUNTIME_FLAGS },
  });
  const root = createRootRoute({
    component: () => (
      <TitleBar
        artifact={artifact}
        version={artifact.currentVersion}
        explicitVersion={false}
        authed
        onShare={vi.fn()}
        onPrint={vi.fn()}
        versionsOpen={false}
        onVersions={vi.fn()}
      />
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />, { wrapper });
}

describe("TitleBar desktop single-row truncation & tooltip (#4268)", () => {
  for (const width of [1280, 1024] as const) {
    it(`keeps single-row flex-nowrap layout with shrinking left and flex-none right at ${width}px, and shows full-title tooltip for editable title`, async () => {
      mockViewportWidth(width);
      const artifact = serveLongTitleArtifact({ editable: true });

      renderTitleBar(artifact);
      const heading = await screen.findByRole("heading", {
        level: 1,
        name: LONG_TITLE,
      });
      const titleBar = document.querySelector(".oa-vt") as HTMLElement;
      expect(titleBar).not.toBeNull();

      // Bar stays single-row on desktop (> 600px, including >= 960px / 1024px / 1280px).
      expect(titleBar.className).toContain("[@media(width>600px)]:flex-nowrap");
      expect(titleBar.className).not.toContain(
        "[@media(width>600px)_and_(width<960px)]:flex-nowrap",
      );

      // Left shrinks cleanly (`min-w-0` + `[@media(width>600px)]:flex-1`) while
      // right stays `flex-none flex-nowrap` on the same row.
      const left = titleBar.children[0] as HTMLElement;
      const right = titleBar.children[1] as HTMLElement;
      expect(left.className).toContain("min-w-0");
      expect(left.className).toContain("[@media(width>600px)]:flex-1");
      expect(right.className).toContain("flex-nowrap");
      expect(right.className).toContain("[@media(width>600px)]:flex-none");

      // Folder pill, visibility badge, and publisher chip render alongside the title.
      await waitFor(() => {
        expect(
          titleBar.querySelector("[data-viewer-folder-pill]"),
        ).toBeInTheDocument();
        expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();
      });
      expect(titleBar).toHaveTextContent("Anyone with link");

      // Editable title truncates cleanly, has no native title="Rename" shadowing
      // the full-title tooltip, and shows the full title + rename cue on focus/hover.
      expect(heading).toHaveClass("min-w-0", "truncate");
      const btn = heading.querySelector("[data-rename-title]") as HTMLElement;
      expect(btn).not.toBeNull();
      expect(btn).toHaveClass("max-w-full", "truncate");
      expect(btn).not.toHaveAttribute("title");

      act(() => {
        fireEvent.focus(btn);
      });
      const tip = await screen.findByRole("tooltip");
      expect(tip.textContent).toContain(LONG_TITLE);
      expect(tip.textContent).toContain("Click to rename");
      const visibleTip = document.querySelector(
        '[data-slot="tooltip-content"]',
      ) as HTMLElement;
      expect(visibleTip).not.toBeNull();
      expect(visibleTip.textContent).toContain(LONG_TITLE);

      act(() => {
        fireEvent.blur(btn);
      });
    });

    it(`shows full-title tooltip on hover for read-only <h1> at ${width}px without rename cue`, async () => {
      mockViewportWidth(width);
      const artifact = serveLongTitleArtifact({ editable: false });

      renderTitleBar(artifact);
      const heading = await screen.findByRole("heading", {
        level: 1,
        name: LONG_TITLE,
      });
      expect(heading).toHaveClass("min-w-0", "truncate");
      expect(heading.querySelector("[data-rename-title]")).toBeNull();

      act(() => {
        fireEvent.pointerMove(heading);
      });
      // delayDuration={400}: moving across the title does not flash immediately.
      expect(
        document.querySelector('[data-slot="tooltip-content"]'),
      ).toBeNull();
      const tip = await screen.findByRole("tooltip");
      expect(tip.textContent).toBe(LONG_TITLE);
      expect(tip.textContent).not.toContain("Click to rename");
    });
  }

  for (const width of [1280, 390] as const) {
    it(`does not open tooltip when refocusing title button after Escape or Enter in rename at ${width}px, while normal focus still opens it`, async () => {
      mockViewportWidth(width);
      const artifact = serveLongTitleArtifact({ editable: true });

      renderTitleBar(artifact);
      await screen.findByRole("heading", { level: 1, name: LONG_TITLE });

      // Escape returns focus to the title button without opening the tooltip.
      fireEvent.click(
        document.querySelector("[data-rename-title]") as HTMLElement,
      );
      const inputEsc = screen.getByRole<HTMLInputElement>("textbox", {
        name: "Title",
      });
      fireEvent.keyDown(inputEsc, { key: "Escape" });
      expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
      const btnAfterEsc = document.querySelector(
        "[data-rename-title]",
      ) as HTMLElement;
      expect(btnAfterEsc).toHaveFocus();
      expect(
        document.querySelector('[data-slot="tooltip-content"]'),
      ).toBeNull();
      expect(screen.queryByRole("tooltip")).toBeNull();

      // Enter saves and returns focus to the title button without opening the tooltip.
      fireEvent.click(btnAfterEsc);
      const inputEnter = screen.getByRole<HTMLInputElement>("textbox", {
        name: "Title",
      });
      fireEvent.change(inputEnter, {
        target: { value: "Renamed Without Focus Tooltip" },
      });
      fireEvent.keyDown(inputEnter, { key: "Enter" });
      expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
      const btnAfterEnter = document.querySelector(
        "[data-rename-title]",
      ) as HTMLElement;
      expect(btnAfterEnter).toHaveFocus();
      expect(
        document.querySelector('[data-slot="tooltip-content"]'),
      ).toBeNull();
      expect(screen.queryByRole("tooltip")).toBeNull();

      // Subsequent normal keyboard focus still opens the tooltip.
      act(() => {
        fireEvent.blur(btnAfterEnter);
        fireEvent.focus(btnAfterEnter);
      });
      const tip = await screen.findByRole("tooltip");
      expect(
        document.querySelector('[data-slot="tooltip-content"]'),
      ).not.toBeNull();
      expect(tip.textContent).toContain("Click to rename");
    });
  }

  it("preserves <= 600px mobile two-row flex-wrap classes at 390px", async () => {
    mockViewportWidth(390);
    const artifact = serveLongTitleArtifact({ editable: true });

    renderTitleBar(artifact);
    await screen.findByRole("heading", { level: 1, name: LONG_TITLE });

    const titleBar = document.querySelector(".oa-vt") as HTMLElement;
    const left = titleBar.children[0] as HTMLElement;
    const right = titleBar.children[1] as HTMLElement;
    expect(titleBar.className).toContain("flex-wrap");
    expect(left.className).toContain(
      "[@media(max-width:600px)]:flex-[1_1_100%]",
    );
    expect(right.className).toContain(
      "[@media(max-width:600px)]:flex-[1_1_100%]",
    );
  });
});

describe("usePublisherStage single-row truncation behavior (#4268)", () => {
  function StageProbe({
    titleTruncated,
    wrapped,
  }: {
    titleTruncated: boolean;
    wrapped: boolean;
  }) {
    const row = useRef<HTMLDivElement>(null);
    const title = useRef<HTMLDivElement>(null);
    const buttons = useRef<HTMLDivElement>(null);
    const stage = usePublisherStage(
      row,
      title,
      buttons,
      false,
      `${titleTruncated}|${wrapped}`,
    );
    return (
      <div ref={row} data-row="" data-stage={stage}>
        <div ref={title} data-left="">
          <h1>
            <button type="button" data-title-btn="">
              {LONG_TITLE}
            </button>
          </h1>
        </div>
        <div ref={buttons} data-right="" />
      </div>
    );
  }

  it("steps to stage 3 (picture only) and stays there when single-row title stays truncated", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.dataset.titleBtn !== undefined ? 200 : 1000;
      },
    );
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.dataset.titleBtn !== undefined ? 600 : 1000;
      },
    );
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(0);

    const { container } = render(<StageProbe titleTruncated wrapped={false} />);
    expect((container.firstElementChild as HTMLElement).dataset.stage).toBe(
      "3",
    );
  });

  it("still resets to stage 0 if buttons actually wrap onto a second row", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(500);
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(500);
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.dataset.right !== undefined ? 48 : 0;
      },
    );

    const { container } = render(<StageProbe titleTruncated={false} wrapped />);
    expect((container.firstElementChild as HTMLElement).dataset.stage).toBe(
      "0",
    );
  });
});
