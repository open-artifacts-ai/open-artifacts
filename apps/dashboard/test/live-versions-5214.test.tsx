// #5214: auto-reload on new artifact versions after clicking, Ask picks, and
// completed comments; real dirty-input / composer / selection safety; wake
// reconnects; and TopNavV2 live status ("Updated to vN").
import {
  DEFAULT_RUNTIME_FLAGS,
  R,
  VIEWER_TOP_NAV_V2_FLAG,
  viewerPath,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeQueryClient } from "../src/api/queryClient";
import { TopNavV2 } from "../src/viewer/TopNavV2";
import { DEBOUNCE_MS } from "../src/viewer/useLiveVersions";
import { installClock, settle } from "./clock";
import { arts, events, installHarness, mount, server } from "./harness";

installHarness();
installClock();

const idOf = (title: string) =>
  (arts.find((a) => a.title === title) as { id: string }).id;
const OWNED = idOf("Landing page"); // v2 current
const FOUND_LANDING = fixtures.artifacts.find(
  (a) => a.title === "Landing page",
);
if (!FOUND_LANDING) throw new Error("Missing Landing page fixture");
const LANDING = FOUND_LANDING;

const frames = () => [...document.querySelectorAll("iframe")];
const frame = (...exclude: HTMLIFrameElement[]) =>
  waitFor(
    () => {
      const f = frames().find((x) => x.src && !exclude.includes(x));
      if (!f) throw new Error("no loaded iframe");
      return f;
    },
    { timeout: 3_000 },
  );
const nonceOf = (f: HTMLIFrameElement) => /#oa=([\w-]{22})$/.exec(f.src)?.[1];

function postFromFrame(f: HTMLIFrameElement, data: Record<string, unknown>) {
  const w = f.contentWindow as Window;
  const spy = vi.spyOn(w, "postMessage").mockImplementation(() => {});
  spy.mockClear();
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { oa: 1, nonce: nonceOf(f), ...data },
        origin: "null",
        source: w,
      }),
    );
  });
  return spy;
}

async function openViewer(
  path: string,
  { hosted = false, topNavV2 = false } = {},
) {
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        instance: { ...fixtures.me.instance, hosted },
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          [VIEWER_TOP_NAV_V2_FLAG]: topNavV2,
        },
      }),
    ),
  );
  mount(path);
  const f = await frame();
  fireEvent.load(f);
  postFromFrame(f, { type: "hello", protocol: 16, kind: "html" });
  await waitFor(() => expect(events.connections(OWNED)).toBe(1));
  return f;
}

const publish = (id = OWNED) =>
  act(() =>
    fetch(R.versions(id), {
      method: "POST",
      headers: {
        "X-OA-Request": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ id, format: "html", content: "<p>next</p>" }),
    }).then((r) => {
      if (!r.ok) throw new Error(`publish failed: ${r.status}`);
    }),
  );

