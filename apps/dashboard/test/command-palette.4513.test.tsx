// #4513: the Global Command Palette (Cmd+K / Ctrl+K) behind `app.command_palette`.
// DoR: artifact qa4kyjboqSssYV3C v1. No sleeps: a fake clock drives the debounce.
import {
  APP_COMMAND_PALETTE_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  R,
  viewerPath,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PALETTE_DEBOUNCE_MS } from "../src/palette/CommandPalette";
import { paletteHostMounted } from "../src/palette/store";
import { installClock } from "./clock";
import { arts, calls, installHarness, mount, server, wait } from "./harness";

installHarness();
installClock();

function flag(
  on: boolean,
  extra: Record<string, boolean> = {},
  docs: "on" | "needs_paid" | undefined = "on",
) {
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        instance: { ...fixtures.me.instance, docs },
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          [APP_COMMAND_PALETTE_FLAG]: on,
          "docs.enabled": docs === "on",
          ...extra,
        },
      }),
    ),
  );
}

const cmdK = (target: Window | Node = window, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(target, { key: "k", metaKey: true, ...init });
const dialog = () => screen.queryByRole("dialog", { name: "Command palette" });
const input = () =>
  screen.getByRole("combobox", {
    name: "Search artifacts, folders, or run a command",
  });
const searchBox = () => screen.findByRole("searchbox");
const groupIds = () =>
  [...document.querySelectorAll<HTMLElement>("[data-group]")].map(
    (g) => g.dataset.group,
  );
const searchCalls = (list: ReturnType<typeof calls>) =>
  list.filter((c) => c.path === R.search);

beforeEach(() => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  localStorage.setItem("oa:shortcuts", "on");
});
afterEach(() => {
  localStorage.removeItem("oa:shortcuts");
  vi.restoreAllMocks();
  delete window.oaDesktop;
});

