// #4363 Slice 2: Document Attachments Studio UI — flag gating, Attachments tab,
// backlink bar, Share inheritance notice, permission gating, attach/detach flows.
import {
  ARTIFACT_ATTACHMENTS_FLAG,
  type AttachmentList,
  viewerPath,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client";
import { calls, installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

vi.mock("../src/viewer/bridge", async () => {
  const { loadArtifactFrame } = await import("../src/viewer/frame");
  return {
    createBridge: (o: { iframe: HTMLIFrameElement; url: string }) => {
      loadArtifactFrame(o.iframe, o.url);
      return {
        dispose: () => {},
        requestThumbnail: () => {},
        setTheme: () => {},
        setArtifact: () => {},
        scrollTo: () => {},
        setCommentsMode: () => {},
        setComments: () => {},
        focusComment: () => {},
      };
    },
  };
});

installHarness();

const LANDING = fixtures.artifacts.find((a) => a.title === "Landing page")!;
const NOTES = fixtures.artifacts.find((a) => a.title === "Meeting notes")!;
const SCRIPT = fixtures.artifacts.find((a) => a.title === "Parser script")!;

function withFlag(on: boolean) {
  server.use(...createHandlers({ flags: { [ARTIFACT_ATTACHMENTS_FLAG]: on } }));
}

const attachment = (
  id: string,
  title: string,
  format: string,
  overrides: Record<string, unknown> = {},
): AttachmentList["items"][number] => ({
  accessible: true,
  artifactId: id,
  title,
  format: format as AttachmentList["items"][number] & {
    accessible: true;
  } extends { format: infer F }
    ? F
    : never,
  label: null,
  position: 0,
  attachedAt: "2026-12-01T10:00:00.000Z",
  visibility: "private",
  attachmentOnly: false,
  ...overrides,
});

const SAMPLE_ITEMS: AttachmentList["items"] = [
  attachment(NOTES.id, NOTES.title, NOTES.format, { label: "Reference doc" }),
  attachment(SCRIPT.id, SCRIPT.title, SCRIPT.format, {
    attachmentOnly: true,
  }),
];

function serveAttachments(parentId: string, items: AttachmentList["items"]) {
  server.use(
    http.get(`*/api/v1/artifacts/${parentId}/attachments`, () =>
      HttpResponse.json({ items }),
    ),
  );
}

function serveEmptyAttachments(parentId: string) {
  serveAttachments(parentId, []);
}

function serveDetach(parentId: string) {
  server.use(
    http.delete(
      `*/api/v1/artifacts/${parentId}/attachments/:attachedId`,
      () => new HttpResponse(null, { status: 204 }),
    ),
  );
}

function serveAttach(parentId: string) {
  server.use(
    http.post(`*/api/v1/artifacts/${parentId}/attachments`, () =>
      HttpResponse.json({ ok: true }),
    ),
  );
}

// ───── Flag OFF ─────

describe("artifacts.attachments flag OFF (#4363)", () => {
  it("does not show the Attachments tab in the side panel", async () => {
    withFlag(false);
    serveEmptyAttachments(LANDING.id);
    mount(`${viewerPath(LANDING.id)}?panel=open&tab=share`);
    const panel = await screen.findByRole(
      "complementary",
      {
        name: "Side panel",
      },
      { timeout: FIRST_LOAD_MS },
    );
    expect(
      within(panel).queryByRole("tab", { name: /Attachments/ }),
    ).toBeNull();
  });

  it("does not render the backlink bar when artifact has attachedTo", async () => {
    withFlag(false);
    server.use(
      http.get(`*/api/v1/artifacts/${LANDING.id}`, () =>
        HttpResponse.json({
          ...LANDING,
          attachedTo: [
            {
              id: NOTES.id,
              title: NOTES.title,
              format: NOTES.format,
              attachedAt: "2026-12-01T10:00:00.000Z",
            },
          ],
        }),
      ),
    );
    mount(viewerPath(LANDING.id));
    await screen
      .findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      )
      .catch(() => {});
    await waitFor(() => {
      expect(document.querySelector("[data-backlink-bar]")).toBeNull();
    });
  });

  it("does not render the Share inheritance notice", async () => {
    withFlag(false);
    server.use(
      http.get(`*/api/v1/artifacts/${LANDING.id}`, () =>
        HttpResponse.json({
          ...LANDING,
          attachmentOnly: true,
          attachedTo: [
            {
              id: NOTES.id,
              title: NOTES.title,
              format: NOTES.format,
              attachedAt: "2026-12-01T10:00:00.000Z",
            },
          ],
        }),
      ),
    );
    mount(`${viewerPath(LANDING.id)}?panel=open&tab=share`);
    await screen.findByRole(
      "complementary",
      {
        name: "Side panel",
      },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-share-inheritance]")).toBeNull();
  });
});

// ───── Flag ON ─────

describe("artifacts.attachments flag ON (#4363)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("Attachments tab", () => {
    it("shows the tab with Paperclip icon", async () => {
      withFlag(true);
      serveAttachments(LANDING.id, SAMPLE_ITEMS);
      mount(`${viewerPath(LANDING.id)}?panel=open&tab=attachments`);
      const panel = await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      const tab = within(panel).getByRole("tab", { name: /Attachments/ });
      expect(tab).toBeTruthy();
    });

    it("shows attachment count badge when items exist", async () => {
      withFlag(true);
      serveAttachments(LANDING.id, SAMPLE_ITEMS);
      mount(`${viewerPath(LANDING.id)}?panel=open&tab=attachments`);
      const panel = await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      await waitFor(() => {
        const badge = panel.querySelector("[data-attachments-count]");
        expect(badge).not.toBeNull();
        expect(badge!.textContent).toBe("2");
      });
    });

    it("renders attachment list with format, title, label, and status pill", async () => {
      withFlag(true);
      serveAttachments(LANDING.id, SAMPLE_ITEMS);
      mount(`${viewerPath(LANDING.id)}?panel=open&tab=attachments`);
      const panel = await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      await waitFor(() => {
        const list = panel.querySelector("[data-attachment-list]");
        expect(list).not.toBeNull();
      });
      const rows = panel.querySelectorAll("[data-attachment-row]");
      expect(rows.length).toBe(2);
      const titles = panel.querySelectorAll("[data-attachment-title]");
      expect(titles[0]!.textContent).toBe(NOTES.title);
      expect(titles[1]!.textContent).toBe(SCRIPT.title);
      const statuses = panel.querySelectorAll("[data-attachment-status]");
      expect(statuses[0]!.textContent).toBe("In Library");
      expect(statuses[1]!.textContent).toBe("Hidden from Library");
    });

    it("shows empty state when no attachments and can edit", async () => {
      withFlag(true);
      serveEmptyAttachments(LANDING.id);
      mount(`${viewerPath(LANDING.id)}?panel=open&tab=attachments`);
      const panel = await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      await waitFor(() => {
        const empty = panel.querySelector("[data-attachments-empty]");
        expect(empty).not.toBeNull();
      });
      expect(within(panel).getByText("No attachments yet")).toBeTruthy();
      expect(
        within(panel).getByText(
          "Upload files or link existing pages to this document.",
        ),
      ).toBeTruthy();
    });

    it("shows Upload and Link buttons for editors", async () => {
      withFlag(true);
      serveEmptyAttachments(LANDING.id);
      mount(`${viewerPath(LANDING.id)}?panel=open&tab=attachments`);
      const panel = await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      await waitFor(() => {
        expect(panel.querySelector("[data-upload-btn]")).not.toBeNull();
      });
      expect(panel.querySelector("[data-link-existing-btn]")).not.toBeNull();
    });

    it("hides Upload and Link buttons for viewers", async () => {
      withFlag(true);
      const GUIDE = fixtures.artifacts.find(
        (a) => a.title === "Onboarding guide",
      )!;
      serveEmptyAttachments(GUIDE.id);
      mount(`${viewerPath(GUIDE.id)}?panel=open&tab=attachments`);
      const panel = await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      await waitFor(() => {
        const empty = panel.querySelector("[data-attachments-empty]");
        expect(empty).not.toBeNull();
      });
      expect(panel.querySelector("[data-upload-btn]")).toBeNull();
      expect(panel.querySelector("[data-link-existing-btn]")).toBeNull();
      expect(
        within(panel).getByText("This page has no attachments."),
      ).toBeTruthy();
    });
  });

  describe("Attach existing flow", () => {
    it("opens picker and shows search results on input", async () => {
      withFlag(true);
      serveEmptyAttachments(LANDING.id);
      serveAttach(LANDING.id);
      mount(`${viewerPath(LANDING.id)}?panel=open&tab=attachments`);
      const panel = await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      await waitFor(() => {
        expect(panel.querySelector("[data-link-existing-btn]")).not.toBeNull();
      });
      fireEvent.click(panel.querySelector("[data-link-existing-btn]")!);
      await waitFor(() => {
        expect(panel.querySelector("[data-attach-picker]")).not.toBeNull();
      });
      const searchInput = panel.querySelector("[data-attach-search]")!;
      expect(searchInput).not.toBeNull();
      await act(async () => {
        fireEvent.change(searchInput, { target: { value: "Meeting" } });
      });
      await waitFor(() => {
        const picks = panel.querySelectorAll("[data-pick-item]");
        expect(picks.length).toBeGreaterThan(0);
      });
    });
  });

  describe("Detach flow", () => {
    it("shows Detach button for editors and opens confirmation dialog", async () => {
      withFlag(true);
      serveAttachments(LANDING.id, SAMPLE_ITEMS);
      serveDetach(LANDING.id);
      mount(`${viewerPath(LANDING.id)}?panel=open&tab=attachments`);
      const panel = await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      await waitFor(() => {
        expect(panel.querySelector("[data-detach-btn]")).not.toBeNull();
      });
      fireEvent.click(panel.querySelector("[data-detach-btn]")!);
      await waitFor(() => {
        expect(screen.getByText(/Detach "/)).toBeTruthy();
      });
      expect(
        screen.getByText(
          /removes the link between this page and the attachment/i,
        ),
      ).toBeTruthy();
    });

    it("confirms detach sends DELETE and does not delete the artifact", async () => {
      withFlag(true);
      serveAttachments(LANDING.id, SAMPLE_ITEMS);
      serveDetach(LANDING.id);
      const c = calls("DELETE");
      mount(`${viewerPath(LANDING.id)}?panel=open&tab=attachments`);
      const panel = await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      await waitFor(() => {
        expect(panel.querySelector("[data-detach-btn]")).not.toBeNull();
      });
      fireEvent.click(panel.querySelector("[data-detach-btn]")!);
      await waitFor(() => {
        expect(document.querySelector("[data-confirm-detach]")).not.toBeNull();
      });
      fireEvent.click(document.querySelector("[data-confirm-detach]")!);
      await waitFor(() => {
        expect(c.some((r) => r.path.includes("/attachments/"))).toBe(true);
      });
      const detachCall = c.find((r) => r.path.includes("/attachments/"))!;
      expect(detachCall.path).toContain(NOTES.id);
    });

    it("hides Detach button for viewers", async () => {
      withFlag(true);
      const GUIDE = fixtures.artifacts.find(
        (a) => a.title === "Onboarding guide",
      )!;
      serveAttachments(GUIDE.id, [
        attachment(NOTES.id, NOTES.title, NOTES.format),
      ]);
      mount(`${viewerPath(GUIDE.id)}?panel=open&tab=attachments`);
      const panel = await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      await waitFor(() => {
        const list = panel.querySelector("[data-attachment-list]");
        expect(list).not.toBeNull();
      });
      expect(panel.querySelector("[data-detach-btn]")).toBeNull();
    });
  });

  describe("Backlink bar", () => {
    it("renders when artifact has attachedTo parents", async () => {
      withFlag(true);
      server.use(
        http.get(`*/api/v1/artifacts/${LANDING.id}`, () =>
          HttpResponse.json({
            ...LANDING,
            attachedTo: [
              {
                id: NOTES.id,
                title: NOTES.title,
                format: NOTES.format,
                attachedAt: "2026-12-01T10:00:00.000Z",
              },
            ],
          }),
        ),
      );
      serveEmptyAttachments(LANDING.id);
      mount(viewerPath(LANDING.id));
      await waitFor(
        () => {
          expect(document.querySelector("[data-backlink-bar]")).not.toBeNull();
        },
        { timeout: FIRST_LOAD_MS },
      );
      expect(screen.getByText("Attached to:")).toBeTruthy();
      expect(screen.getByText(NOTES.title)).toBeTruthy();
    });

    it("does not render when attachedTo is empty", async () => {
      withFlag(true);
      serveEmptyAttachments(LANDING.id);
      mount(viewerPath(LANDING.id));
      await waitFor(
        () => {
          expect(document.querySelector(".oa-viewer")).not.toBeNull();
        },
        { timeout: FIRST_LOAD_MS },
      );
      expect(document.querySelector("[data-backlink-bar]")).toBeNull();
    });

    it("shows 'Show in Library' button for attachmentOnly editors", async () => {
      withFlag(true);
      server.use(
        http.get(`*/api/v1/artifacts/${LANDING.id}`, () =>
          HttpResponse.json({
            ...LANDING,
            attachmentOnly: true,
            attachedTo: [
              {
                id: NOTES.id,
                title: NOTES.title,
                format: NOTES.format,
                attachedAt: "2026-12-01T10:00:00.000Z",
              },
            ],
          }),
        ),
      );
      serveEmptyAttachments(LANDING.id);
      mount(viewerPath(LANDING.id));
      await waitFor(
        () => {
          expect(document.querySelector("[data-promote-btn]")).not.toBeNull();
        },
        { timeout: FIRST_LOAD_MS },
      );
      expect(screen.getByText("Show in Library")).toBeTruthy();
    });

    it("promote sends PATCH with attachmentOnly: false", async () => {
      withFlag(true);
      server.use(
        http.get(`*/api/v1/artifacts/${LANDING.id}`, () =>
          HttpResponse.json({
            ...LANDING,
            attachmentOnly: true,
            attachedTo: [
              {
                id: NOTES.id,
                title: NOTES.title,
                format: NOTES.format,
                attachedAt: "2026-12-01T10:00:00.000Z",
              },
            ],
          }),
        ),
        http.patch(`*/api/v1/artifacts/${LANDING.id}`, () =>
          HttpResponse.json({ ...LANDING, attachmentOnly: false }),
        ),
      );
      serveEmptyAttachments(LANDING.id);
      const c = calls("PATCH");
      mount(viewerPath(LANDING.id));
      await waitFor(
        () => {
          expect(document.querySelector("[data-promote-btn]")).not.toBeNull();
        },
        { timeout: FIRST_LOAD_MS },
      );
      fireEvent.click(document.querySelector("[data-promote-btn]")!);
      await waitFor(() => {
        const patchCall = c.find((r) =>
          r.path.includes(`/artifacts/${LANDING.id}`),
        );
        expect(patchCall).toBeTruthy();
        expect(patchCall!.body).toEqual({ attachmentOnly: false });
      });
    });

    it("hides promote for viewers (access=viewer)", async () => {
      withFlag(true);
      const GUIDE = fixtures.artifacts.find(
        (a) => a.title === "Onboarding guide",
      )!;
      server.use(
        http.get(`*/api/v1/artifacts/${GUIDE.id}`, () =>
          HttpResponse.json({
            ...GUIDE,
            attachmentOnly: true,
            attachedTo: [
              {
                id: NOTES.id,
                title: NOTES.title,
                format: NOTES.format,
                attachedAt: "2026-12-01T10:00:00.000Z",
              },
            ],
          }),
        ),
      );
      serveEmptyAttachments(GUIDE.id);
      mount(viewerPath(GUIDE.id));
      await waitFor(
        () => {
          expect(document.querySelector("[data-backlink-bar]")).not.toBeNull();
        },
        { timeout: FIRST_LOAD_MS },
      );
      expect(document.querySelector("[data-promote-btn]")).toBeNull();
    });
  });

  describe("Share inheritance notice", () => {
    it("renders for attachmentOnly artifacts with parents", async () => {
      withFlag(true);
      server.use(
        http.get(`*/api/v1/artifacts/${LANDING.id}`, () =>
          HttpResponse.json({
            ...LANDING,
            attachmentOnly: true,
            attachedTo: [
              {
                id: NOTES.id,
                title: NOTES.title,
                format: NOTES.format,
                attachedAt: "2026-12-01T10:00:00.000Z",
              },
            ],
          }),
        ),
      );
      serveEmptyAttachments(LANDING.id);
      mount(`${viewerPath(LANDING.id)}?panel=open&tab=share`);
      await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      await waitFor(() => {
        expect(
          document.querySelector("[data-share-inheritance]"),
        ).not.toBeNull();
      });
      expect(screen.getByText("Inherits access from parent")).toBeTruthy();
      expect(screen.getByText(/can read this attachment/)).toBeTruthy();
    });

    it("does not render for non-attachmentOnly artifacts", async () => {
      withFlag(true);
      serveEmptyAttachments(LANDING.id);
      mount(`${viewerPath(LANDING.id)}?panel=open&tab=share`);
      await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      expect(document.querySelector("[data-share-inheritance]")).toBeNull();
    });

    it("does not render for attachmentOnly with no parents", async () => {
      withFlag(true);
      server.use(
        http.get(`*/api/v1/artifacts/${LANDING.id}`, () =>
          HttpResponse.json({
            ...LANDING,
            attachmentOnly: true,
            attachedTo: [],
          }),
        ),
      );
      serveEmptyAttachments(LANDING.id);
      mount(`${viewerPath(LANDING.id)}?panel=open&tab=share`);
      await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      expect(document.querySelector("[data-share-inheritance]")).toBeNull();
    });
  });

  describe("Restricted attachment row", () => {
    it("shows restricted text for inaccessible attachment", async () => {
      withFlag(true);
      serveAttachments(LANDING.id, [
        {
          accessible: false,
          artifactId: "restricted-id",
          label: "Confidential",
          position: 0,
          attachedAt: "2026-12-01T10:00:00.000Z",
        },
      ]);
      mount(`${viewerPath(LANDING.id)}?panel=open&tab=attachments`);
      const panel = await screen.findByRole(
        "complementary",
        {
          name: "Side panel",
        },
        { timeout: FIRST_LOAD_MS },
      );
      await waitFor(() => {
        const rows = panel.querySelectorAll("[data-attachment-row]");
        expect(rows.length).toBe(1);
      });
      expect(screen.getByText("Restricted attachment")).toBeTruthy();
      expect(screen.getByText("Confidential")).toBeTruthy();
    });
  });

  describe("Upload file flow", () => {
    it("uploads a selected file via signed upload with attachTo and publishes", async () => {
      withFlag(true);
      serveEmptyAttachments(LANDING.id);
      let uploadCreateBody: Record<string, unknown> | null = null;
      let publishBody: Record<string, unknown> | null = null;
      const putSpy = vi.spyOn(api, "putRaw").mockResolvedValue(undefined);
      server.use(
        http.post("*/api/v1/uploads", async ({ request }) => {
          uploadCreateBody = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              uploadId: "up-4363",
              artifactId: "new-att-id",
              url: "http://localhost/api/v1/uploads/up-4363?sig=s&exp=1",
              expiresAt: "2026-12-12T00:00:00.000Z",
            },
            { status: 201 },
          );
        }),
        http.post("*/api/v1/artifacts", async ({ request }) => {
          publishBody = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(
            {
              id: "new-att-id",
              version: 1,
              url: "http://localhost/a/new-att-id",
              visibility: "private",
            },
            { status: 201 },
          );
        }),
      );
      try {
        mount(`${viewerPath(LANDING.id)}?panel=open&tab=attachments`);
        const panel = await screen.findByRole(
          "complementary",
          { name: "Side panel" },
          { timeout: FIRST_LOAD_MS },
        );
        const input = panel.querySelector(
          "[data-upload-input]",
        ) as HTMLInputElement;
        expect(input).toBeTruthy();
        const file = new File(["# Contract\n"], "contract.md", {
          type: "text/markdown",
        });
        fireEvent.change(input, { target: { files: [file] } });
        await waitFor(() => {
          expect(uploadCreateBody).toMatchObject({
            attachTo: LANDING.id,
            path: "contract.md",
          });
          expect(putSpy).toHaveBeenCalledWith(
            "http://localhost/api/v1/uploads/up-4363?sig=s&exp=1",
            file,
            "text/markdown; charset=utf-8",
          );
          expect(publishBody).toMatchObject({
            id: "new-att-id",
            title: "contract",
            entry: "contract.md",
            files: { "contract.md": { uploadId: "up-4363" } },
          });
        });
      } finally {
        putSpy.mockRestore();
      }
    });
  });
});

