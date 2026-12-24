// #4250: TitleBar inline title rename drops truncate on <h1>, sizes <Input>
// responsively with a 180px floor, collapses secondary inline pills cleanly
// across width < 768px (matching Tailwind v4 max-[768px]), and keeps
// editing state in sync under React StrictMode for newly created docs.
import { DEFAULT_RUNTIME_FLAGS, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { PHONE_QUERY, WIDE_QUERY } from "../src/viewer/comments/surfaces";
import { PICTURE_ONLY } from "../src/viewer/PublisherLine";
import { BETWEEN, COMPACT_EDIT_QUERY, TitleBar } from "../src/viewer/TitleBar";
import { arts, installHarness, lastClient, server, wrapper } from "./harness";

// jsdom has no layout: TitleBar's useBarStage measures text ranges via Range.getBoundingClientRect.
Range.prototype.getBoundingClientRect ??= (() =>
  new DOMRect(0, 0, 0, 0)) as never;

installHarness();

const origMatchMedia = window.matchMedia;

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
});

function serveEditableArtifactWithPills() {
  const handlers = createHandlers({
    hosted: false,
    seedFolders: true,
  });
  server.use(...handlers);
  const a = arts[0];
  if (!a) throw new Error("expected fixture artifact");
  const patched: unknown[] = [];
  const enriched = {
    ...a,
    access: "editor" as const,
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
      patched.push(body);
      return HttpResponse.json({
        ...enriched,
        title: body.title ?? enriched.title,
      });
    }),
  );
  return { artifact: enriched, patched };
}

