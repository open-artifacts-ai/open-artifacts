import { DEFAULT_RUNTIME_FLAGS, type FolderProjectLink, R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it } from "vitest";
import { calls, installHarness, mount, server } from "./harness";

installHarness();
const folderId = "FldQ4Launch00001";
const folder = `/f/${folderId}`;
const project = "github.com/open-artifacts-ai/open-artifacts";
const projects = "/agents/projects";
const path = `*${R.folderProjectLinks}`;
const button = (name: string | RegExp) => screen.findByRole("button", { name });
function fixture(on = true, folders = true) {
  const links = new Map<string, FolderProjectLink>();
  const counts: Record<string, number> = {};
  function set(namespace: string, id = folderId, folderTrashed = false) {
    const row = {
      namespace,
      folderId: id,
      folderName: id === folderId ? "Q4 Launch" : "Research Notes",
      createdAt: new Date().toISOString(),
      folderTrashed,
      unfiledCount: counts[namespace] ?? 0,
    };
    links.set(namespace, row);
    return row;
  }
  server.use(
    ...createHandlers({
      bus: true,
      flags: {
        ...DEFAULT_RUNTIME_FLAGS,
        "folders.enabled": folders,
        "folders.project_links": on,
        "agents.consolidated_view": true,
      },
    }),
  );
  server.use(
    http.get(path, () =>
      HttpResponse.json({ items: [...links.values()], unfiledCounts: counts }),
    ),
    http.put(path, async ({ request }) => {
      const body = (await request.json()) as {
        namespace: string;
        folderId: string;
      };
      return HttpResponse.json(set(body.namespace, body.folderId));
    }),
    http.delete(path, ({ request }) => {
      links.delete(new URL(request.url).searchParams.get("namespace") ?? "");
      return new HttpResponse(null, { status: 204 });
    }),
    http.post(`*${R.folderProjectBackfill}`, async ({ request }) => {
      const body = (await request.json()) as { namespace: string };
      const n = counts[body.namespace] ?? 0;
      const moved = Math.min(n, 500);
      const remaining = n - moved;
      counts[body.namespace] = remaining;
      return HttpResponse.json({ moved, remaining });
    }),
  );
  return { links, counts, set };
}

const menu = async () =>
  fireEvent.pointerDown(await button("Folder menu"), {
    button: 0,
    pointerType: "mouse",
  });
async function open() {
  await menu();
  const entry = await screen.findByRole("menuitem", { name: /Link project/ });
  await waitFor(() => expect(entry).not.toHaveAttribute("data-disabled"));
  fireEvent.click(entry);
  return within(
    await screen.findByRole("dialog", { name: "Link projects to Q4 Launch" }),
  );
}

