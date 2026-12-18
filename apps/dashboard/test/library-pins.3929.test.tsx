import { type ArtifactSummary, PINNED_ROOT, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { useViewerPin } from "../src/api/pins";
import {
  arts,
  calls,
  findVisibleToast,
  installHarness,
  mount,
  page,
  server,
  wrapper,
} from "./harness";

installHarness();

const folder = { id: "FldQ4Launch00001", name: "Q4 Launch", parentId: null };
const make = (i: number, pinned = false): ArtifactSummary => ({
  ...(arts[0] as ArtifactSummary),
  id: `PinPage${String(i).padStart(9, "0")}`,
  title: `Page ${i}`,
  pinned,
  pinnedAt: pinned ? new Date(Date.UTC(2026, 0, i)).toISOString() : null,
});
const a = make(1);
const b = make(2, true);
const c = make(3, true);
const filed = { ...make(4, true), folder };
const order = () =>
  Array.from(document.querySelectorAll("article[data-artifact-id]"), (el) =>
    el.getAttribute("data-artifact-id"),
  );
const onPage = (row: ArtifactSummary) => {
  const node = document.querySelector<HTMLElement>(
    `[data-artifact-id="${row.id}"]`,
  );
  if (!node) throw new Error(`Missing row for ${row.title}`);
  return within(node);
};
const pressed = (row: ArtifactSummary, pinned: boolean) =>
  onPage(row).getByRole("button", {
    pressed: pinned,
    name: pinned ? "Unpin" : "Pin to top",
  });
const error = (code = "internal") =>
  HttpResponse.json(
    { error: { code, message: "Write refused" } },
    { status: code === "internal" ? 500 : 409 },
  );
const read = (answer: (q: URLSearchParams) => Response) =>
  http.get(`*${R.artifacts}`, ({ request }) =>
    answer(new URL(request.url).searchParams),
  );

function holdResponse() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

function setup({ pins = true, hosted = false, headerV2 = true } = {}) {
  server.use(
    ...createHandlers({
      hosted,
      seedFolders: true,
      flags: { "library.pins": pins, "library.header_v2": headerV2 },
    }),
  );
  server.use(
    read((q) => {
      if (!q.has("pinned")) return page([a, b, c], null);
      if (q.get("folderId") === PINNED_ROOT) return page([c, b], null);
      if (q.get("folderId") === folder.id) return page([filed], null);
      return page([filed, c, b], null);
    }),
    http.get(`*${R.folderChildren(folder.id)}`, () =>
      HttpResponse.json({ items: [a, filed], folders: [], nextCursor: null }),
    ),
  );
}

function expectNoQuickFilters() {
  expect(
    screen.queryByRole("button", { name: /^(Pinned|Needs my answer)\b/ }),
  ).toBeNull();
}

describe.each([false, true])("personal pins (#3929) · hosted=%s", (hosted) => {
  describe.each([false, true])("header v2=%s (#5110)", (headerV2) => {
    it.each([
      { path: "/?view=grid", pins: true },
      { path: "/?view=grid", pins: false },
      { path: `/f/${folder.id}?view=list`, pins: true },
      { path: `/f/${folder.id}?view=list`, pins: false },
    ])(
      "keeps $path free of quick filters with pins=$pins",
      async ({ path, pins }) => {
        setup({ pins, hosted, headerV2 });
        const reqs = calls();
        const root = path.startsWith("/?");
        // Old bookmarks must no longer hide ordinary artifacts or show other folders' pins.
        mount(`${path}&pinned=true`);
        await screen.findByRole("link", { name: a.title });
        expectNoQuickFilters();
        expect(!!document.querySelector("[data-library-toolbar-v2]")).toBe(
          headerV2,
        );
        if (pins) {
          await screen.findByText(root ? "2 / 10" : "1 / 10");
          expect(order()).toEqual(root ? [c.id, b.id, a.id] : [filed.id, a.id]);
          expect(pressed(root ? b : filed, true)).toBeEnabled();
          expect(pressed(a, false)).toBeEnabled();
          expect(
            reqs
              .filter((r) => r.search.has("pinned"))
              .map((r) => r.search.get("folderId")),
          ).toEqual([root ? PINNED_ROOT : folder.id]);
        } else {
          expect(order()).toEqual(root ? [a.id, b.id, c.id] : [a.id, filed.id]);
          expect(
            screen.queryByRole("button", { name: /^(Pin to top|Unpin)/ }),
          ).toBeNull();
          expect(
            reqs.filter(
              (r) => r.search.has("pinned") || r.path.endsWith("/pin"),
            ),
          ).toEqual([]);
        }
      },
    );
  });

  it("keeps root pins first when switching from Grid to List", async () => {
    setup({ hosted });
    mount("/?view=grid");
    await screen.findByText("2 / 10");
    fireEvent.click(screen.getByRole("button", { name: "List view" }));
    await waitFor(() =>
      expect(document.querySelectorAll(".lib-row")).toHaveLength(3),
    );
    expect(order()).toEqual([c.id, b.id, a.id]);
    expectNoQuickFilters();
  });

  it("puts Unpin first in the folder context menu and returns the last pin to the list", async () => {
    setup({ hosted });
    server.use(
      http.delete(`*${R.artifactPin(filed.id)}`, () =>
        HttpResponse.json({ id: filed.id, pinned: false, pinnedAt: null }),
      ),
    );
    mount(`/f/${folder.id}?view=list`);
    await screen.findByText("1 / 10");
    await waitFor(() => expect(order()).toEqual([filed.id, a.id]));
    fireEvent.contextMenu(
      onPage(filed).getByRole("link", { name: filed.title }),
    );
    const menu = await screen.findByRole("menu");
    const unpin = within(menu).getByRole("menuitem", {
      name: /Unpin from top/,
    });
    expect(within(menu).getAllByRole("menuitem")[0]).toBe(unpin);
    fireEvent.click(unpin);
    await waitFor(() => expect(pressed(filed, false)).toBeEnabled());
    expect(order()).toEqual([a.id, filed.id]);
    expect(screen.queryByRole("heading", { name: /^Pinned/ })).toBeNull();
    expectNoQuickFilters();
  });
});

it("optimistically joins the shelf, blocks just the pending pin, rolls back and rechecks before retry", async () => {
  setup();
  const pin = holdResponse();
  const writes = calls("POST");
  server.use(
    http.post(`*${R.artifactPin(a.id)}`, async () => {
      await pin.pending;
      return error();
    }),
    http.get(`*${R.artifact(a.id)}`, () => HttpResponse.json(make(1, true))),
  );
  mount("/");
  await screen.findByText("2 / 10");
  fireEvent.click(pressed(a, false));
  await screen.findByText("3 / 10");
  expect(order()).toEqual([a.id, c.id, b.id]);
  expect(pressed(a, true)).toBeDisabled();
  expect(pressed(c, true)).toBeEnabled();
  pin.release();
  await findVisibleToast("Couldn’t pin");
  expect(order()).toEqual([c.id, b.id, a.id]);
  expect(pressed(a, false)).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await findVisibleToast("Pinned to top of Library.");
  expect(writes.filter((w) => w.path === R.artifactPin(a.id))).toHaveLength(1);
  expect(pressed(a, true)).toBeEnabled();
});

it("keeps the ordinary list on a failed pin read and retries", async () => {
  setup();
  let failing = true;
  server.use(
    read((q) =>
      q.has("pinned") && failing
        ? error()
        : page(q.has("pinned") ? [b] : [a, b], null),
    ),
  );
  mount("/");
  await screen.findByText("Couldn’t load pins");
  expect(order()).toEqual([a.id, b.id]);
  failing = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByText("1 / 10");
  expect(order()).toEqual([b.id, a.id]);
});

it("rolls back a racing 409, refreshes the cap and leaves every pin removable", async () => {
  setup();
  const full = Array.from({ length: 10 }, (_, i) => make(11 - i, true));
  let reached = false;
  server.use(
    read((q) => page(q.has("pinned") ? (reached ? full : [b]) : [a, b], null)),
    http.post(`*${R.artifactPin(a.id)}`, () => {
      reached = true;
      return error("pin_limit_reached");
    }),
  );
  mount("/?view=grid");
  await screen.findByText("1 / 10");
  fireEvent.click(pressed(a, false));
  await findVisibleToast("Folder pin limit reached (10/10).");
  await screen.findByText("10 / 10 · Limit reached");
  expect(
    onPage(a).getByRole("button", { name: "Folder pin limit reached (10/10)" }),
  ).toBeDisabled();
  expect(pressed(b, true)).toBeEnabled();
  expect(order()).toEqual([...full.map((r) => r.id), a.id]);
});

it("deduplicates local pin pages and restores ordinary order after the last unpin", async () => {
  setup();
  server.use(
    read((q) => {
      if (!q.has("pinned")) return page([a, b, c], null);
      return q.has("cursor") ? page([c, b], null) : page([c], "next");
    }),
    http.delete(`*${R.artifacts}/:id/pin`, ({ params }) =>
      HttpResponse.json({ id: params.id, pinned: false, pinnedAt: null }),
    ),
  );
  mount("/?view=list");
  const more = await screen.findByRole("button", { name: "Load more pins" });
  await waitFor(() => expect(order()).toEqual([c.id, a.id, b.id]));
  expect(screen.queryByText("2 / 10")).toBeNull();
  fireEvent.click(more);
  await screen.findByText("2 / 10");
  expect(order()).toEqual([c.id, b.id, a.id]);
  for (const item of [c, b]) {
    fireEvent.click(pressed(item, true));
    await waitFor(() => expect(pressed(item, false)).toBeEnabled());
  }
  expect(screen.queryByRole("heading", { name: /^Pinned/ })).toBeNull();
  expect(order()).toEqual([a.id, b.id, c.id]);
});

it("keeps Search ranking, URL and snippets when pinning a result", async () => {
  setup();
  server.use(
    http.get(`*${R.search}`, () =>
      page(
        [
          { ...c, snippet: "first match" },
          { ...a, folder, snippet: "second match" },
        ],
        null,
      ),
    ),
    http.post(`*${R.artifactPin(a.id)}`, () =>
      HttpResponse.json(make(1, true)),
    ),
  );
  const router = mount("/search?q=match");
  await screen.findByText("second match");
  fireEvent.click(pressed(a, false));
  await waitFor(() => expect(pressed(a, true)).toBeEnabled());
  expect(order()).toEqual([c.id, a.id]);
  expect(screen.getByText("first match")).toBeVisible();
  expect(screen.getByText("second match")).toBeVisible();
  expect(router.state.location.href).toBe("/search?q=match");
  expect(screen.queryByText("Most recently pinned first")).toBeNull();
});

it("keeps each folder's pin limit in cross-folder results without lifting pins", async () => {
  setup();
  const full = Array.from({ length: 10 }, (_, i) => ({
    ...make(i + 2, true),
    folder,
  }));
  const other: ArtifactSummary = {
    ...make(12),
    folder: { id: "FldQ1Launch00001", name: "Q1", parentId: null },
  };
  server.use(
    read((q) => {
      if (!q.has("pinned")) return page([{ ...a, folder }, other, filed], null);
      return page(q.has("folderId") ? [] : full, null);
    }),
  );
  mount("/mine?format=html&view=list");
  await screen.findByRole("link", { name: a.title });
  await waitFor(() =>
    expect(
      onPage(a).getByRole("button", {
        name: "Folder pin limit reached (10/10)",
      }),
    ).toBeDisabled(),
  );
  expect(pressed(other, false)).toBeEnabled();
  expect(pressed(filed, true)).toBeEnabled();
  expect(order()).toEqual([a.id, other.id, filed.id]);
  expectNoQuickFilters();
});

it("offers Needs my answer only in Filter and preserves the other Library filters", async () => {
  setup();
  const router = mount("/mine?format=html&view=list");
  await waitFor(() => expect(order()).toEqual([a.id, b.id, c.id]));
  expect(pressed(b, true)).toBeEnabled();
  expect(screen.queryByText("Most recently pinned first")).toBeNull();
  expectNoQuickFilters();
  fireEvent.click(screen.getByRole("button", { name: /^Filter/ }));
  const pop = await screen.findByLabelText("Filter Library");
  const toggle = within(pop).getByRole("button", { name: /^Needs my answer/ });
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(router.state.location.search).toEqual({
      asks: "for_me",
      format: "html",
      view: "list",
    }),
  );
  expect(toggle).toHaveAttribute("aria-pressed", "true");
  fireEvent.keyDown(pop, { key: "Escape" });
  await waitFor(() => expect(pop).not.toBeInTheDocument());
  expectNoQuickFilters();
});