function renderTitleBar(
  artifact: ReturnType<typeof serveEditableArtifactWithPills>["artifact"],
) {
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

describe("TitleBar mobile inline title rename (#4250)", () => {
  it("removes truncate from <h1>, sizes <Input> responsively, and collapses/restores mobile pills on Escape, Enter, and blur", async () => {
    mockViewportWidth(390);
    const { artifact, patched } = serveEditableArtifactWithPills();

    renderTitleBar(artifact);
    await waitFor(() =>
      expect(document.querySelector("[data-rename-title]")).not.toBeNull(),
    );

    const titleBar = document.querySelector(".oa-vt") as HTMLElement;
    expect(titleBar).not.toBeNull();

    // Before editing: <h1> truncates and all secondary pills are visible.
    const h1Before = titleBar.querySelector("h1") as HTMLElement;
    expect(h1Before).toHaveClass("truncate");
    await waitFor(() => {
      expect(
        titleBar.querySelector("[data-viewer-folder-pill]"),
      ).toBeInTheDocument();
      expect(
        titleBar.querySelector("[data-chip-opens-sheet]"),
      ).toBeInTheDocument();
      expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
      expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();
    });

    // Enter editing mode: <h1> drops truncate and keeps min-w-[180px] flex-1 max-w-[480px];
    // <Input> uses responsive w-full max-w-[480px] min-w-0; secondary pills hide.
    fireEvent.click(
      document.querySelector("[data-rename-title]") as HTMLElement,
    );
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    const h1Editing = titleBar.querySelector("h1") as HTMLElement;
    expect(h1Editing).not.toHaveClass("truncate");
    expect(h1Editing).toHaveClass("min-w-[180px]", "flex-1", "max-w-[480px]");
    expect(input).toHaveClass(
      "oa-vt-input",
      "w-full",
      "max-w-[480px]",
      "min-w-0",
    );
    expect(input.className).not.toContain("60vw");

    const left = titleBar.querySelector("[data-editing-title]") as HTMLElement;
    expect(left).toBeInTheDocument();
    expect(left).toHaveClass(
      "max-[768px]:flex-[1_1_100%]",
      "min-[768px]:flex-1",
    );
    expect(left.className).not.toContain("[@media(width>600px)]:flex-1");
    expect(titleBar.querySelector("[data-back]")).toBeInTheDocument();
    expect(titleBar.querySelector("[data-viewer-folder-pill]")).toBeNull();
    expect(titleBar.querySelector("[data-chip-opens-sheet]")).toBeNull();
    expect(titleBar.querySelector("[data-access-label]")).toBeNull();
    expect(titleBar.querySelector("[data-publisher]")).toBeNull();

    // Escape restores secondary pills and truncate immediately without popping the title tooltip.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(document.querySelector("[data-rename-title]")).toHaveFocus();
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
    expect(titleBar.querySelector("h1")).toHaveClass("truncate");
    expect(
      titleBar.querySelector("[data-viewer-folder-pill]"),
    ).toBeInTheDocument();
    expect(
      titleBar.querySelector("[data-chip-opens-sheet]"),
    ).toBeInTheDocument();
    expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
    expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();

    // Blur restores secondary pills immediately.
    fireEvent.click(
      document.querySelector("[data-rename-title]") as HTMLElement,
    );
    const inputBlur = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    expect(titleBar.querySelector("[data-viewer-folder-pill]")).toBeNull();
    fireEvent.blur(inputBlur);
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(
      titleBar.querySelector("[data-viewer-folder-pill]"),
    ).toBeInTheDocument();
    expect(
      titleBar.querySelector("[data-chip-opens-sheet]"),
    ).toBeInTheDocument();
    expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
    expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();

    // Enter saves and restores secondary pills immediately without popping the title tooltip.
    fireEvent.click(
      document.querySelector("[data-rename-title]") as HTMLElement,
    );
    const inputEnter = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    expect(titleBar.querySelector("[data-viewer-folder-pill]")).toBeNull();
    fireEvent.change(inputEnter, { target: { value: "Mobile Renamed Title" } });
    fireEvent.keyDown(inputEnter, { key: "Enter" });
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(document.querySelector("[data-rename-title]")).toHaveFocus();
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
    expect(
      titleBar.querySelector("[data-viewer-folder-pill]"),
    ).toBeInTheDocument();
    expect(
      titleBar.querySelector("[data-chip-opens-sheet]"),
    ).toBeInTheDocument();
    expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
    expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();
    await waitFor(() =>
      expect(patched).toEqual([{ title: "Mobile Renamed Title" }]),
    );
  });

  it("matches Tailwind v4 max-[768px] with the exact (width < 768px) media query", () => {
    expect(COMPACT_EDIT_QUERY).toBe("(width < 768px)");
  });

  for (const width of [600, 601, 680, 767, 767.2] as const) {
    it(`collapses secondary pills and allows wrapping cleanly while editing at ${width}px (< 768px breakpoint)`, async () => {
      mockViewportWidth(width);
      const { artifact } = serveEditableArtifactWithPills();

      renderTitleBar(artifact);
      await waitFor(() =>
        expect(document.querySelector("[data-rename-title]")).not.toBeNull(),
      );

      const titleBar = document.querySelector(".oa-vt") as HTMLElement;
      await waitFor(() => {
        expect(
          titleBar.querySelector("[data-viewer-folder-pill]"),
        ).toBeInTheDocument();
        expect(
          titleBar.querySelector("[data-access-label]"),
        ).toBeInTheDocument();
        expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();
      });

      fireEvent.click(
        document.querySelector("[data-rename-title]") as HTMLElement,
      );
      const input = screen.getByRole<HTMLInputElement>("textbox", {
        name: "Title",
      });
      expect(input).toBeInTheDocument();
      expect(titleBar.className).not.toContain("flex-nowrap");
      expect(titleBar.querySelector("[data-viewer-folder-pill]")).toBeNull();
      expect(titleBar.querySelector("[data-access-label]")).toBeNull();
      expect(titleBar.querySelector("[data-publisher]")).toBeNull();

      fireEvent.keyDown(input, { key: "Escape" });
      expect(
        titleBar.querySelector("[data-viewer-folder-pill]"),
      ).toBeInTheDocument();
      expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
      expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();
    });
  }

  for (const width of [768, 1280] as const) {
    it(`keeps secondary pills visible at ${width}px (>= 768px) while keeping 180px floor on <h1>`, async () => {
      mockViewportWidth(width);
      const { artifact } = serveEditableArtifactWithPills();

      renderTitleBar(artifact);
      await waitFor(() =>
        expect(document.querySelector("[data-rename-title]")).not.toBeNull(),
      );

      const titleBar = document.querySelector(".oa-vt") as HTMLElement;
      await waitFor(() => {
        expect(
          titleBar.querySelector("[data-viewer-folder-pill]"),
        ).toBeInTheDocument();
        expect(
          titleBar.querySelector("[data-access-label]"),
        ).toBeInTheDocument();
        expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();
      });

      fireEvent.click(
        document.querySelector("[data-rename-title]") as HTMLElement,
      );
      const input = screen.getByRole<HTMLInputElement>("textbox", {
        name: "Title",
      });
      const h1 = titleBar.querySelector("h1") as HTMLElement;
      expect(h1).not.toHaveClass("truncate");
      expect(h1).toHaveClass("min-w-[180px]", "flex-1", "max-w-[480px]");
      expect(input).toHaveClass(
        "oa-vt-input",
        "w-full",
        "max-w-[480px]",
        "min-w-0",
      );

      // Secondary pills remain visible at >= 768px.
      expect(
        titleBar.querySelector("[data-viewer-folder-pill]"),
      ).toBeInTheDocument();
      expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
      expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();
    });
  }

  it("under React StrictMode, a newly created doc starting in freshTitle editing mode at 390px immediately collapses secondary pills", async () => {
    mockViewportWidth(390);
    const { artifact } = serveEditableArtifactWithPills();
    lastClient.setQueryData(qk.me, {
      ...fixtures.me,
      flags: { ...DEFAULT_RUNTIME_FLAGS },
    });

    function StrictHarness() {
      const [readOnly, setReadOnly] = useState(false);
      return (
        <>
          <button
            type="button"
            data-toggle-ro=""
            onClick={() => setReadOnly((v) => !v)}
          >
            Toggle RO
          </button>
          <TitleBar
            artifact={artifact}
            version={artifact.currentVersion}
            explicitVersion={false}
            authed
            freshTitle
            titleReadOnly={readOnly}
            onShare={vi.fn()}
            onPrint={vi.fn()}
            versionsOpen={false}
            onVersions={vi.fn()}
          />
        </>
      );
    }

    const root = createRootRoute({ component: StrictHarness });
    const router = createRouter({
      routeTree: root,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });

    render(
      <StrictMode>
        <RouterProvider router={router} />
      </StrictMode>,
      { wrapper },
    );

    // Input opens immediately under StrictMode without cleanup clobbering parent editing state.
    const input = await screen.findByRole<HTMLInputElement>("textbox", {
      name: "Title",
    });
    const titleBar = document.querySelector(".oa-vt") as HTMLElement;
    expect(titleBar.querySelector("[data-editing-title]")).toBeInTheDocument();
    expect(input).toHaveFocus();

    // Secondary pills remain collapsed under StrictMode while editing.
    expect(titleBar.querySelector("[data-viewer-folder-pill]")).toBeNull();
    expect(titleBar.querySelector("[data-chip-opens-sheet]")).toBeNull();
    expect(titleBar.querySelector("[data-access-label]")).toBeNull();
    expect(titleBar.querySelector("[data-publisher]")).toBeNull();

    // If titleReadOnly flips on while editing, editing exits cleanly and does not auto-reopen.
    fireEvent.click(document.querySelector("[data-toggle-ro]") as HTMLElement);
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(titleBar.querySelector("[data-editing-title]")).toBeNull();
    await waitFor(() => {
      expect(
        titleBar.querySelector("[data-viewer-folder-pill]"),
      ).toBeInTheDocument();
      expect(titleBar.querySelector("[data-access-label]")).toBeInTheDocument();
      expect(titleBar.querySelector("[data-publisher]")).toBeInTheDocument();
    });

    // Re-enabling edit access returns the Rename button instead of reopening the input.
    fireEvent.click(document.querySelector("[data-toggle-ro]") as HTMLElement);
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(titleBar.querySelector("[data-rename-title]")).toBeInTheDocument();
  });
});
