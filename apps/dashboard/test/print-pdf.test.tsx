import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_RUNTIME_FLAGS, R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { TitleBar } from "../src/viewer/TitleBar";
import { installHarness, lastClient, mount, server, wrapper } from "./harness";

installHarness();

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

const artifact = fixtures.artifacts[0];
if (!artifact) throw new Error("expected fixture artifact");

function mockFlags(pdfExportEnabled: boolean) {
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          "artifacts.pdf_export": pdfExportEnabled,
        },
      }),
    ),
  );
}

describe("Viewer print CSS & Download PDF menu (#3996)", () => {
  it("keeps the existing native browser Print while excluding server PDF export", async () => {
    mockFlags(true);
    lastClient.setQueryData(qk.me, {
      ...fixtures.me,
      flags: { ...DEFAULT_RUNTIME_FLAGS, "artifacts.pdf_export": true },
    });
    const onPrint = vi.fn();
    const root = createRootRoute({
      component: () => (
        <TitleBar
          artifact={{ ...artifact, format: "design" }}
          version={artifact.currentVersion}
          explicitVersion={false}
          authed
          onShare={vi.fn()}
          onPrint={onPrint}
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
    const more = await screen.findByRole("button", { name: "More actions" });
    fireEvent.keyDown(more, { key: "Enter" });
    const print = await screen.findByRole("menuitem", {
      name: "Print / Save as PDF",
    });
    expect(screen.queryByRole("menuitem", { name: "Download PDF" })).toBeNull();
    fireEvent.click(print);
    expect(onPrint).toHaveBeenCalledTimes(1);
  });

  it("viewer.css print rules preserve colors, avoid clipping, and hide chrome/highlights", () => {
    const css = readFileSync(
      resolve(__dirname, "../src/viewer/viewer.css"),
      "utf8",
    );
    const printIdx = css.lastIndexOf("@media print");
    expect(printIdx).toBeGreaterThan(-1);
    const printBlock = css.slice(printIdx);
    expect(printBlock).toContain("print-color-adjust: exact");
    expect(printBlock).toContain("overflow: visible");
    expect(printBlock).toContain("max-height: none");
    expect(printBlock).toContain("::highlight(oa-comment)");
  });

  it("hides Download PDF in Viewer More menu when artifacts.pdf_export is false", async () => {
    mockFlags(false);
    mount(viewerPath(artifact.id));
    const more = await screen.findByRole("button", { name: "More actions" });
    fireEvent.keyDown(more, { key: "Enter" });
    expect(
      await screen.findByRole("menuitem", { name: "Print / Save as PDF" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Download PDF" })).toBeNull();
  });

  it("shows Download PDF when artifacts.pdf_export is true and calls POST /api/v1/artifacts/:id/pdf", async () => {
    const mintSpy = vi.fn();
    mockFlags(true);
    server.use(
      http.post(`*${R.artifactPdf(artifact.id)}`, async ({ request }) => {
        const body = await request.json();
        mintSpy(body);
        return HttpResponse.json({
          url: `http://localhost${R.artifactPdfDownload(artifact.id)}?token=tok&v=${artifact.currentVersion}&format=Letter&landscape=0`,
          expiresAt: new Date(Date.now() + 7200_000).toISOString(),
          artifactId: artifact.id,
          version: artifact.currentVersion,
          format: "Letter",
          landscape: false,
        });
      }),
      http.get(`*${R.artifactPdfDownload(artifact.id)}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "not_configured",
              message: "PDF export is not configured on this instance.",
            },
          },
          { status: 503 },
        ),
      ),
    );

    mount(viewerPath(artifact.id));
    const more = await screen.findByRole("button", { name: "More actions" });
    fireEvent.keyDown(more, { key: "Enter" });
    const item = await screen.findByRole("menuitem", { name: "Download PDF" });
    expect(item).toBeInTheDocument();
    fireEvent.click(item);
    await waitFor(() => {
      expect(mintSpy).toHaveBeenCalledWith({
        version: artifact.currentVersion,
      });
    });
  });
});
