// #6162 Dashboard UI tests (Design Ruling issuecomment-8249809374):
// - Flag OFF: Markdown filter pill, legacy Markdown format icon, no Read-only banner.
// - Flag ON: Markdown removed from Library format filter pills (unified under Docs),
//   Doc icon + muted neutral Read-only pill on backup artifacts, and exact quiet
//   Read-Only Backup Fallback Banner (oversized >1.5 MB & non-image companion files)
//   with zero Edit/Suggest chrome and zero em dashes/vendor names.
import {
  type ArtifactSummary,
  DEFAULT_RUNTIME_FLAGS,
  DOCS_UNIFY_MARKDOWN_FLAG,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { ApiClientError } from "../src/api/client";
import { errorCopy } from "../src/api/errorCopy";
import { quickActionItems } from "../src/palette/groups";
import { ReadOnlyMarkdownBanner } from "../src/viewer/ReadOnlyMarkdownBanner";
import { arts, installHarness, mount, page, server } from "./harness";

installHarness();

const setupLibrary = (
  unifyOn: boolean,
  items: ArtifactSummary[],
  hosted = false,
) => {
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        instance: {
          ...fixtures.me.instance,
          docs: "on",
          hosted,
          features: hosted ? ["spaces"] : [],
        },
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          "docs.enabled": true,
          [DOCS_UNIFY_MARKDOWN_FLAG]: unifyOn,
        },
      }),
    ),
    http.get(`*${R.artifacts}`, () => page(items, null)),
    http.get(`*${R.meTeammates}`, () => HttpResponse.json({ members: [] })),
  );
};

