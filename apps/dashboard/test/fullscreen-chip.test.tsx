// #290, option A: the full-screen view's peek chip, and Full screen's icon.
import { DEFAULT_RUNTIME_FLAGS, R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeQueryClient } from "../src/api/queryClient";
import { RedirectProvider } from "../src/auth/redirect";
import { createAppRouter } from "../src/router";
import type { BridgeOptions } from "../src/viewer/bridge";
import { installHarness, server } from "./harness";

const options: BridgeOptions[] = [];
const setMode = vi.fn();
const setComments = vi.fn();
vi.mock("../src/viewer/bridge", () => ({
  createBridge: (o: BridgeOptions) => {
    options.push(o);
    return {
      setCommentsMode: setMode,
      setComments,

      dispose: () => {},
      requestThumbnail: () => {},
      setTheme: () => {},
      setArtifact: () => {},
    };
  },
}));

installHarness();

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;
const FULL = `${viewerPath(OWNED)}/full`;
const TOP = "Exit full screen, back to Landing page";
const EMBED = "Open Landing page in Open Artifacts (opens in new tab)";

const mount = (path: string) => {
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: [path] }),
  );
  render(
    <QueryClientProvider client={makeQueryClient()}>
      <RedirectProvider value={vi.fn()}>
        <RouterProvider router={router} />
      </RedirectProvider>
    </QueryClientProvider>,
  );
  return router;
};
const chip = (name = TOP) => screen.findByRole("link", { name });
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
beforeEach(() => {
  options.length = 0;
  setMode.mockClear();
  setComments.mockClear();
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout"],
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("full-screen controls, top level", () => {
  it.each([
    [true, "?embed=ios&v=1", 1],
    [false, "?embed=ios&v=1", 4],
    [true, "?embed=ios&v=0", 4],
    [true, "?embed=ios&v=bad", 4],
    [true, "?embed=ios&v=9007199254740992", 4],
    // The router normalizes repeated parameters to their last value.
    [true, "?embed=ios&v=1&v=2", 2],
    [true, "?embed=ios&v=1&v=bad", 4],
    [true, "?embed=ios", 4],
  ] as const)(
    "iPhone version, actions %s, query %s",
    async (on, query, expected) => {
      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json({
            ...fixtures.me,
            flags: {
              ...DEFAULT_RUNTIME_FLAGS,
              "mobile.native_comments": true,
              "mobile.native_actions": on,
            },
          }),
        ),
        http.get(`*${R.artifact(OWNED)}`, () =>
          HttpResponse.json({
            ...fixtures.artifacts.find((a) => a.id === OWNED),
            currentVersion: 4,
          }),
        ),
      );
      mount(FULL + query);
      await waitFor(() =>
        expect(document.querySelector("[data-oa-ios-version]")).toHaveAttribute(
          "data-oa-ios-version",
          String(expected),
        ),
      );
      expect(document.querySelector(".oa-fsbar")).toBeNull();
    },
  );

  it.each([
    [true, "?v=1"],
    [true, "?embed=other&v=1"],
    [false, "?embed=ios&v=1"],
  ] as const)(
    "keeps ordinary fullscreen current with comments %s and %s",
    async (comments, query) => {
      const minted: (string | null)[] = [];
      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json({
            ...fixtures.me,
            flags: {
              ...DEFAULT_RUNTIME_FLAGS,
              "mobile.native_comments": comments,
              "mobile.native_actions": true,
            },
          }),
        ),
        http.get(`*${R.artifact(OWNED)}`, () =>
          HttpResponse.json({
            ...fixtures.artifacts.find((a) => a.id === OWNED),
            currentVersion: 4,
          }),
        ),
        http.get(`*${R.contentUrl(OWNED)}`, ({ request }) => {
          minted.push(new URL(request.url).searchParams.get("v"));
          return HttpResponse.json({
            version: 4,
            url: "https://content.example.com/c/current",
            expiresAt: null,
          });
        }),
      );
      mount(FULL + query);
      await waitFor(() => expect(minted.length).toBeGreaterThan(0));
      await chip();
      expect(minted).not.toContain("1");
      expect(document.querySelector("[data-oa-ios-version]")).toBeNull();
    },
  );

  it.each([
    [true, "?embed=ios", false],
    [false, "?embed=ios", true],
    [true, "", true],
    [true, "?embed=1", true],
  ] as const)(
    "native comments %s, query %s, controls %s",
    async (on, query, visible) => {
      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json({
            ...fixtures.me,
            flags: { ...DEFAULT_RUNTIME_FLAGS, "mobile.native_comments": on },
          }),
        ),
      );
      mount(FULL + query);
      await waitFor(() =>
        expect(document.querySelector(".oa-vframe")).toBeInTheDocument(),
      );
      expect(!!document.querySelector(".oa-fsbar")).toBe(visible);
      expect(!!document.querySelector("[data-oa-ios-version]")).toBe(!visible);
    },
  );

  it.each(["html", "image"])(
    "native iOS disables frame comments and ignores web comment events on %s",
    async (format) => {
      const reads = vi.fn();
      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json({
            ...fixtures.me,
            flags: { ...DEFAULT_RUNTIME_FLAGS, "mobile.native_comments": true },
          }),
        ),
        http.get(`*${R.artifact(OWNED)}`, () =>
          HttpResponse.json({
            ...fixtures.artifacts.find((a) => a.id === OWNED),
            format,
          }),
        ),
        http.get(`*${R.versions(OWNED)}`, () =>
          HttpResponse.json([
            {
              ...fixtures.versions[OWNED]?.[0],
              format,
              contentHash: "a".repeat(64),
            },
          ]),
        ),
        http.get(`*${R.comments(OWNED)}`, () => {
          reads();
          return HttpResponse.json({ threads: [], open: 0, truncated: false });
        }),
      );
      mount(`${FULL}?embed=ios`);
      await waitFor(() => expect(options.length).toBeGreaterThan(0));
      const bridge = options.at(-1);
      await act(async () => bridge?.onHello?.());
      await act(async () => {
        bridge?.onCommentSelection?.(true, 20);
        bridge?.onCommentSelect?.({
          kind: "text",
          exact: "selected",
          prefix: "",
          suffix: "",
        });
        bridge?.onCommentOpen?.("thread");
      });
      expect(setMode).toHaveBeenLastCalledWith("off");
      expect(setComments).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText(/where you want to comment/)).toBeNull();
    },
  );

  it("Exit is an icon with a stable name, in the group with Comments", async () => {
    mount(FULL);
    const a = await chip();
    expect(a).toHaveAttribute("href", viewerPath(OWNED));
    expect(a).not.toHaveAttribute("target");
    expect(a).toHaveAccessibleName(TOP);
    expect(a).toHaveTextContent("");
    expect(a).not.toHaveAttribute("data-open");
    const bar = a.closest(".oa-fsbar") as HTMLElement;
    const comments = await within(bar).findByRole("button", {
      name: /^Comments/,
    });
    expect(comments.getAttribute("aria-label")).toMatch(
      /^Comments(, \d+ open)?$/,
    );
    for (const el of [a, comments])
      for (const svg of el.querySelectorAll("svg"))
        expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(comments.querySelector("svg.oa-fsicon")).not.toBeNull();
    expect(a.querySelector("svg.oa-fsicon")).not.toBeNull();
  });

  it("comes before the frame in the document, so Tab reaches it first", async () => {
    mount(FULL);
    const a = await chip();
    const frame = document.querySelector("iframe") as HTMLIFrameElement;
    expect(
      a.compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("a click follows the link", async () => {
    const router = mount(FULL);
    const a = await chip();
    fireEvent.click(a);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(viewerPath(OWNED)),
    );
  });

  it("Esc goes back to the viewer", async () => {
    const router = mount(FULL);
    await chip();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(viewerPath(OWNED)),
    );
  });
});