describe("live version auto-reload (#5214)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { label: "self-hosted (TitleBar)", hosted: false, topNavV2: false },
    { label: "hosted (TopNavV2)", hosted: true, topNavV2: true },
  ])(
    "$label: clicks, completed text selection, and comment submission still auto-swap v2 -> v3 -> v4 with scroll preserved",
    async ({ hosted, topNavV2 }) => {
      const first = await openViewer(viewerPath(OWNED), { hosted, topNavV2 });

      // Simulate clicking inside the frame (iframe focus + window blur), scrolling,
      // highlighting text (engaged: true -> false), and clicking an Ask option outside.
      first.focus();
      act(() => {
        window.dispatchEvent(new Event("blur"));
      });
      postFromFrame(first, { type: "scroll", top: 420, max: 1800 });
      postFromFrame(first, { type: "engaged", engaged: true });
      postFromFrame(first, { type: "engaged", engaged: false });
      await settle(50);

      // Agent publishes v3 -> must auto-swap cleanly and preserve scroll position!
      await publish();
      const v3 = await frame(first);
      expect(v3.closest("[data-preload]")?.getAttribute("data-preload")).toBe(
        "true",
      );
      fireEvent.load(v3);
      const sentV3 = postFromFrame(v3, {
        type: "hello",
        protocol: 16,
        kind: "html",
      });
      await waitFor(() =>
        expect(sentV3).toHaveBeenCalledWith(
          { oa: 1, type: "scroll.to", top: 420, max: 1800 },
          "*",
        ),
      );
      expect(await screen.findByText("Updated to v3")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "New version" })).toBeNull();
      expect(screen.queryByRole("button", { name: /View version/ })).toBeNull();
      await waitFor(() => expect(frames()).toEqual([v3]));

      // Now user interacts again on v3 (click/focus + completed selection) and agent publishes v4.
      v3.focus();
      act(() => {
        window.dispatchEvent(new Event("blur"));
      });
      postFromFrame(v3, { type: "scroll", top: 900, max: 2000 });
      postFromFrame(v3, { type: "engaged", engaged: true });
      postFromFrame(v3, { type: "engaged", engaged: false });
      await settle(50);

      await publish();
      const v4 = await frame(v3);
      fireEvent.load(v4);
      const sentV4 = postFromFrame(v4, {
        type: "hello",
        protocol: 16,
        kind: "html",
      });
      await waitFor(() =>
        expect(sentV4).toHaveBeenCalledWith(
          { oa: 1, type: "scroll.to", top: 900, max: 2000 },
          "*",
        ),
      );
      expect(await screen.findByText("Updated to v4")).toBeTruthy();
      await waitFor(() => expect(frames()).toEqual([v4]));
    },
  );

  it("holds cleanly during active composer, active text selection, open menu, or dirty form input; subsequent publish swaps once safe", async () => {
    const first = await openViewer(viewerPath(OWNED), {
      hosted: true,
      topNavV2: true,
    });

    // 1) Active comment composer with unsent text ([data-oa-composing]) holds v3.
    const composer = document.createElement("div");
    composer.setAttribute("data-oa-composing", "");
    document.body.append(composer);
    try {
      await publish(); // v3
      expect(
        await screen.findByRole(
          "button",
          { name: "New version" },
          { timeout: 3_000 },
        ),
      ).toBeTruthy();
      // TopNavV2 must NOT duplicate TitleLive's "v3 available · View" chip.
      expect(
        screen.queryByRole("button", { name: "View version 3" }),
      ).toBeNull();
      expect(frames()).toEqual([first]);
    } finally {
      composer.remove();
    }

    // 2) Active text selection (engaged: true) still holds v4.
    postFromFrame(first, { type: "engaged", engaged: true });
    await publish(); // v4
    await settle(DEBOUNCE_MS + 100);
    expect(frames()).toEqual([first]);
    expect(screen.getByRole("button", { name: "New version" })).toBeTruthy();

    // 3) Once selection collapses (engaged: false) and composer is closed, next publish (v5) auto-swaps!
    postFromFrame(first, { type: "engaged", engaged: false });
    await publish(); // v5
    const v5 = await frame(first);
    fireEvent.load(v5);
    postFromFrame(v5, { type: "hello", protocol: 16, kind: "html" });
    expect(await screen.findByText("Updated to v5")).toBeTruthy();
    await waitFor(() => expect(frames()).toEqual([v5]));
    expect(screen.queryByRole("button", { name: "New version" })).toBeNull();

    // 4) Dirty form input inside v5 (runtime interacted from input/change) holds v6.
    postFromFrame(v5, { type: "interacted" });
    await publish(); // v6
    expect(
      await screen.findByRole(
        "button",
        { name: "New version" },
        { timeout: 3_000 },
      ),
    ).toBeTruthy();
    expect(frames()).toEqual([v5]);
  });

  it("rapid v2 -> v3 -> v4 publish waits for v3 hello and auto-swaps all the way to v4", async () => {
    const first = await openViewer(viewerPath(OWNED), {
      hosted: true,
      topNavV2: true,
    });

    await publish(); // v3 starts preloading
    const v3 = await frame(first);

    // v4 publishes while v3 is still preloading -> parks in deferred.
    await publish(); // v4
    await settle(DEBOUNCE_MS + 100);

    // v3 iframe loads before its runtime sends hello.
    fireEvent.load(v3);
    expect(await screen.findByText("Updated to v3")).toBeTruthy();
    await settle(50);
    // Must not have prematurely flipped to "New version" while waiting for v3's hello!
    expect(screen.queryByRole("button", { name: "New version" })).toBeNull();

    // v3 sends hello -> v4 immediately preloads and auto-swaps!
    postFromFrame(v3, { type: "hello", protocol: 16, kind: "html" });
    const v4 = await frame(first, v3);
    fireEvent.load(v4);
    postFromFrame(v4, { type: "hello", protocol: 16, kind: "html" });
    expect(await screen.findByText("Updated to v4")).toBeTruthy();
    await waitFor(() => expect(frames()).toEqual([v4]));
  });

  it("onWake catches up missed versions after network/online restore and auto-swaps cleanly", async () => {
    const first = await openViewer(viewerPath(OWNED), {
      hosted: true,
      topNavV2: true,
    });

    // Simulate a newer version published on the server while the tab missed the push.
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({ ...LANDING, currentVersion: 3 }),
      ),
    );

    act(() => {
      window.dispatchEvent(new Event("online"));
    });

    const v3 = await frame(first);
    fireEvent.load(v3);
    postFromFrame(v3, { type: "hello", protocol: 16, kind: "html" });
    expect(await screen.findByText("Updated to v3")).toBeTruthy();
    await waitFor(() => expect(frames()).toEqual([v3]));
  });

  it("holds auto-swap during Ask Undo-Send grace period (.ask-undo .snack:not(.sent)) so unconfirmed approvals are never force-sent", async () => {
    const first = await openViewer(viewerPath(OWNED), {
      hosted: true,
      topNavV2: true,
    });

    const undoWrap = document.createElement("div");
    undoWrap.className = "ask-undo";
    const snack = document.createElement("div");
    snack.className = "snack";
    undoWrap.append(snack);
    document.body.append(undoWrap);

    try {
      // Unconfirmed Ask approval in 5s Undo-Send window -> must HOLD v3, never unmount Ask card!
      await publish(); // v3
      expect(
        await screen.findByRole(
          "button",
          { name: "New version" },
          { timeout: 3_000 },
        ),
      ).toBeTruthy();
      expect(frames()).toEqual([first]);

      // Once marked .sent (grace period elapsed and server confirmed), next publish (v4) auto-swaps!
      snack.classList.add("sent");
      await publish(); // v4
      const v4 = await frame(first);
      fireEvent.load(v4);
      postFromFrame(v4, { type: "hello", protocol: 16, kind: "html" });
      expect(await screen.findByText("Updated to v4")).toBeTruthy();
      await waitFor(() => expect(frames()).toEqual([v4]));
    } finally {
      undoWrap.remove();
    }
  });
});