it("applies a full root only to known root pages, including when a move leaves more pins to load", async () => {
  setup();
  const full = Array.from({ length: 10 }, (_, i) => make(11 - i, true));
  server.use(
    read((q) => (q.has("pinned") ? page(full, "next") : page([a], null))),
  );
  mount("/mine?view=list");
  await screen.findByRole("link", { name: a.title });
  await waitFor(() =>
    expect(
      onPage(a).getByRole("button", {
        name: "Folder pin limit reached (10/10)",
      }),
    ).toBeDisabled(),
  );
  expect(screen.queryByText("Most recently pinned first")).toBeNull();
  expectNoQuickFilters();
  // An individual grant can omit the folder ref. A full root must never
  // prevent the viewer from pinning an item in an undisclosed folder.
  const { result } = renderHook(
    () =>
      useViewerPin(
        { ...a, access: "viewer", folder: undefined },
        fixtures.me.user.id,
      ),
    { wrapper },
  );
  expect(result.current?.limited).toBe(false);
  expect(result.current?.location).toMatchObject({
    name: "Folder",
    count: undefined,
  });
});

it("uses the server's descending ID tie-breaker after an optimistic pin", async () => {
  setup();
  server.use(
    http.post(`*${R.artifactPin(a.id)}`, () =>
      HttpResponse.json({ id: a.id, pinned: true, pinnedAt: c.pinnedAt }),
    ),
  );
  mount("/");
  await screen.findByText("2 / 10");
  fireEvent.click(pressed(a, false));
  await waitFor(() => expect(pressed(a, true)).toBeEnabled());
  expect(order()).toEqual([c.id, a.id, b.id]);
});

