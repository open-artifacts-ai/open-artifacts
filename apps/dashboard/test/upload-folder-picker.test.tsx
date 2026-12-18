// #4329: the Create artifact dialog drops "Message (optional)" and gains a
// Folder picker (Design of Record q5NbEZHpfhNp6wfz v1): the space's root plus
// its folders, nested ones indented; preselected to the open folder; reset to
// the new space's root on a Space change; hidden when folders.enabled is off.

import { DEFAULT_RUNTIME_FLAGS, R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client";
import { arts, calls, installHarness, mount, seen, server } from "./harness";

installHarness();

// msw's XHR interceptor can't build a request under jsdom; PUT via fetch so msw still sees it.
beforeEach(() => {
  vi.spyOn(api, "putRaw").mockImplementation(async (url, _body, type) => {
    await fetch(url, { method: "PUT", headers: { "Content-Type": type } });
  });
});
afterEach(() => vi.restoreAllMocks());

const ENG = "SpEngNpQrSt2uVwX";

const withFolders = (opts: { hosted?: boolean; on?: boolean } = {}) =>
  server.use(
    ...createHandlers({
      hosted: Boolean(opts.hosted),
      flags: {
        ...DEFAULT_RUNTIME_FLAGS,
        "folders.enabled": opts.on ?? true,
      },
      seedFolders: true,
    }),
  );

const openUpload = async () => {
  const input = (await screen.findByTestId("upload-files")) as HTMLInputElement;
  fireEvent.change(input, {
    target: { files: [new File(["# x"], "a.md")] },
  });
  return screen.findByRole("dialog", { name: "Create artifact" });
};
const folder = () => screen.findByRole("combobox", { name: "Folder" });
const created = (posts: ReturnType<typeof calls>) =>
  posts.find((c) => c.path === "/api/v1/artifacts")?.body as
    | Record<string, unknown>
    | undefined;
const create = async (posts: ReturnType<typeof calls>) => {
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(created(posts)).toBeDefined());
  return created(posts) as Record<string, unknown>;
};