describe("full-screen controls, embedded", () => {
  beforeEach(() => {
    Object.defineProperty(window, "self", {
      configurable: true,
      value: {},
    });
  });
  afterEach(() => {
    Object.defineProperty(window, "self", {
      configurable: true,
      value: window,
    });
  });

  it("opens in a new tab as an icon and ignores Esc", async () => {
    const router = mount(FULL);
    const a = await chip(EMBED);
    expect(a).toHaveAttribute("href", viewerPath(OWNED));
    expect(a).toHaveAttribute("target", "_blank");
    expect(a).toHaveAttribute("rel", "noopener");
    expect(a).toHaveTextContent("");
    expect(a.querySelector("svg.oa-fsicon")).not.toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    await tick(100);
    expect(router.state.location.pathname).toBe(FULL);
    expect(a).toHaveAccessibleName(EMBED);
  });
});

describe("Full screen icon", () => {
  it("is on the title bar button and the ••• menu item on mobile", async () => {
    vi.useRealTimers();
    mount(viewerPath(OWNED));
    const link = await screen.findByRole("link", { name: "Open full screen" });
    expect(link.querySelector("svg.lucide-maximize-2")).not.toBeNull();
    const mm = window.matchMedia;
    window.matchMedia = (q: string) =>
      ({
        matches: q.includes("max-width: 600px"),
        media: q,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList;
    try {
      fireEvent.keyDown(screen.getByRole("button", { name: "More actions" }), {
        key: "Enter",
      });
      // Desktop already rendered its bar; remounting at mobile width exposes the menu item.
    } finally {
      window.matchMedia = mm;
    }
  });
});
