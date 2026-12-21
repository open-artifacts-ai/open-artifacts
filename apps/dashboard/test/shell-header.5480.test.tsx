// #5480: App Shell header owns safe-area-inset-top and stays reachable when
// iOS standalone PWAs resume or dismiss Search/Sheets/keyboards.
import { fixtures } from "@oa/shared/mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeQueryClient } from "../src/api/queryClient";
import { RedirectProvider } from "../src/auth/redirect";
import {
  reconcileShellHeader,
  syncShellHeaderVvTop,
  useShellHeaderRecovery,
} from "../src/layout/shellHeader";
import { createAppRouter } from "../src/router";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const makeVv = (opts: {
  height?: number;
  offsetTop?: number;
  scale?: number;
}) => {
  const vv = new EventTarget() as EventTarget & {
    height: number;
    offsetTop: number;
    scale: number;
  };
  vv.height = opts.height ?? 844;
  vv.offsetTop = opts.offsetTop ?? 0;
  vv.scale = opts.scale ?? 1;
  Object.defineProperty(window, "visualViewport", {
    value: vv,
    configurable: true,
  });
  return vv;
};

describe("reconcileShellHeader (#5480)", () => {
  let scrollTop = 0;
  let scrollLeft = 0;
  let scrollTo: ReturnType<typeof vi.fn>;
  let header: HTMLElement;
  let headerTop = 0;

  beforeEach(() => {
    scrollTop = 0;
    scrollLeft = 0;
    headerTop = 0;
    vi.stubGlobal("innerHeight", 844);
    Object.defineProperty(document.documentElement, "scrollTop", {
      get: () => scrollTop,
      configurable: true,
    });
    Object.defineProperty(document.documentElement, "scrollLeft", {
      get: () => scrollLeft,
      configurable: true,
    });
    Object.defineProperty(document, "scrollingElement", {
      value: document.documentElement,
      configurable: true,
    });
    scrollTo = vi.fn((x: number, y: number) => {
      scrollLeft = x;
      scrollTop = y;
    });
    vi.stubGlobal("scrollTo", scrollTo);
    header = document.createElement("header");
    header.style.position = "sticky";
    header.getBoundingClientRect = () =>
      ({
        top: headerTop,
        bottom: headerTop + 107,
        left: 0,
        right: 390,
        width: 390,
        height: 107,
        x: 0,
        y: headerTop,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.innerHTML = "";
    document.body.append(header);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Object.defineProperty(window, "visualViewport", {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
  });

  it("clears a stale negative rubber-band scroll offset", () => {
    makeVv({ offsetTop: 0 });
    scrollTop = -48;
    expect(reconcileShellHeader(header)).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    expect(scrollTop).toBe(0);
  });

  it("pins the sticky header to a stale visualViewport.offsetTop and clears it once settled", () => {
    const vv = makeVv({ offsetTop: 80, scale: 1, height: 844 });
    headerTop = 80;
    expect(reconcileShellHeader(header)).toBe(true);
    expect(header.style.getPropertyValue("--oa-shell-vv-top")).toBe("80px");
    expect(scrollTo).not.toHaveBeenCalled();

    vv.offsetTop = 0;
    headerTop = 0;
    expect(reconcileShellHeader(header)).toBe(true);
    expect(header.style.getPropertyValue("--oa-shell-vv-top")).toBe("");
  });

  it("re-syncs scroll when the sticky header is stranded above the visual top edge", () => {
    makeVv({ offsetTop: 0, scale: 1, height: 844 });
    scrollTop = 240;
    headerTop = -48;
    expect(reconcileShellHeader(header)).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith(0, 240);
  });

  it("leaves normal scrolling, desktop static header, pinch zoom, and open keyboard alone", () => {
    makeVv({ offsetTop: 0, scale: 1, height: 844 });
    scrollTop = 400;
    headerTop = 0;
    expect(reconcileShellHeader(header)).toBe(false);
    expect(scrollTo).not.toHaveBeenCalled();

    // Pinch-zoomed: do not shift header.
    makeVv({ offsetTop: 120, scale: 2, height: 422 });
    headerTop = -20;
    expect(reconcileShellHeader(header)).toBe(false);
    expect(header.style.getPropertyValue("--oa-shell-vv-top")).toBe("");

    // Open keyboard: do not fight iOS panning or clear negative scrollTop.
    makeVv({ offsetTop: 80, scale: 1, height: 500 });
    scrollTop = -32;
    headerTop = 0;
    expect(reconcileShellHeader(header)).toBe(false);
    expect(header.style.getPropertyValue("--oa-shell-vv-top")).toBe("");
    expect(scrollTo).not.toHaveBeenCalled();
    scrollTop = 0;

    // Desktop static header: removes stale var and does nothing else.
    header.style.position = "static";
    header.style.setProperty("--oa-shell-vv-top", "40px");
    makeVv({ offsetTop: 40, scale: 1, height: 844 });
    expect(reconcileShellHeader(header)).toBe(true);
    expect(header.style.getPropertyValue("--oa-shell-vv-top")).toBe("");
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("recovers on pageshow, visibilitychange, orientationchange, visualViewport, and input focusout", () => {
    vi.useFakeTimers();
    const vv = makeVv({ offsetTop: 0, scale: 1, height: 844 });
    let capturedHeader: HTMLElement | null = null;
    function Harness() {
      const ref = useRef<HTMLElement>(null);
      useShellHeaderRecovery(ref);
      return (
        <div>
          <header
            ref={(el) => {
              ref.current = el;
              if (el) {
                capturedHeader = el;
                el.style.position = "sticky";
                el.getBoundingClientRect = () =>
                  ({
                    top: headerTop,
                    bottom: headerTop + 107,
                    left: 0,
                    right: 390,
                    width: 390,
                    height: 107,
                    x: 0,
                    y: headerTop,
                    toJSON: () => ({}),
                  }) as DOMRect;
              }
            }}
          />
          <input type="search" aria-label="Search" />
        </div>
      );
    }

    const { unmount } = render(<Harness />);
    expect(capturedHeader).not.toBeNull();

    // Resume via visibilitychange (delayed offsetTop settles next frame).
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
    vv.offsetTop = 64;
    headerTop = 64;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(
      (capturedHeader as unknown as HTMLElement).style.getPropertyValue(
        "--oa-shell-vv-top",
      ),
    ).toBe("64px");

    // Reset via pageshow.
    vv.offsetTop = 0;
    headerTop = 0;
    act(() => {
      window.dispatchEvent(new Event("pageshow"));
    });
    expect(
      (capturedHeader as unknown as HTMLElement).style.getPropertyValue(
        "--oa-shell-vv-top",
      ),
    ).toBe("");

    // Input focusout triggers recovery on next frame too.
    const input = screen.getByRole("searchbox", { name: "Search" });
    act(() => {
      input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    vv.offsetTop = 44;
    headerTop = 44;
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(
      (capturedHeader as unknown as HTMLElement).style.getPropertyValue(
        "--oa-shell-vv-top",
      ),
    ).toBe("44px");

    unmount();
    expect(
      (capturedHeader as unknown as HTMLElement).style.getPropertyValue(
        "--oa-shell-vv-top",
      ),
    ).toBe("");
  });

  it("visualViewport scroll only syncs --oa-shell-vv-top without calling scrollTo or getBoundingClientRect", () => {
    const vv = makeVv({ offsetTop: 0, scale: 1, height: 844 });
    let capturedHeader: HTMLElement | null = null;
    const getRect = vi.fn(
      () =>
        ({
          top: -48,
          bottom: 59,
          left: 0,
          right: 390,
          width: 390,
          height: 107,
          x: 0,
          y: -48,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    function Harness() {
      const ref = useRef<HTMLElement>(null);
      useShellHeaderRecovery(ref);
      return (
        <header
          ref={(el) => {
            ref.current = el;
            if (el) {
              capturedHeader = el;
              el.style.position = "sticky";
              el.getBoundingClientRect = getRect;
            }
          }}
        />
      );
    }

    const { unmount } = render(<Harness />);
    scrollTo.mockClear();
    getRect.mockClear();

    // Rubber-band overscroll (scrollTop < 0) with visualViewport scroll event.
    scrollTop = -48;
    vv.offsetTop = 24;
    act(() => {
      vv.dispatchEvent(new Event("scroll"));
    });
    expect(
      (capturedHeader as unknown as HTMLElement).style.getPropertyValue(
        "--oa-shell-vv-top",
      ),
    ).toBe("24px");
    expect(scrollTo).not.toHaveBeenCalled();
    expect(getRect).not.toHaveBeenCalled();
    expect(scrollTop).toBe(-48);

    // Direct sync helper also leaves scroll untouched.
    vv.offsetTop = 0;
    expect(syncShellHeaderVvTop(capturedHeader)).toBe(true);
    expect(
      (capturedHeader as unknown as HTMLElement).style.getPropertyValue(
        "--oa-shell-vv-top",
      ),
    ).toBe("");
    expect(scrollTo).not.toHaveBeenCalled();
    expect(getRect).not.toHaveBeenCalled();
    unmount();
  });
});

describe("AppLayout header and main markers (#5480)", () => {
  afterEach(() => vi.unstubAllGlobals());

  const mountRoute = async (
    path: string,
    status: "member" | "anon" | "error",
  ) => {
    vi.stubGlobal("fetch", async () => {
      if (status === "anon")
        return json({ error: { code: "unauthorized", message: "no" } }, 401);
      if (status === "error")
        return json({ error: { code: "internal", message: "boom" } }, 500);
      const me = structuredClone(fixtures.me);
      me.user.role = "member";
      return json(me);
    });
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
  };

  it("marks App Shell header and main so #oa-main does not double-pad", async () => {
    await mountRoute("/", "member");
    await screen.findAllByRole("link", { name: "Settings" });
    const header = document.querySelector("header.oa-shell-header");
    const main = document.getElementById("oa-main");
    expect(header).not.toBeNull();
    expect(main).not.toBeNull();
    expect(main?.hasAttribute("data-shell-main")).toBe(true);
    expect(main?.classList.contains("oa-bare")).toBe(false);
  });

  it("keeps non-shell routes (/sign-in, /no-access, error) without data-shell-main", async () => {
    vi.stubGlobal("fetch", async () =>
      json({ error: { code: "unauthorized", message: "no" } }, 401),
    );
    for (const path of ["/sign-in", "/no-access"]) {
      const { unmount } = render(
        <QueryClientProvider client={makeQueryClient()}>
          <RedirectProvider value={vi.fn()}>
            <RouterProvider
              router={createAppRouter(
                createMemoryHistory({ initialEntries: [path] }),
              )}
            />
          </RedirectProvider>
        </QueryClientProvider>,
      );
      await waitFor(() =>
        expect(document.getElementById("oa-main")).not.toBeNull(),
      );
      const main = document.getElementById("oa-main");
      expect(main?.hasAttribute("data-shell-main")).toBe(false);
      expect(main?.classList.contains("oa-bare")).toBe(false);
      unmount();
    }

    await mountRoute("/", "error");
    await waitFor(() =>
      expect(
        screen.getByText("Couldn't load your account"),
      ).toBeInTheDocument(),
    );
    const errMain = document.getElementById("oa-main");
    expect(errMain?.hasAttribute("data-shell-main")).toBe(false);
  });

  it("leaves viewer route (#oa-main.oa-bare) untouched", async () => {
    await mountRoute("/a/Cd5fGhJkLm6nPqRs", "member");
    await waitFor(() =>
      expect(document.querySelector("#oa-main.oa-bare")).not.toBeNull(),
    );
    expect(document.querySelector("header.oa-shell-header")).toBeNull();
    expect(
      document.getElementById("oa-main")?.hasAttribute("data-shell-main"),
    ).toBe(false);
  });
});