it("hides folder controls and sends no link request when off", async () => {
  fixture(false);
  const seen = calls();
  mount(folder);
  await menu();
  expect(await screen.findByRole("menuitem", { name: "Rename" })).toBeVisible();
  expect(screen.queryByText("Link project…")).toBeNull();
  expect(screen.queryByText("Auto-filing from")).toBeNull();
  expect(seen.some((r) => r.path === R.folderProjectLinks)).toBe(false);
});
it.each([
  [false, true],
  [true, false],
])(
  "hides Projects controls if either rollout is off (%s, %s)",
  async (on, folders) => {
    fixture(on, folders);
    const seen = calls();
    mount(projects);
    await screen.findByRole("table", { name: "Namespaces" });
    expect(screen.queryByText("Files into")).toBeNull();
    expect(seen.some((r) => r.path === R.folderProjectLinks)).toBe(false);
  },
);
it("links from the menu, asks again after a partial move, and pins each batch to the chosen folder", async () => {
  const { counts } = fixture();
  counts[project] = 523;
  const posts = calls("POST");
  mount(folder);
  const dialog = await open();
  const search = await dialog.findByRole("searchbox");
  fireEvent.change(search, { target: { value: "nothing-here" } });
  fireEvent.click(dialog.getByText("Clear filter"));
  fireEvent.change(search, { target: { value: "ai/open-artifacts" } });
  fireEvent.click(dialog.getByRole("button", { name: "Link" }));
  const move = await dialog.findByRole("button", {
    name: "Move 523 unfiled pages",
  });
  const sent = () => posts.filter((r) => r.path === R.folderProjectBackfill);
  expect(sent()).toHaveLength(0);
  fireEvent.click(move);
  const next = await dialog.findByRole("button", {
    name: "Move 23 unfiled pages",
  });
  expect(sent()).toHaveLength(1);
  fireEvent.click(next);
  await dialog.findByText("Moved 523 unfiled pages");
  expect(sent().map((r) => r.body)).toEqual(
    Array(2).fill({ namespace: project, folderId }),
  );
});
it("keeps a switch explicit and lets existing pages stay unfiled", async () => {
  const { set, links, counts } = fixture();
  counts[project] = 7;
  set(project, "FldResearch00003");
  const posts = calls("POST");
  mount(folder);
  const dialog = await open();
  fireEvent.click(await dialog.findByText("Move link here"));
  expect(links.get(project)?.folderId).toBe("FldResearch00003");
  fireEvent.click(dialog.getByText("Switch to Q4 Launch"));
  fireEvent.click(await dialog.findByText("Keep them unfiled"));
  expect(links.get(project)?.folderId).toBe(folderId);
  expect(posts.some((r) => r.path === R.folderProjectBackfill)).toBe(false);
  fireEvent.click(dialog.getByText("Unlink"));
  await waitFor(() => expect(links.size).toBe(0));
});
it("caps chips at two, keeps offline links and skips an empty move", async () => {
  const { set } = fixture();
  for (let i = 0; i < 5; i++) set(`away-${i}`);
  mount(folder);
  fireEvent.click(await button("+3 more"));
  const dialog = within(await screen.findByRole("dialog"));
  await dialog.findByText("away-4", { selector: ".cut" });
  fireEvent.change(dialog.getByRole("searchbox"), {
    target: { value: "notes" },
  });
  fireEvent.click(dialog.getByText("Link"));
  await dialog.findByText(/No existing unfiled pages/);
  expect(dialog.queryByText("Keep them unfiled")).toBeNull();
});
it("shows a paused link, selects an exact nested destination and unlinks in Projects", async () => {
  const { set, links } = fixture();
  set(project, "FldResearch00003", true);
  mount(projects);
  fireEvent.click(
    await button(/Files into: open-artifacts, Research Notes, In Trash/),
  );
  await screen.findByText("Research Notes is in Trash.");
  fireEvent.click(await button(/Design Specs/));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(links.get(project)?.folderId).toBe("FldDesignSpecs02");
  fireEvent.click(await button(/Files into: open-artifacts,/));
  fireEvent.click(await button("Unlink (file to Unfiled)"));
  await button("Files into: open-artifacts, Choose folder");
  expect(links.size).toBe(0);
});
it("preserves the link on failure and retries only the detail unlink", async () => {
  const { set } = fixture();
  set(project);
  const deletes = calls("DELETE");
  server.use(
    http.delete(
      path,
      () =>
        HttpResponse.json(
          { error: { code: "internal", message: "Down" } },
          { status: 500 },
        ),
      { once: true },
    ),
  );
  mount(`${projects}?ns=${encodeURIComponent(project)}`);
  fireEvent.click(await button("Unlink"));
  await screen.findByText("Couldn’t unlink open-artifacts.");
  fireEvent.click(await button("Retry"));
  await button("Files into: open-artifacts, Choose folder");
  expect(deletes.filter((r) => r.path === R.folderProjectLinks)).toHaveLength(
    2,
  );
});

it("keeps a shared destination linked but refuses a bulk move without offering a retry", async () => {
  const { links, counts } = fixture();
  counts[project] = 3;
  server.use(
    http.post(`*${R.folderProjectBackfill}`, () =>
      HttpResponse.json(
        {
          error: {
            code: "conflict",
            message: "Shared",
            details: { reason: "folder_shared" },
          },
        },
        { status: 409 },
      ),
    ),
  );
  mount(folder);
  const dialog = await open();
  fireEvent.change(await dialog.findByRole("searchbox"), {
    target: { value: project },
  });
  fireEvent.click(await dialog.findByText("Link"));
  fireEvent.click(await dialog.findByText("Move 3 unfiled pages"));
  await dialog.findByText("Link saved. This folder is shared.");
  expect(dialog.queryByText("Retry")).toBeNull();
  expect(links.get(project)?.folderId).toBe(folderId);
});

it("retries a failed link list without showing false unlinked controls", async () => {
  const { set } = fixture();
  set(project);
  server.use(
    http.get(
      path,
      () =>
        HttpResponse.json(
          { error: { code: "not_found", message: "Retry" } },
          { status: 404 },
        ),
      { once: true },
    ),
  );
  mount(projects);
  await screen.findByText("Couldn’t load folder links.");
  expect(screen.queryByText("Choose folder…")).toBeNull();
  fireEvent.click(await button("Retry"));
  await button("Files into: open-artifacts, Q4 Launch");
});

it("keeps the previous folder after a failed save, then retries and offers backfill from Projects", async () => {
  const { set, counts, links } = fixture();
  counts[project] = 1;
  set(project);
  server.use(
    http.put(
      path,
      () =>
        HttpResponse.json(
          { error: { code: "conflict", message: "Retry" } },
          { status: 409 },
        ),
      { once: true },
    ),
  );
  mount(projects);
  fireEvent.click(await button("Files into: open-artifacts, Q4 Launch"));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(await dialog.findByText("Research Notes"));
  await dialog.findByText("Couldn’t save the link.");
  expect(links.get(project)?.folderId).toBe(folderId);
  fireEvent.click(dialog.getByText("Retry"));
  fireEvent.click(await dialog.findByText("Move 1 unfiled page"));
  await dialog.findByText("Moved 1 unfiled page");
  expect(links.get(project)?.folderId).toBe("FldResearch00003");
});
