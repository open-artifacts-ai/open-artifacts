import { DEFAULT_RUNTIME_FLAGS, R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

const FOLDER_ID = "FldQ4Launch00001";

function enableParity(flags: Partial<typeof DEFAULT_RUNTIME_FLAGS> = {}) {
  server.use(
    ...createHandlers({
      flags: {
        ...DEFAULT_RUNTIME_FLAGS,
        "folders.enabled": true,
        "library.header_v2": true,
        ...flags,
      },
    }),
  );
}

describe("FolderView Library operator parity (#4382)", () => {
  it("renders Row 1 creation actions and Row 2 LibraryToolbarV2 (Filter, Sort, Grid/List) and passes URL filter params", async () => {
    enableParity();
    const seenUrls: URL[] = [];
    server.use(
      http.get(`*${R.folderChildren(FOLDER_ID)}`, ({ request }) => {
        seenUrls.push(new URL(request.url));
        return HttpResponse.json({ folders: [], items: [], nextCursor: null });
      }),
    );
    mount(`/f/${FOLDER_ID}?format=html&sort=title`);

    await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
    expect(
      screen.getByRole("button", { name: /new folder/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /filter/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /sort/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("group", { name: "View layout" }),
    ).toBeInTheDocument();

    await waitFor(() => {
      const req = seenUrls.find((u) => u.searchParams.get("format") === "html");
      expect(req?.searchParams.get("format")).toBe("html");
      expect(req?.searchParams.get("sort")).toBe("title");
    });
  });

  it("shows No matching artifacts empty state with Clear filters button when filters return zero results", async () => {
    enableParity();
    let clearedFetch = false;
    server.use(
      http.get(`*${R.folderChildren(FOLDER_ID)}`, ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get("format") === "pdf") {
          return HttpResponse.json({ folders: [], items: [], nextCursor: null });
        }
        clearedFetch = true;
        return HttpResponse.json({ folders: [], items: [], nextCursor: null });
      }),
    );
    mount(`/f/${FOLDER_ID}?format=pdf`);

    await screen.findByText("No matching artifacts");
    const clearBtn = screen.getByRole("button", { name: "Clear filters" });
    fireEvent.click(clearBtn);

    await waitFor(() => {
      expect(clearedFetch).toBe(true);
    });
  });

  it("hides creation actions for read-only viewer while keeping Filter, Sort, and Grid/List usable", async () => {
    enableParity();
    server.use(
      http.get(`*${R.folder(FOLDER_ID)}`, () =>
        HttpResponse.json({
          id: FOLDER_ID,
          parentId: null,
          name: "Q4 Launch",
          kind: "normal",
          depth: 1,
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-11T10:00:00.000Z",
          deletedAt: null,
          access: "viewer",
          breadcrumb: [{ id: FOLDER_ID, name: "Q4 Launch", parentId: null }],
          can: {
            rename: false,
            move: false,
            share: false,
            trash: false,
            createFolder: false,
            createPage: false,
          },
        }),
      ),
    );
    mount(`/f/${FOLDER_ID}`);

    await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
    expect(
      screen.queryByRole("button", { name: /new folder/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /filter/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /sort/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("group", { name: "View layout" }),
    ).toBeInTheDocument();
  });
});