describe("flag off: exactly today's SearchBox (fail closed)", () => {
  it("renders no hint and mounts no shortcut listener, so Cmd+K does nothing", async () => {
    flag(false);
    mount("/");
    await searchBox();
    expect(
      screen.queryByRole("button", { name: "Open command palette" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Quick open and commands" }),
    ).toBeNull();
    expect(paletteHostMounted()).toBe(false);
    const add = vi.spyOn(window, "addEventListener");
    cmdK();
    cmdK(window, { metaKey: false, ctrlKey: true });
    expect(dialog()).toBeNull();
    expect(add).not.toHaveBeenCalled();
  });
});

describe("flag on", () => {
  it("shows the hint in an empty SearchBox, hides it while typing, and opens on click", async () => {
    flag(true);
    mount("/");
    const box = await searchBox();
    const hint = await screen.findByRole("button", {
      name: "Open command palette",
    });
    expect(hint).toHaveTextContent(/^(⌘K|Ctrl K)$/);
    fireEvent.change(box, { target: { value: "plan" } });
    expect(
      screen.queryByRole("button", { name: "Open command palette" }),
    ).toBeNull();
    fireEvent.change(box, { target: { value: "" } });
    fireEvent.click(
      await screen.findByRole("button", { name: "Open command palette" }),
    );
    expect(dialog()).not.toBeNull();
  });

  it.each(["MacIntel", "Win32", "Linux x86_64"])(
    "uses only the platform shortcut on %s",
    async (platform) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      const mac = platform === "MacIntel";
      const modifier = mac ? { metaKey: true } : { ctrlKey: true };

      flag(true);
      mount("/");
      const box = await searchBox();
      await screen.findByRole("button", { name: "Open command palette" });
      box.focus();
      for (const extra of [
        mac
          ? { metaKey: false, ctrlKey: true }
          : { ctrlKey: false, metaKey: true },
        { metaKey: true, ctrlKey: true },
        { altKey: true },
        { shiftKey: true },
        { isComposing: true },
      ]) {
        expect(
          fireEvent.keyDown(box, { key: "k", ...modifier, ...extra }),
        ).toBe(true);
        expect(dialog()).toBeNull();
      }
      expect(fireEvent.keyDown(box, { key: "K", ...modifier })).toBe(false);
      expect(dialog()).not.toBeNull();
      expect(input()).toHaveFocus();
      fireEvent.keyDown(input(), { key: "Escape" });
      expect(dialog()).toBeNull();
      expect(box).toHaveFocus();
      fireEvent.keyDown(box, { key: "k", ...modifier });
      expect(dialog()).not.toBeNull();
      fireEvent.keyDown(input(), { key: "k", ...modifier });
      expect(dialog()).toBeNull();
      expect(box).toHaveFocus();
    },
  );

  it("closes on a scrim click and restores focus", async () => {
    flag(true);
    mount("/");
    const box = await searchBox();
    await screen.findByRole("button", { name: "Open command palette" });
    box.focus();
    cmdK(box);
    fireEvent.click(screen.getByTestId("command-palette-backdrop"));
    expect(dialog()).toBeNull();
    expect(box).toHaveFocus();
  });

  it.each([
    [2, 8, 10],
    [0, 8, 8],
    [2, 0, 2],
    [0, 0, 0],
  ])(
    "shows %i needs plus %i unread in the sidebar and palette",
    async (needsYou, unreadUpdates, total) => {
      server.use(
        http.get("*/api/v1/me", () =>
          HttpResponse.json({
            ...fixtures.me,
            inbox: { needsYou, unreadUpdates },
            flags: {
              ...DEFAULT_RUNTIME_FLAGS,
              [APP_COMMAND_PALETTE_FLAG]: true,
            },
          }),
        ),
      );
      mount("/");
      await screen.findByRole("button", { name: "Open command palette" });
      expect(document.querySelector("[data-inbox-count]")?.textContent).toBe(
        total ? String(total) : undefined,
      );
      cmdK();
      expect(await screen.findByText("Go to Inbox")).toBeVisible();
      expect(
        screen.getByText(
          total
            ? `${total} items in your inbox`
            : "Asks, updates and decisions",
        ),
      ).toBeVisible();
    },
  );

  it("lists Recent, Quick actions and Navigation at rest; arrows move, Enter opens, Cmd+Enter opens a new tab", async () => {
    flag(true);
    const router = mount("/");
    await searchBox();
    await screen.findByRole("button", { name: "Open command palette" });
    cmdK();
    await screen.findAllByRole("option");
    await waitFor(() => expect(groupIds()).toContain("recent"));
    expect(groupIds()).toEqual(["recent", "quick", "nav"]);
    const options = () => screen.getAllByRole("option");
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(options()[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(options().at(-1)).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input(), { key: "ArrowDown" });

    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const first = arts.find((a) =>
      options()[0]?.textContent?.includes(a.title),
    );
    if (!first) throw new Error("first recent row is not a fixture artifact");
    fireEvent.keyDown(input(), { key: "Enter", metaKey: true });
    expect(open).toHaveBeenCalledWith(
      viewerPath(first.id),
      "_blank",
      "noopener",
    );
    expect(dialog()).toBeNull();

    cmdK();
    await screen.findAllByRole("option");
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(viewerPath(first.id)),
    );
  });

  it("waits 150ms after the last keystroke before GET /api/v1/search", async () => {
    flag(true);
    mount("/");
    await searchBox();
    await screen.findByRole("button", { name: "Open command palette" });
    cmdK();
    const seen = calls("GET");
    fireEvent.change(input(), { target: { value: "lan" } });
    await wait(PALETTE_DEBOUNCE_MS - 1);
    fireEvent.change(input(), { target: { value: "land" } });
    await wait(PALETTE_DEBOUNCE_MS - 1);
    expect(searchCalls(seen)).toHaveLength(0);
    await wait(1);
    await waitFor(() => expect(searchCalls(seen)).toHaveLength(1));
    expect(searchCalls(seen)[0]?.search.get("q")).toBe("land");
    expect(
      await screen.findByRole("option", { name: /Landing page/ }),
    ).toBeInTheDocument();
    expect(groupIds()[0]).toBe("artifacts");
  });

  it("shows instant client groups, a 2px loading bar and 3 shimmer rows while the search is in flight", async () => {
    flag(true);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    server.use(
      http.get("*/api/v1/search", async () => {
        await gate;
        return HttpResponse.json({ items: [], nextCursor: null });
      }),
    );
    mount("/");
    await searchBox();
    await screen.findByRole("button", { name: "Open command palette" });
    cmdK();
    fireEvent.change(input(), { target: { value: "go to" } });
    // Before the debounce ends the client groups already render.
    expect(
      screen.getByRole("option", { name: /Go to Library/ }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("palette-loading-bar")).toBeInTheDocument();
    await wait(PALETTE_DEBOUNCE_MS);
    expect(screen.getAllByTestId("palette-skeleton-row")).toHaveLength(3);
    expect(groupIds()).toEqual(["artifacts", "nav"]);
    release();
    await waitFor(() =>
      expect(screen.queryByTestId("palette-loading-bar")).toBeNull(),
    );
    expect(screen.queryAllByTestId("palette-skeleton-row")).toHaveLength(0);
    expect(screen.getByRole("option", { name: /Go to Library/ })).toBeVisible();
  });

  it("shows No Matches with the two fallbacks when nothing matches", async () => {
    flag(true);
    server.use(
      http.get("*/api/v1/search", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    mount("/");
    await searchBox();
    await screen.findByRole("button", { name: "Open command palette" });
    cmdK();
    fireEvent.change(input(), { target: { value: "quarterly-tax-2029" } });
    await wait(PALETTE_DEBOUNCE_MS);
    const empty = await screen.findByTestId("palette-no-matches");
    expect(empty).toHaveTextContent('No matches for "quarterly-tax-2029"');
    expect(
      within(empty).getByRole("option", { name: /Search full content/ }),
    ).toBeInTheDocument();
    expect(
      within(empty).getByRole("option", { name: /Create new Doc/ }),
    ).toBeInTheDocument();
  });

  it("hides Doc quick creation and fallback when rollout is off despite a stored capability", async () => {
    flag(true, { "docs.enabled": false });
    server.use(
      http.get("*/api/v1/search", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    const posts = calls("POST");
    mount("/");
    await searchBox();
    await screen.findByRole("button", { name: "Open command palette" });
    cmdK();
    await screen.findAllByRole("option");
    expect(screen.queryByRole("option", { name: /^New Doc/ })).toBeNull();
    fireEvent.change(input(), { target: { value: "quarterly-tax-2029" } });
    await wait(PALETTE_DEBOUNCE_MS);
    const empty = await screen.findByTestId("palette-no-matches");
    expect(
      within(empty).getByRole("option", { name: /Search full content/ }),
    ).toBeInTheDocument();
    expect(
      within(empty).queryByRole("option", { name: /Create new Doc/ }),
    ).toBeNull();
    expect(posts.filter((c) => c.path === R.artifacts)).toHaveLength(0);
  });

  it("opens the full-content search from a No Matches fallback", async () => {
    flag(true);
    server.use(
      http.get("*/api/v1/search", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    const router = mount("/");
    await searchBox();
    await screen.findByRole("button", { name: "Open command palette" });
    cmdK();
    fireEvent.change(input(), { target: { value: "zzqq" } });
    await wait(PALETTE_DEBOUNCE_MS);
    await screen.findByTestId("palette-no-matches");
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/search"));
  });

  it("lists the viewer's own actions first, above Recent", async () => {
    flag(true);
    const target = arts.find((a) => a.title === "Landing page");
    if (!target) throw new Error("no Landing page fixture");
    mount(viewerPath(target.id));
    await screen.findByRole("heading", { name: "Landing page" });
    cmdK();
    await waitFor(() => expect(groupIds()).toContain("recent"));
    expect(groupIds()[0]).toBe("viewer");
    const first = document.querySelector("[data-group='viewer']");
    for (const name of [
      /Share "Landing page"/,
      /Export PDF/,
      /Copy link/,
      /Version history/,
    ])
      expect(
        within(first as HTMLElement).getByRole("option", { name }),
      ).toBeInTheDocument();
    expect(groupIds()).not.toContain("quick");
  });

  it("relays: a viewer action runs from the palette (Version history opens the panel)", async () => {
    flag(true);
    const target = arts.find((a) => a.title === "Landing page");
    if (!target) throw new Error("no Landing page fixture");
    const router = mount(viewerPath(target.id));
    await screen.findByRole("heading", { name: "Landing page" });
    cmdK();
    fireEvent.click(
      await screen.findByRole("option", { name: /Version history/ }),
    );
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({
        panel: "open",
        tab: "versions",
      }),
    );
  });

  it("appends open tabs from window.oaDesktop.paletteProviders", async () => {
    flag(true);
    const onSelect = vi.fn();
    window.oaDesktop = {
      paletteProviders: [
        {
          id: "tabs",
          label: "Desktop tabs",
          items: () => [{ id: "t1", title: "Q4 Board Memo", onSelect }],
        },
      ],
    };
    mount("/");
    await searchBox();
    await screen.findByRole("button", { name: "Open command palette" });
    cmdK();
    const row = await screen.findByRole("option", { name: /Q4 Board Memo/ });
    expect(groupIds()).toContain("desktop-tabs");
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith(false);
  });
});

describe("Cmd/Ctrl+K and the Tiptap editor", () => {
  const editor = (selected: boolean, link = false) =>
    ({
      state: { selection: { empty: !selected } },
      isActive: (n: string) => link && n === "link",
    }) as never;
  const ev = (init: KeyboardEventInit = {}) =>
    new KeyboardEvent("keydown", { key: "k", metaKey: true, ...init });

  it("keeps Insert Link on a selection or an active link, and gives the key to the palette otherwise", async () => {
    const { editorKeepsLinkKey } = await import("../src/palette/shortcut");
    expect(editorKeepsLinkKey(editor(true), ev(), true)).toBe(true);
    expect(editorKeepsLinkKey(editor(false, true), ev(), true)).toBe(true);
    expect(editorKeepsLinkKey(editor(false), ev(), true)).toBe(false);
    expect(editorKeepsLinkKey(editor(true), ev({ shiftKey: true }), true)).toBe(
      false,
    );
    // Flag off: the editor keeps the platform shortcut.
    expect(editorKeepsLinkKey(editor(false), ev(), false)).toBe(true);
    expect(
      editorKeepsLinkKey(editor(true), ev({ shiftKey: true }), false),
    ).toBe(false);
  });

  it("does not open when the editor handled the key or the link field has focus", async () => {
    flag(true);
    mount("/");
    await searchBox();
    await screen.findByRole("button", { name: "Open command palette" });
    const pm = document.createElement("div");
    pm.addEventListener("keydown", (e) => e.preventDefault());
    document.body.append(pm);
    cmdK(pm);
    expect(dialog()).toBeNull();
    pm.remove();

    const link = document.createElement("input");
    link.setAttribute("aria-label", "Link URL");
    document.body.append(link);
    cmdK(link);
    expect(dialog()).toBeNull();
    cmdK(link, { shiftKey: true });
    expect(dialog()).toBeNull();
    link.remove();
  });
});

describe("Quick actions run the + New menu's real flows, under its gates", () => {
  const ALL = { "slides.enabled": true, "design.enabled": true };
  const openAtRest = async () => {
    await searchBox();
    await screen.findByRole("button", { name: "Open command palette" });
    cmdK();
    await screen.findAllByRole("option");
  };
  const quickRow = (name: RegExp) => screen.findByRole("option", { name });
  const queryRow = (name: RegExp) => screen.queryByRole("option", { name });
  // Quick actions beyond the first four show when the query narrows them.
  const find = async (q: string) => {
    fireEvent.change(input(), { target: { value: q } });
  };

  it("shows New Doc, New Slides, New Design and New Folder at rest when every gate is open", async () => {
    flag(true, ALL);
    mount("/");
    await openAtRest();
    for (const name of [
      /^New Doc/,
      /^New Slides/,
      /^New Design/,
      /^New Folder/,
    ])
      expect(await quickRow(name)).toBeInTheDocument();
  });

  it("hides each action its flag or access gates, as the + New menu does", async () => {
    flag(
      true,
      {
        "slides.enabled": false,
        "design.enabled": false,
        "folders.enabled": false,
      },
      "needs_paid",
    );
    mount("/");
    await openAtRest();
    await find("new");
    await wait(PALETTE_DEBOUNCE_MS);
    for (const name of [
      /^New Doc/,
      /^New Slides/,
      /^New Design/,
      /^New Folder/,
    ])
      expect(queryRow(name)).toBeNull();
    expect(queryRow(/^Upload files/)).toBeNull();
    await find("upload");
    expect(await quickRow(/^Upload files/)).toBeInTheDocument();
  });

  it("New Doc POSTs a doc and opens it", async () => {
    flag(true, ALL);
    const router = mount("/");
    const posts = calls("POST");
    await openAtRest();
    fireEvent.click(await quickRow(/^New Doc/));
    await waitFor(() =>
      expect(router.state.location.pathname).toMatch(/^\/a\//),
    );
    const made = posts.find((c) => c.path === R.artifacts);
    expect(made?.body).toMatchObject({ format: "doc", title: "Untitled" });
    expect(dialog()).toBeNull();
  });

  it("New Slides POSTs a starter deck and opens it", async () => {
    flag(true, ALL);
    const router = mount("/");
    const posts = calls("POST");
    await openAtRest();
    fireEvent.click(await quickRow(/^New Slides/));
    await waitFor(() =>
      expect(router.state.location.pathname).toMatch(/^\/a\//),
    );
    expect(posts.find((c) => c.path === R.artifacts)?.body).toMatchObject({
      format: "slides",
      title: "Untitled slides",
    });
  });

  it("New Design POSTs /api/v1/design and opens the canvas", async () => {
    flag(true, ALL);
    const bodies: unknown[] = [];
    server.use(
      http.post("*/api/v1/design", async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(
          {
            format: "design",
            id: "DsgPalette000001",
            version: 1,
            url: "https://example.test/a/DsgPalette000001",
          },
          { status: 201 },
        );
      }),
    );
    const router = mount("/");
    await openAtRest();
    fireEvent.click(await quickRow(/^New Design/));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/a/DsgPalette000001"),
    );
    expect(bodies[0]).toMatchObject({
      title: "Untitled design",
      template: "blank",
    });
  });

  it("New Folder opens the Library's New folder dialog", async () => {
    flag(true, ALL);
    mount("/");
    await openAtRest();
    fireEvent.click(await quickRow(/^New Folder/));
    expect(await screen.findByLabelText("Folder name")).toBeInTheDocument();
    expect(dialog()).toBeNull();
  });

  it("Upload files opens the Library's file picker", async () => {
    flag(true, ALL);
    mount("/");
    await openAtRest();
    const picker = await screen.findByTestId("sidebar-create-upload-files");
    const click = vi.spyOn(picker, "click");
    await find("upload");
    fireEvent.click(await quickRow(/^Upload files/));
    expect(click).toHaveBeenCalledOnce();
  });
});