it("retains eleven pins after a move and hides actions while selecting across sections", async () => {
  setup();
  const over = Array.from({ length: 11 }, (_, i) => make(12 - i, true));
  server.use(read((q) => page(q.has("pinned") ? over : [a, b], null)));
  mount("/?view=grid");
  await screen.findByText("11 / 10 · Limit reached");
  expect(order()).toEqual([...over.map((r) => r.id), a.id]);
  expect(document.querySelectorAll(".pin-cap-row")).toHaveLength(11);
  expect(screen.queryByText(/Folder pin limit reached/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Select" }));
  await waitFor(() =>
    expect(document.querySelector(".pin-controls")).toBeNull(),
  );
  expect(screen.getAllByRole("checkbox", { name: /Select Page/ })).toHaveLength(
    12,
  );
});

it("rolls a refused unpin back without losing a second page's queued pin", async () => {
  setup();
  const unpin = holdResponse();
  const pin = holdResponse();
  server.use(
    http.delete(`*${R.artifactPin(c.id)}`, async () => {
      await unpin.pending;
      return error();
    }),
    http.post(`*${R.artifactPin(a.id)}`, async () => {
      await pin.pending;
      return HttpResponse.json({
        id: a.id,
        pinned: true,
        pinnedAt: "2026-10-10T09:00:00.000Z",
      });
    }),
  );
  mount("/");
  await screen.findByText("2 / 10");
  fireEvent.click(pressed(c, true));
  await screen.findByText("1 / 10");
  fireEvent.click(pressed(a, false));
  await waitFor(() => expect(order()).toEqual([a.id, b.id, c.id]));
  // Observe rollback before the next success toast can cover the error.
  unpin.release();
  await findVisibleToast("Couldn’t unpin");
  await waitFor(() => expect(pressed(c, true)).toBeEnabled());
  expect(order()).toEqual([a.id, c.id, b.id]);
  expect(pressed(a, true)).toBeDisabled();
  pin.release();
  await waitFor(() => expect(pressed(a, true)).toBeEnabled());
  expect(order()).toEqual([a.id, c.id, b.id]);
  expect(pressed(c, true)).toBeEnabled();
  expect(screen.queryByRole("heading", { name: /^Artifacts/ })).toBeNull();
});