describe("Unified Markdown UI (#6162)", () => {
  const baseArt = arts[0];
  if (!baseArt) throw new Error("Expected fixture artifact");

  it("flag OFF: keeps separate Markdown and Doc format filter pills and shows no Read-only pill", async () => {
    const mdItem: ArtifactSummary = {
      ...baseArt,
      id: "md-off-1",
      title: "Legacy Notes",
      format: "markdown",
    };
    setupLibrary(false, [mdItem]);
    mount("/");

    await waitFor(() =>
      expect(
        screen.getByRole("link", { name: "Legacy Notes" }),
      ).toBeInTheDocument(),
    );
    expect(document.querySelector("[data-readonly-pill]")).toBeNull();

    fireEvent.click(
      document.querySelector("[data-library-filter-trigger]") as HTMLElement,
    );
    const pop = await waitFor(() => {
      const el = document.querySelector("[data-library-filter-popover]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(pop.querySelector("[data-filter-format='markdown']")).not.toBeNull();
    expect(pop.querySelector("[data-filter-format='doc']")).not.toBeNull();
  });

  it.each([false, true])(
    "flag ON (hosted=%s): retires Markdown pill into Docs, renders Doc icon and muted Read-only pill only on backup rows",
    async (hosted) => {
      const migratedDoc: ArtifactSummary = {
        ...baseArt,
        id: "doc-unified-1",
        title: "Unified Spec Doc",
        format: "doc",
      };
      const oversizedBackup: ArtifactSummary = {
        ...baseArt,
        id: "md-oversized-1",
        title: "Large Archive Notes",
        format: "markdown",
        markdownReadOnly: "oversized",
      };
      setupLibrary(true, [migratedDoc, oversizedBackup], hosted);
      mount("/");

      await waitFor(() =>
        expect(
          screen.getByRole("link", { name: "Unified Spec Doc" }),
        ).toBeInTheDocument(),
      );
      expect(
        screen.getByRole("link", { name: "Large Archive Notes" }),
      ).toBeInTheDocument();

      // Only the read-only backup card gets the muted Read-only pill.
      const pills = document.querySelectorAll("[data-readonly-pill]");
      expect(pills.length).toBe(1);
      expect(pills[0]?.textContent).toBe("Read-only");
      const backupCard = document.querySelector(
        '[data-artifact-id="md-oversized-1"]',
      );
      expect(backupCard?.querySelector("[data-readonly-pill]")).not.toBeNull();
      const docCard = document.querySelector(
        '[data-artifact-id="doc-unified-1"]',
      );
      expect(docCard?.querySelector("[data-readonly-pill]")).toBeNull();

      // Filter popover removes Markdown and shows unified Docs pill.
      fireEvent.click(
        document.querySelector("[data-library-filter-trigger]") as HTMLElement,
      );
      const pop = await waitFor(() => {
        const el = document.querySelector("[data-library-filter-popover]");
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });
      expect(pop.querySelector("[data-filter-format='markdown']")).toBeNull();
      const docPill = pop.querySelector("[data-filter-format='doc']");
      expect(docPill).not.toBeNull();
      expect(docPill?.textContent).toBe("Docs");
    },
  );

  it("ReadOnlyMarkdownBanner renders exact Design Ruling copy, quiet surface, and right download link for oversized and companion-file backups", () => {
    const { rerender } = render(
      <ReadOnlyMarkdownBanner
        reason="oversized"
        artifactId="art123"
        version={2}
        entry="report.md"
        fileCount={1}
      />,
    );
    const oversized = document.querySelector(
      '[data-readonly-markdown-banner="oversized"]',
    );
    expect(oversized).not.toBeNull();
    expect(oversized?.textContent).toContain(
      "Viewing in read-only mode because this file exceeds the 1.5 MB collaborative Doc limit.",
    );
    expect(oversized?.textContent).not.toContain("—");
    const dlMd = oversized?.querySelector(
      "[data-readonly-download]",
    ) as HTMLAnchorElement;
    expect(dlMd.textContent).toContain("Download .md");
    expect(dlMd.getAttribute("href")).toBe(
      R.versionFile("art123", 2, "report.md"),
    );

    rerender(
      <ReadOnlyMarkdownBanner
        reason="companion_files"
        artifactId="art456"
        version={3}
        entry="README.md"
        fileCount={3}
      />,
    );
    const comp = document.querySelector(
      '[data-readonly-markdown-banner="companion_files"]',
    );
    expect(comp).not.toBeNull();
    expect(comp?.textContent).toContain(
      "Viewing in read-only mode because this document includes companion files.",
    );
    expect(comp?.textContent).not.toContain("—");
    const dlZip = comp?.querySelector(
      "[data-readonly-download]",
    ) as HTMLAnchorElement;
    expect(dlZip.textContent).toContain("Download archive");
    expect(dlZip.getAttribute("href")).toBe(R.versionArchive("art456", 3));

    // Single-entry companion fallback uses Download .md.
    rerender(
      <ReadOnlyMarkdownBanner
        reason="companion_files"
        artifactId="art456"
        version={3}
        entry="README.md"
        fileCount={1}
      />,
    );
    expect(
      document.querySelector("[data-readonly-download]")?.textContent,
    ).toContain("Download .md");
    // Design R1 polish: no redundant text-[length:var(--oa-text-xs)] alongside text-[12.5px].
    expect(
      document
        .querySelector("[data-readonly-markdown-banner]")
        ?.getAttribute("class"),
    ).not.toContain("text-[length:var(--oa-text-xs)]");
  });

  it("gates remaining Markdown UI copy (palette quick actions & upload errorCopy) behind docs.unify_markdown", () => {
    const handlers = {
      newDoc: () => {},
      newSlides: () => {},
      newDesign: () => {},
      upload: () => {},
      toggleTheme: () => {},
    };
    const offItems = quickActionItems(
      {
        guest: false,
        canUseBus: false,
        canCreateArtifacts: true,
        canCreateFolder: false,
        foldersEnabled: false,
        designEnabled: false,
        unifyMarkdown: false,
      },
      handlers,
    );
    const onItems = quickActionItems(
      {
        guest: false,
        canUseBus: false,
        canCreateArtifacts: true,
        canCreateFolder: false,
        foldersEnabled: false,
        designEnabled: false,
        unifyMarkdown: true,
      },
      handlers,
    );
    expect(offItems.find((i) => i.id === "qa-upload")?.sub).toContain(
      "Markdown",
    );
    expect(onItems.find((i) => i.id === "qa-upload")?.sub).toContain(
      "Docs (.md)",
    );
    expect(onItems.find((i) => i.id === "qa-upload")?.sub).not.toContain(
      "Markdown",
    );

    const binErr = new ApiClientError("binary_entry", "binary", 400);
    expect(errorCopy(binErr, "fallback", { unifyMarkdown: false })).toContain(
      "Markdown",
    );
    expect(
      errorCopy(binErr, "fallback", { unifyMarkdown: true }),
    ).not.toContain("Markdown");
    expect(errorCopy(binErr, "fallback", { unifyMarkdown: true })).toContain(
      "a Doc",
    );
  });
});