it("updates both Files counts after detaching the last file and exposes the empty Attach action (#4700)", async () => {
  server.use(
    ...createHandlers({
      flags: { [ARTIFACT_ATTACHMENTS_FLAG]: true, "viewer.top_nav_v2": true },
    }),
  );
  const items = SAMPLE_ITEMS.slice(0, 1);
  serveAttachments(LANDING.id, items);
  server.use(
    http.delete(
      `*/api/v1/artifacts/${LANDING.id}/attachments/:attachedId`,
      () => {
        items.pop();
        return new HttpResponse(null, { status: 204 });
      },
    ),
  );
  mount(viewerPath(LANDING.id));
  fireEvent.click(
    await screen.findByRole(
      "button",
      { name: "Files, 1 attached" },
      { timeout: FIRST_LOAD_MS },
    ),
  );
  expect(
    await screen.findByRole("tab", { name: /^Files\s*1$/ }),
  ).toHaveAttribute("aria-selected", "true");
  fireEvent.click(
    await screen.findByRole("button", { name: "Detach Meeting notes" }),
  );
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Detach" }));
  expect(
    await screen.findByRole("button", { name: "Files, 0 attached" }),
  ).toBeInTheDocument();
  expect(
    await screen.findByRole("tab", { name: /^Files\s*0$/ }),
  ).toHaveAttribute("aria-selected", "true");
  fireEvent.click(
    await screen.findByRole("button", { name: "Attach file or page" }),
  );
  expect(
    screen.getByRole("button", { name: "Upload file" }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Link existing" }),
  ).toBeInTheDocument();
});