describe("Create artifact dialog: Folder picker (#4329)", () => {
  it("has no Message field, and offers the Library root then every folder, nested ones indented", async () => {
    withFolders();
    mount("/");
    const d = await openUpload();
    expect(d.querySelector("#up-message")).toBeNull();
    expect(within(d).queryByText(/Message/)).toBeNull();
    expect(within(d).queryByRole("textbox", { name: /message/i })).toBeNull();

    const box = await folder();
    expect(box).toHaveTextContent("None (Library root)");
    await waitFor(() => expect(box).toBeEnabled());
    fireEvent.click(box);
    await waitFor(() =>
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
        "None (Library root)",
        "Q4 Launch",
        "Design Specs",
        "Research Notes",
      ]),
    );
    const nested = screen.getByRole("option", { name: "Design Specs" });
    const top = screen.getByRole("option", { name: "Q4 Launch" });
    expect(nested.style.paddingLeft).toBe("24px");
    expect(top.style.paddingLeft).toBe("8px");
    expect(nested).toHaveAttribute("title", "Q4 Launch / Design Specs");
    // The trashed "Old Drafts" is not offered.
    expect(screen.queryByRole("option", { name: "Old Drafts" })).toBeNull();
  });

  it("stacks Title, then Folder (spaces off)", async () => {
    withFolders();
    mount("/");
    const d = await openUpload();
    const box = await folder();
    const fields = [...d.querySelectorAll("[role=combobox], input")];
    expect(fields.indexOf(within(d).getByLabelText("Title"))).toBeLessThan(
      fields.indexOf(box),
    );
  });

  it("from the Library root, Create sends no folderId", async () => {
    withFolders();
    const posts = calls("POST");
    mount("/");
    await openUpload();
    await folder();
    expect(await create(posts)).not.toHaveProperty("folderId");
  });

  it("choosing a nested folder sends its folderId", async () => {
    withFolders();
    const posts = calls("POST");
    mount("/");
    await openUpload();
    const box = await folder();
    await waitFor(() => expect(box).toBeEnabled());
    fireEvent.click(box);
    fireEvent.click(
      await screen.findByRole("option", { name: "Design Specs" }),
    );
    expect(box).toHaveTextContent("Design Specs");
    expect(await create(posts)).toMatchObject({
      folderId: "FldDesignSpecs02",
    });
  });

  it("opened inside a folder, preselects it, says it inherits access, and sends it", async () => {
    withFolders();
    const posts = calls("POST");
    mount("/f/FldQ4Launch00001");
    await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
    const d = await openUpload();
    const box = await folder();
    expect(box).toHaveTextContent("Q4 Launch");
    expect(
      within(d).getByText("Inherits access from Q4 Launch."),
    ).toBeVisible();
    expect(await create(posts)).toMatchObject({
      folderId: "FldQ4Launch00001",
    });
  });

  it("opened inside a folder, picking the root sends no folderId", async () => {
    withFolders();
    const posts = calls("POST");
    mount("/f/FldQ4Launch00001");
    await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
    await openUpload();
    const box = await folder();
    await waitFor(() => expect(box).toBeEnabled());
    fireEvent.click(box);
    fireEvent.click(
      await screen.findByRole("option", { name: "None (Library root)" }),
    );
    expect(box).toHaveTextContent("None (Library root)");
    expect(await create(posts)).not.toHaveProperty("folderId");
  });

  it("hosted: stacks Title, Space, then Folder; Space stays open to change inside a folder", async () => {
    withFolders({ hosted: true });
    mount("/f/FldQ4Launch00001");
    await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
    const d = await openUpload();
    const box = await folder();
    const space = within(d).getByRole("combobox", { name: "Top-level folder" });
    const fields = [...d.querySelectorAll("[role=combobox], input")];
    const title = within(d).getByLabelText("Title");
    expect(fields.indexOf(title)).toBeLessThan(fields.indexOf(space));
    expect(fields.indexOf(space)).toBeLessThan(fields.indexOf(box));
    expect(space).toBeEnabled();
    expect(
      within(d).getByText("Inherits access from Q4 Launch."),
    ).toBeVisible();
  });

  it("hosted: switching Space resets Folder to the new space's root and lists that space's folders", async () => {
    withFolders({ hosted: true });
    const posts = calls("POST");
    const gets = calls("GET");
    mount("/f/FldQ4Launch00001");
    await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
    const d = await openUpload();
    const box = await folder();
    expect(box).toHaveTextContent("Q4 Launch");

    fireEvent.click(
      within(d).getByRole("combobox", { name: "Top-level folder" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Engineering" }));

    expect(box).toHaveTextContent("None (Engineering root)");
    expect(
      within(d).getByText("Folder reset to Engineering root."),
    ).toBeVisible();
    expect(
      within(d).getByText("People in Engineering get access by their role."),
    ).toBeVisible();
    await waitFor(() =>
      expect(
        gets.some(
          (c) => c.path === R.folders && c.search.get("spaceId") === ENG,
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(box).toBeEnabled());
    fireEvent.click(box);
    await waitFor(() =>
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
        "None (Engineering root)",
        "RFCs",
      ]),
    );
    fireEvent.click(screen.getByRole("option", { name: "RFCs" }));
    expect(
      within(d).queryByText("Folder reset to Engineering root."),
    ).toBeNull();
    expect(await create(posts)).toMatchObject({
      spaceId: ENG,
      folderId: "FldSpaceRfcs0005",
    });
  });

  it("hosted: switching Space then creating sends the space and no folderId", async () => {
    withFolders({ hosted: true });
    const posts = calls("POST");
    mount("/f/FldQ4Launch00001");
    await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
    const d = await openUpload();
    await folder();
    fireEvent.click(
      within(d).getByRole("combobox", { name: "Top-level folder" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Engineering" }));
    const body = await create(posts);
    expect(body).toMatchObject({ spaceId: ENG });
    expect(body).not.toHaveProperty("folderId");
  });

  it("hosted: a space with no folders shows its root, disabled, with a plain note", async () => {
    withFolders({ hosted: true });
    server.use(
      http.get(`*${R.folders}`, ({ request }) =>
        new URL(request.url).searchParams.get("spaceId") === ENG
          ? HttpResponse.json({ items: [], nextCursor: null })
          : undefined,
      ),
    );
    mount("/");
    const d = await openUpload();
    fireEvent.click(
      within(d).getByRole("combobox", { name: "Top-level folder" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Engineering" }));
    expect(
      await within(d).findByText(
        "No folders in Engineering yet. Artifacts will be saved at the root.",
      ),
    ).toBeVisible();
    const box = await folder();
    expect(box).toBeDisabled();
    expect(box).toHaveTextContent("None (Engineering root)");
    expect(
      within(d).queryByText("Folder reset to Engineering root."),
    ).toBeNull();
  });

  it("folders.enabled off: no Folder picker, no folder requests, no folderId", async () => {
    withFolders({ on: false });
    const posts = calls("POST");
    mount("/");
    const d = await openUpload();
    expect(within(d).queryByRole("combobox", { name: "Folder" })).toBeNull();
    expect(within(d).queryByText("Folder")).toBeNull();
    expect(d.querySelector("#up-message")).toBeNull();
    expect(await create(posts)).not.toHaveProperty("folderId");
    expect(seen.filter((u) => u.pathname.includes("/folders"))).toEqual([]);
  });

  describe("subfolder paging stops where the artifacts begin", () => {
    const Q4 = "FldQ4Launch00001";
    const sub = (i: number) => ({
      id: `FldSub${String(i).padStart(10, "0")}`,
      spaceId: undefined,
      parentId: Q4,
      name: `Sub ${String(i).padStart(3, "0")}`,
      kind: "normal" as const,
      depth: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      deletedAt: null,
    });
    const range = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => sub(from + i));
    /** Serves Q4 Launch's children from `pages`, keyed by cursor ("" first). */
    const serveQ4 = (pages: Record<string, unknown>) => {
      const cursors: (string | null)[] = [];
      server.use(
        http.get(`*${R.folderChildren(Q4)}`, ({ request }) => {
          const cursor = new URL(request.url).searchParams.get("cursor");
          cursors.push(cursor);
          const page = pages[cursor ?? ""];
          return page
            ? HttpResponse.json(page)
            : HttpResponse.json({ error: "unexpected" }, { status: 500 });
        }),
      );
      return cursors;
    };
    const optionNames = async (count: number) => {
      const box = await folder();
      await waitFor(() => expect(box).toBeEnabled());
      fireEvent.click(box);
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(count),
      );
      return screen.getAllByRole("option").map((o) => o.textContent);
    };

    it("a full page of folders fetches the next; a page with artifacts ends it", async () => {
      withFolders();
      const cursors = serveQ4({
        "": { folders: range(0, 100), items: [], nextCursor: "f.more" },
        "f.more": {
          folders: range(100, 3),
          items: arts.slice(0, 2),
          nextCursor: "artifact-page-2",
        },
      });
      mount("/");
      await openUpload();
      // Root, Q4 Launch, its 103 subfolders, then Research Notes.
      const names = await optionNames(106);
      expect(names.slice(0, 3)).toEqual([
        "None (Library root)",
        "Q4 Launch",
        "Sub 000",
      ]);
      expect(names.slice(-2)).toEqual(["Sub 102", "Research Notes"]);
      expect(cursors).toEqual([null, "f.more"]);
    });

    it("a page with fewer folders than the limit is the last, even with a cursor", async () => {
      withFolders();
      const cursors = serveQ4({
        "": {
          folders: range(0, 2),
          items: arts.slice(0, 3),
          nextCursor: "artifact-page-2",
        },
      });
      mount("/");
      await openUpload();
      expect(await optionNames(5)).toEqual([
        "None (Library root)",
        "Q4 Launch",
        "Sub 000",
        "Sub 001",
        "Research Notes",
      ]);
      expect(cursors).toEqual([null]);
    });

    it("exactly a page of folders, then artifacts: one more request, not a page of artifacts more", async () => {
      withFolders();
      const cursors = serveQ4({
        "": { folders: range(0, 100), items: [], nextCursor: "p." },
        "p.": {
          folders: [],
          items: arts.slice(0, 2),
          nextCursor: "artifact-page-2",
        },
      });
      mount("/");
      await openUpload();
      expect(await optionNames(103)).toHaveLength(103);
      expect(cursors).toEqual([null, "p."]);
    });
  });
});
