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

function setup(enabled = true, hosted = false) {
  server.use(
    ...createHandlers({
      hosted,
      seedFolders: true,
      flags: { "library.pins": enabled },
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

describe.each([false, true])("personal pins (#3929) · hosted=%s", (hosted) => {
  it("off ignores pin metadata and the URL and sends no pin requests", async () => {
    setup(false, hosted);
    const reqs = calls();
    mount("/?pinned=true");
    await screen.findByRole("link", { name: a.title });
    expect(order()).toEqual([a.id, b.id, c.id]);
    expect(
      screen.queryByRole("button", { name: /^(Pin to top|Pinned|Unpin)/ }),
    ).toBeNull();
    expect(
      reqs.filter((r) => r.search.has("pinned") || r.path.endsWith("/pin")),
    ).toEqual([]);
  });

  it.each(["grid", "list"])(
    "lifts root pins once in %s, then shows global pins with their locations",
    async (view) => {
      setup(true, hosted);
      const reqs = calls("GET");
      mount(`/?view=${view}`);
      await screen.findByText("2 / 10");
      await waitFor(() => expect(order()).toEqual([c.id, b.id, a.id]));
      expect(pressed(b, true)).toBeEnabled();
      fireEvent.click(await screen.findByRole("button", { name: "Pinned 3" }));
      await waitFor(() => expect(order()).toEqual([filed.id, c.id, b.id]));
      expect(onPage(filed).getByText(folder.name)).toBeVisible();
      expect(onPage(b).getByText("Library")).toBeVisible();
      expect(screen.queryByText("2 / 10")).toBeNull();
      expect(
        reqs
          .filter((r) => r.search.has("pinned"))
          .map((r) => r.search.toString()),
      ).toEqual(
        expect.arrayContaining(["pinned=true", "pinned=true&folderId=root"]),
      );
      fireEvent.click(screen.getByRole("button", { name: "Pinned 3" }));
      await waitFor(() => expect(order()).toEqual([c.id, b.id, a.id]));
    },
  );

  it("keeps a folder's pill local and puts the action first in its context menu", async () => {
    setup(true, hosted);
    const reqs = calls("GET");
    mount(`/f/${folder.id}?view=list`);
    await screen.findByText("1 / 10");
    await waitFor(() => expect(order()).toEqual([filed.id, a.id]));
    fireEvent.contextMenu(
      onPage(filed).getByRole("link", { name: filed.title }),
    );
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem")[0]).toHaveTextContent(
      "Unpin from top",
    );
    fireEvent.keyDown(menu, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Pinned 1" }));
    await waitFor(() => expect(order()).toEqual([filed.id]));
    expect(
      reqs
        .filter((r) => r.search.has("pinned"))
        .every((r) => r.search.get("folderId") === folder.id),
    ).toBe(true);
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

it("keeps the pin order and exact count across a repeated page boundary, then recovers from empty", async () => {
  setup();
  server.use(
    read((q) => {
      if (!q.has("pinned")) return page([a, b, c], null);
      if (q.has("folderId")) return page([c, b], null);
      return q.has("cursor") ? page([c, b], null) : page([filed, c], "next");
    }),
    http.delete(`*${R.artifacts}/:id/pin`, ({ params }) =>
      HttpResponse.json({ id: params.id, pinned: false, pinnedAt: null }),
    ),
  );
  mount("/?pinned=true&view=list");
  const more = await screen.findByRole("button", { name: "Load more pins" });
  expect(order()).toEqual([filed.id, c.id]);
  expect(screen.getByRole("button", { name: "Pinned" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  fireEvent.click(more);
  await screen.findByRole("button", { name: "Pinned 3" });
  expect(order()).toEqual([filed.id, c.id, b.id]);
  for (const item of [filed, c, b]) {
    fireEvent.click(pressed(item, true));
    await waitFor(() => expect(order()).not.toContain(item.id));
  }
  await screen.findByRole("heading", { name: "No pinned artifacts yet" });
  fireEvent.click(screen.getByRole("button", { name: "Show all artifacts" }));
  await waitFor(() => expect(order()).toEqual([a.id, b.id, c.id]));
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

it("restores the original filters after the exclusive Pinned view and shares Needs my answer state with Filter", async () => {
  setup();
  const router = mount("/mine?format=html&view=list");
  const pill = await screen.findByRole("button", { name: "Pinned 3" });
  await waitFor(() => expect(order()).toEqual([a.id, b.id, c.id]));
  expect(pressed(b, true)).toBeEnabled();
  expect(screen.queryByText("Most recently pinned first")).toBeNull();
  const main = document.getElementById("oa-main");
  if (!main) throw new Error("Missing scroll container");
  main.scrollTop = 317;
  fireEvent.click(pill);
  await waitFor(() =>
    expect(router.state.location.href).toBe("/?pinned=true&view=list"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Grid view" }));
  await waitFor(() =>
    expect(router.state.location.href).toBe("/?pinned=true&view=grid"),
  );
  main.scrollTop = 0;
  fireEvent.click(screen.getByRole("button", { name: "Pinned 3" }));
  await waitFor(() =>
    expect(router.state.location.href).toBe("/mine?format=html&view=list"),
  );
  await waitFor(() =>
    expect(document.getElementById("oa-main")?.scrollTop).toBe(317),
  );
  fireEvent.click(screen.getByRole("button", { name: /^Needs my answer/ }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ asks: "for_me" }),
  );
  const filter = document.querySelector<HTMLElement>(
    "[data-library-filter-trigger]",
  );
  if (!filter) throw new Error("Missing Filter");
  fireEvent.click(filter);
  await waitFor(() =>
    expect(
      document.querySelector("[data-needs-answer-toggle]"),
    ).toHaveAttribute("aria-pressed", "true"),
  );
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
  expect(screen.getByRole("button", { name: "Pinned" })).toBeVisible();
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