describe("TopNavV2 updated version chip & live slot rendering (#5214 / #5223)", () => {
  function renderTopNavV2(props: Partial<Parameters<typeof TopNavV2>[0]> = {}) {
    const qc = makeQueryClient();
    const rootRoute = createRootRoute({
      component: () => (
        <TopNavV2
          artifact={LANDING}
          version={3}
          explicitVersion={false}
          authed={true}
          onShare={vi.fn()}
          onPrint={vi.fn()}
          versionsOpen={false}
          onVersions={vi.fn()}
          swapped={{ version: 3, prev: 2 }}
          onClearSwapped={vi.fn()}
          live={<span>Doc synced</span>}
          {...props}
        />
      ),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    return render(
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  it("renders Updated to vN once via [data-versions-chip].vchip.updated on desktop and DocState in Bar 1", async () => {
    renderTopNavV2();
    const bar1 = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-topnav-bar1]");
      if (!el) throw new Error("Missing Bar 1");
      return el;
    });
    expect(within(bar1).getByText("Doc synced")).toBeTruthy();
    expect(within(bar1).queryByText("Updated to v3")).toBeNull();
    const chip = document.querySelector<HTMLElement>("[data-versions-chip]");
    expect(chip).not.toBeNull();
    expect(chip?.className).toContain("vchip");
    expect(chip?.className).toContain("updated");
    expect(chip?.textContent).toContain("Updated to v3");
    expect(screen.getAllByText(/Updated to v3/)).toHaveLength(1);
  });

  it("renders Updated to vN via [data-versions-chip].vchip.updated in mobile bar at 390px", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (q: string) =>
        ({
          matches: q === "(max-width: 600px)" || q === "(max-width: 599.98px)",
          media: q,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    try {
      renderTopNavV2();
      const mob = await waitFor(() => {
        const el = document.querySelector<HTMLElement>("[data-topnav-mobile]");
        if (!el) throw new Error("Missing mobile bar");
        return el;
      });
      const chip = mob.querySelector<HTMLElement>("[data-versions-chip]");
      expect(chip).not.toBeNull();
      expect(chip?.className).toContain("updated");
      expect(chip?.textContent).toContain("Updated to v3");
      expect(within(mob).getByText("Doc synced")).toBeTruthy();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("renders live (DocState) and single Updated chip in Bar 2 when embedded (tray viewer)", async () => {
    renderTopNavV2({
      embedded: {
        controls: null,
        openFull: null,
      },
    });
    const bar2 = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-topnav-bar2]");
      if (!el) throw new Error("Missing Bar 2");
      return el;
    });
    expect(within(bar2).getByText("Doc synced")).toBeTruthy();
    const chip = bar2.querySelector<HTMLElement>("[data-versions-chip]");
    expect(chip).not.toBeNull();
    expect(chip?.className).toContain("updated");
    expect(chip?.textContent).toContain("Updated to v3");
    expect(screen.getAllByText(/Updated to v3/)).toHaveLength(1);
  });
});
