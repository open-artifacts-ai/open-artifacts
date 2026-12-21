import {
  DEFAULT_RUNTIME_FLAGS,
  DESIGN_SOURCE,
  DESIGN_SURFACE_CSS,
  designPath,
  type Me,
  R,
  type VersionInfo,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { Tabs } from "@oa/ui/shadcn";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { LibraryToolbarV2 } from "../src/library/LibraryHeaderV2";
import { ArtboardContent } from "../src/viewer/ArtboardContent";
import { DesignLayers } from "../src/viewer/DesignLayers";
import { Diff } from "../src/viewer/Diff";
import { calls, installHarness, lastClient, server, wrapper } from "./harness";

installHarness();

it.each([false, true])(
  "shows the Design filter only with the runtime flag enabled: %s",
  async (enabled) => {
    lastClient.setQueryData<Me>(qk.me, {
      ...fixtures.me,
      flags: { ...DEFAULT_RUNTIME_FLAGS, "design.enabled": enabled },
    });
    render(
      <Tabs value="all">
        <LibraryToolbarV2
          pendingShares={0}
          authedMember
          inSpace={false}
          multiMember={false}
          format={undefined}
          audience={undefined}
          agent={undefined}
          via={undefined}
          asks={undefined}
          sort="updated"
          view="grid"
          agentCatalog={[]}
          onFormat={vi.fn()}
          onAudience={vi.fn()}
          onAgent={vi.fn()}
          onAsks={vi.fn()}
          onClearAll={vi.fn()}
          onSort={vi.fn()}
          onView={vi.fn()}
        />
      </Tabs>,
      { wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: /^Filter/ }));
    expect(await screen.findByRole("button", { name: "HTML" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Design" }) !== null).toBe(
      enabled,
    );
  },
);

it("keeps a failed layer removal open and allows its normal retry", async () => {
  const layer = {
    id: "00000000-0000-4000-8000-000000000003",
    kind: "text" as const,
  };
  const remove = vi
    .fn<() => Promise<boolean>>()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  function Layers() {
    const [confirm, setConfirm] = useState(true);
    return (
      <DesignLayers
        board={{
          id: "00000000-0000-4000-8000-000000000002",
          name: "Board",
          device: "mobile",
          elements: [layer],
        }}
        labelOf={() => "Message"}
        selected={layer}
        selectedIds={[layer.id]}
        select={vi.fn()}
        remove={remove}
        confirm={confirm}
        setConfirm={setConfirm}
        restoreKeyboardFocus={() => false}
      />
    );
  }
  render(<Layers />);
  fireEvent.click(screen.getByRole("button", { name: "Remove layers" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Remove layers" })).toBeEnabled(),
  );
  expect(remove).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Remove layers" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(remove).toHaveBeenCalledTimes(2);
});

it("gates Design diff picker and snapshot fetches behind design.enabled", async () => {
  const id = "designDiff123456";
  const designArtifact = {
    ...fixtures.artifacts[0],
    id,
    title: "Flagged Design",
    format: "design" as const,
    currentVersion: 2,
  };
  const makeVersion = (version: number): VersionInfo => ({
    version,
    message: `v${version}`,
    agent: null,
    createdBy: fixtures.me.user,
    createdAt: "2026-12-09T00:00:00.000Z",
    entry: DESIGN_SOURCE,
    files: [
      {
        path: DESIGN_SOURCE,
        size: 16,
        contentType: "application/json",
      },
    ],
    language: null,
    textIndexed: true,
    format: "design",
    contentHash: null,
  });

  const designCalls = calls("GET");
  server.use(
    http.get(`*${R.artifact(id)}`, () => HttpResponse.json(designArtifact)),
    http.get(`*${R.versions(id)}`, () =>
      HttpResponse.json([makeVersion(2), makeVersion(1)]),
    ),
    http.get(`*${R.versionFile(id, 1, DESIGN_SOURCE)}`, () =>
      HttpResponse.text('{"v":1}'),
    ),
    http.get(`*${R.versionFile(id, 2, DESIGN_SOURCE)}`, () =>
      HttpResponse.text('{"v":2}'),
    ),
    http.get(`*${designPath(id)}`, () =>
      HttpResponse.json({ error: { code: "not_found" } }, { status: 404 }),
    ),
  );

  lastClient.setQueryData<Me>(qk.me, {
    ...fixtures.me,
    flags: { ...DEFAULT_RUNTIME_FLAGS, "design.enabled": false },
  });

  render(<Diff id={id} from={1} to={2} />, { wrapper });

  expect(
    await screen.findByRole("heading", { name: "Compare v1 → v2" }),
  ).toBeInTheDocument();
  await waitFor(() => expect(screen.getByText('{"v":2}')).toBeInTheDocument());
  // Flag OFF must never request /design snapshots or show Design diff UI.
  expect(designCalls.filter((c) => c.path === designPath(id))).toHaveLength(0);
  expect(screen.queryByRole("tab", { name: "Preview" })).toBeNull();
  expect(screen.queryByLabelText("From version")).toBeNull();
});

it("loads saved Design images from the same-origin versionFile route and marks transparent surfaces for theme contrast", () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  if (!document.fonts) {
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });
  }
  try {
    const imagePath = `design/assets/${"a".repeat(64)}.webp`;
    const boardId = "00000000-0000-4000-8000-000000000010";
    const imageId = "00000000-0000-4000-8000-000000000011";
    const headingId = "00000000-0000-4000-8000-000000000012";
    const { container, rerender, unmount } = render(
      <ArtboardContent
        artifactId="art_design_img"
        imageVersion={4}
        version={1}
        imageBase="https://content.example.test/s/token/__view"
        artboard={{
          id: boardId,
          name: "Transparent Board",
          device: "desktop",
          background: "transparent",
          elements: [
            { id: headingId, kind: "heading" },
            { id: imageId, kind: "image" },
          ],
        }}
        height={432}
        elements={{
          [headingId]: { revision: "r1", value: "Readable Heading" },
          [imageId]: { revision: "r2", value: "Saved Photo" },
        }}
        appearance={{
          [imageId]: { revision: "r3", value: { image: imagePath } },
        }}
        onSelect={vi.fn()}
      />,
    );

    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe(
      R.versionFile("art_design_img", 4, imagePath),
    );
    expect(img?.getAttribute("src")).not.toContain("content.example.test");

    const surface = container.querySelector("[data-design-surface]");
    expect(surface?.getAttribute("data-design-surface")).toBe("transparent");
    expect(DESIGN_SURFACE_CSS).toContain(
      '[data-design-surface="transparent"][data-design-surface="transparent"]',
    );
    expect(DESIGN_SURFACE_CSS).toContain("color: var(--oa-text, #15181c);");

    // Explicit hex background keeps non-transparent surface attribute so dark-mode
    // text does not turn white on a white artboard.
    rerender(
      <ArtboardContent
        artifactId="art_design_img"
        version={4}
        artboard={{
          id: boardId,
          name: "White Board",
          device: "desktop",
          background: "#ffffff",
          elements: [{ id: headingId, kind: "heading" }],
        }}
        height={432}
        elements={{
          [headingId]: { revision: "r1", value: "Dark on White" },
        }}
        onSelect={vi.fn()}
      />,
    );
    expect(
      container
        .querySelector("[data-design-surface]")
        ?.getAttribute("data-design-surface"),
    ).toBe("");
    unmount();
  } finally {
    globalThis.ResizeObserver = originalResizeObserver;
    if (originalFonts) Object.defineProperty(document, "fonts", originalFonts);
    else delete (document as unknown as { fonts?: unknown }).fonts;
  }
});
