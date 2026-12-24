import { DASHBOARD_AUTO_RELOAD_FLAG, STALE_TAB_RELOAD_FLAG } from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory } from "@tanstack/react-router";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_RELOAD_ATTEMPTED,
  apiFetch,
  dashboardBuild,
  PRELOAD_FAILURE,
  readAutoReloadAttempted,
  recordAutoReloadAttempt,
} from "../src/api/dashboardBuild";
import { qk } from "../src/api/queries";
import {
  HIDDEN_GRACE_MS,
  installAutoReload,
  shouldSuppressStaleNotice,
  VISIBLE_FALLBACK_MS,
} from "../src/layout/autoReload";
import { StaleTabNotice } from "../src/layout/StaleTabNotice";
import { saveCommentDraft } from "../src/viewer/comments/draftStorage";
import { dropLost, putLost } from "../src/viewer/comments/lostPosts";

let hiddenValue = false;
let nextBuildMinor = 1;
const nextBuild = () => `999.0.${nextBuildMinor++}`;

function setHidden(hidden: boolean) {
  hiddenValue = hidden;
  document.dispatchEvent(new Event("visibilitychange"));
}

function stubLocation() {
  const reload = vi.fn();
  const assign = vi.fn();
  const loc = {
    href: "https://app.test/library",
    origin: "https://app.test",
    pathname: "/library",
    search: "",
    hash: "",
    reload,
    assign,
  };
  vi.stubGlobal("location", loc);
  return { reload, assign, loc };
}

beforeEach(() => {
  vi.useFakeTimers();
  hiddenValue = false;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hiddenValue,
  });
  sessionStorage.clear();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(100, 300, 255, 46),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("auto-reload helpers (#5739)", () => {
  it("persists and reads sessionStorage loop guard safely when storage throws", () => {
    expect(readAutoReloadAttempted()).toBeNull();
    expect(recordAutoReloadAttempt("1.2.3")).toBe(true);
    expect(readAutoReloadAttempted()).toBe("1.2.3");
    expect(shouldSuppressStaleNotice("1.2.3", null)).toBe(false);
    expect(shouldSuppressStaleNotice("1.2.4", null)).toBe(true);
    expect(shouldSuppressStaleNotice(PRELOAD_FAILURE, null)).toBe(false);
    expect(shouldSuppressStaleNotice("1.2.4", "1.2.4")).toBe(false);
    expect(shouldSuppressStaleNotice(null, null)).toBe(false);

    vi.stubGlobal("sessionStorage", {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
    });
    expect(readAutoReloadAttempted()).toBeNull();
    expect(recordAutoReloadAttempt("1.2.5")).toBe(false);
  });
});

describe("installAutoReload controller (#5739)", () => {
  it("silently reloads a hidden tab after 15s when safe and records sessionStorage", () => {
    const client = new QueryClient();
    const reload = vi.fn();
    const assign = vi.fn();
    const onFallback = vi.fn();
    hiddenValue = true;

    const stop = installAutoReload({
      build: "2.0.1",
      client,
      getViewerId: () => "reader",
      onFallback,
      monitor: { snapshot: () => "2.0.1" },
      reload,
      assign,
    });

    vi.advanceTimersByTime(HIDDEN_GRACE_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBeNull();

    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBe("2.0.1");
    expect(assign).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    stop();
  });

  it("cancels the hidden-tab timer when tab becomes visible before 15s and restarts on re-hide", () => {
    const client = new QueryClient();
    const reload = vi.fn();
    const onFallback = vi.fn();
    hiddenValue = true;

    const stop = installAutoReload({
      build: "2.0.2",
      client,
      getViewerId: () => "reader",
      onFallback,
      monitor: { snapshot: () => "2.0.2" },
      reload,
    });

    vi.advanceTimersByTime(10_000);
    setHidden(false);
    vi.advanceTimersByTime(20_000);
    expect(reload).not.toHaveBeenCalled();

    setHidden(true);
    vi.advanceTimersByTime(HIDDEN_GRACE_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBe("2.0.2");
    stop();
  });

  it.each([
    [
      "saving DOM guard",
      () => {
        const el = document.createElement("div");
        el.dataset.reloadGuard = "saving";
        document.body.append(el);
        return () => el.remove();
      },
    ],
    [
      "draft DOM guard",
      () => {
        const el = document.createElement("div");
        el.dataset.reloadGuard = "draft";
        document.body.append(el);
        return () => el.remove();
      },
    ],
    [
      "inline editing guard",
      () => {
        const el = document.createElement("div");
        el.dataset.oaInlineEditing = "";
        document.body.append(el);
        return () => el.remove();
      },
    ],
    [
      "uploading guard",
      () => {
        const el = document.createElement("div");
        el.dataset.state = "uploading";
        document.body.append(el);
        return () => el.remove();
      },
    ],
    [
      "Live Presentation guard",
      () => {
        const el = document.createElement("div");
        el.dataset.presenting = "";
        document.body.append(el);
        return () => el.remove();
      },
    ],
    [
      "engaged interactive iframe guard",
      () => {
        const el = document.createElement("div");
        el.dataset.frameEngaged = "";
        document.body.append(el);
        return () => el.remove();
      },
    ],
    [
      "open role=dialog",
      () => {
        const el = document.createElement("div");
        el.setAttribute("role", "dialog");
        document.body.append(el);
        return () => el.remove();
      },
    ],
    [
      "open sheet content",
      () => {
        const el = document.createElement("div");
        el.dataset.slot = "sheet-content";
        el.dataset.state = "open";
        document.body.append(el);
        return () => el.remove();
      },
    ],
    [
      "open dialog content",
      () => {
        const el = document.createElement("div");
        el.dataset.slot = "dialog-content";
        el.dataset.state = "open";
        document.body.append(el);
        return () => el.remove();
      },
    ],
    [
      "focused editable input",
      () => {
        const el = document.createElement("textarea");
        document.body.append(el);
        el.focus();
        return () => el.remove();
      },
    ],
    [
      "lost comment post",
      () => {
        putLost("lost-5739", { text: "unsent", error: new Error("offline") });
        return () => dropLost("lost-5739");
      },
    ],
    [
      "active comment draft",
      () => {
        const layer = document.createElement("div");
        layer.className = "oa-vlayer";
        const viewer = document.createElement("div");
        viewer.className = "oa-viewer";
        viewer.dataset.viewerArtifact = "art-5739";
        layer.append(viewer);
        document.body.append(layer);
        saveCommentDraft("art-5739", "t1", "draft text", "reader");
        return () => {
          saveCommentDraft("art-5739", "t1", "", "reader");
          layer.remove();
        };
      },
    ],
    [
      "active React Query mutation",
      (client: QueryClient) => {
        vi.spyOn(client, "isMutating").mockReturnValue(1);
        return () => {};
      },
    ],
  ])("blocks hidden-tab auto-reload when %s is active", (_label, setup) => {
    const client = new QueryClient();
    const cleanup = setup(client);
    const reload = vi.fn();
    hiddenValue = true;

    const stop = installAutoReload({
      build: "2.0.3",
      client,
      getViewerId: () => "reader",
      onFallback: vi.fn(),
      monitor: { snapshot: () => "2.0.3" },
      reload,
    });

    try {
      vi.advanceTimersByTime(HIDDEN_GRACE_MS);
      expect(reload).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBeNull();
    } finally {
      stop();
      cleanup();
    }
  });

  it("blocks hidden-tab auto-reload while an apiFetch write is pending", async () => {
    stubLocation();
    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const pending = apiFetch("/api/v1/me", { method: "PATCH" });
    const client = new QueryClient();
    const reload = vi.fn();
    hiddenValue = true;

    const stop = installAutoReload({
      build: "2.0.4",
      client,
      getViewerId: () => "reader",
      onFallback: vi.fn(),
      monitor: { snapshot: () => "2.0.4" },
      reload,
    });

    try {
      vi.advanceTimersByTime(HIDDEN_GRACE_MS);
      expect(reload).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBeNull();
    } finally {
      stop();
      resolveFetch(new Response("{}"));
      await pending;
    }
  });

  it("hard-navigates on next intentional PUSH route change when safe and keeps hash/same-path changes SPA", async () => {
    stubLocation();
    const client = new QueryClient();
    const history = createMemoryHistory({ initialEntries: ["/library"] });
    const assign = vi.fn();
    const reload = vi.fn();

    const stop = installAutoReload({
      build: "2.1.0",
      client,
      getViewerId: () => "reader",
      history,
      onFallback: vi.fn(),
      monitor: { snapshot: () => "2.1.0" },
      reload,
      assign,
    });

    // Hash-only jump stays SPA.
    history.push("/library#section-2");
    await Promise.resolve();
    expect(assign).not.toHaveBeenCalled();
    expect(history.location.hash).toBe("#section-2");

    // Same-pathname query update stays SPA.
    history.push("/library?sort=title");
    await Promise.resolve();
    expect(assign).not.toHaveBeenCalled();
    expect(history.location.search).toBe("?sort=title");

    // Intentional route transition performs a clean full document load.
    history.push("/inbox");
    await Promise.resolve();
    expect(assign).toHaveBeenCalledExactlyOnceWith("https://app.test/inbox");
    expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBe("2.1.0");
    expect(history.location.pathname).toBe("/library");
    expect(reload).not.toHaveBeenCalled();
    stop();
  });

  it("keeps relative #hash and ?query pushes SPA and preserves query+hash on cross-path push", async () => {
    stubLocation();
    const client = new QueryClient();
    const history = createMemoryHistory({ initialEntries: ["/library"] });
    const assign = vi.fn();

    const stop = installAutoReload({
      build: "2.1.2",
      client,
      getViewerId: () => "reader",
      history,
      onFallback: vi.fn(),
      monitor: { snapshot: () => "2.1.2" },
      assign,
    });

    history.push("#heading");
    await Promise.resolve();
    history.push("?sort=created");
    await Promise.resolve();
    expect(assign).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBeNull();

    history.push("/agents?tab=roles#top");
    await Promise.resolve();
    expect(assign).toHaveBeenCalledExactlyOnceWith(
      "https://app.test/agents?tab=roles#top",
    );
    expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBe("2.1.2");
    stop();
  });

  it.each([
    "https://evil.test/inbox",
    "//evil.test/inbox",
    "javascript:alert(1)",
  ])("rejects unsafe or cross-origin PUSH target %s", async (href) => {
    stubLocation();
    const client = new QueryClient();
    const blockers: Array<{
      blockerFn: (args: {
        currentLocation: { href: string; pathname: string };
        nextLocation: { href: string; pathname: string };
        action: string;
      }) => boolean;
    }> = [];
    const fakeHistory = {
      block: (blocker: (typeof blockers)[number]) => {
        blockers.push(blocker);
        return () => {
          const idx = blockers.indexOf(blocker);
          if (idx >= 0) blockers.splice(idx, 1);
        };
      },
    } as unknown as Parameters<typeof installAutoReload>[0]["history"];
    const assign = vi.fn();

    const stop = installAutoReload({
      build: "2.1.3",
      client,
      getViewerId: () => "reader",
      history: fakeHistory,
      onFallback: vi.fn(),
      monitor: { snapshot: () => "2.1.3" },
      assign,
    });

    const blocked = blockers[0]?.blockerFn({
      currentLocation: { href: "/library", pathname: "/library" },
      nextLocation: { href, pathname: href },
      action: "PUSH",
    });
    await Promise.resolve();
    expect(blocked).toBe(false);
    expect(assign).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBeNull();
    stop();
  });

  it("passes BACK, FORWARD, and REPLACE navigations through without hard reload", async () => {
    stubLocation();
    const client = new QueryClient();
    const history = createMemoryHistory({
      initialEntries: ["/library", "/inbox"],
      initialIndex: 1,
    });
    const assign = vi.fn();

    const stop = installAutoReload({
      build: "2.1.4",
      client,
      getViewerId: () => "reader",
      history,
      onFallback: vi.fn(),
      monitor: { snapshot: () => "2.1.4" },
      assign,
    });

    history.back();
    await Promise.resolve();
    expect(history.location.pathname).toBe("/library");
    history.forward();
    await Promise.resolve();
    expect(history.location.pathname).toBe("/inbox");
    history.replace("/settings/profile");
    await Promise.resolve();
    expect(history.location.pathname).toBe("/settings/profile");
    expect(assign).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBeNull();
    stop();
  });

  it("lets normal SPA navigation proceed when route change happens during an unsafe state", async () => {
    stubLocation();
    const client = new QueryClient();
    const history = createMemoryHistory({ initialEntries: ["/library"] });
    const assign = vi.fn();
    const draft = document.createElement("div");
    draft.dataset.reloadGuard = "draft";
    document.body.append(draft);

    const stop = installAutoReload({
      build: "2.1.1",
      client,
      getViewerId: () => "reader",
      history,
      onFallback: vi.fn(),
      monitor: { snapshot: () => "2.1.1" },
      assign,
    });

    try {
      history.push("/settings/profile");
      await Promise.resolve();
      expect(assign).not.toHaveBeenCalled();
      expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBeNull();
      expect(history.location.pathname).toBe("/settings/profile");
    } finally {
      stop();
      draft.remove();
    }
  });

  it("enforces loop guard and falls back immediately when sessionStorage already records targetBuild", async () => {
    stubLocation();
    sessionStorage.setItem(AUTO_RELOAD_ATTEMPTED, "2.2.0");
    const client = new QueryClient();
    const history = createMemoryHistory({ initialEntries: ["/library"] });
    const reload = vi.fn();
    const assign = vi.fn();
    const onFallback = vi.fn();
    hiddenValue = true;

    const stop = installAutoReload({
      build: "2.2.0",
      client,
      getViewerId: () => "reader",
      history,
      onFallback,
      monitor: { snapshot: () => "2.2.0" },
      reload,
      assign,
    });

    expect(onFallback).toHaveBeenCalledExactlyOnceWith("2.2.0");
    vi.advanceTimersByTime(HIDDEN_GRACE_MS * 2);
    history.push("/inbox");
    await Promise.resolve();
    expect(reload).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(history.location.pathname).toBe("/inbox");
    stop();
  });

  it("falls back without reloading when sessionStorage.setItem throws", async () => {
    stubLocation();
    vi.stubGlobal("sessionStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota exceeded");
      },
    });
    const client = new QueryClient();
    const reload = vi.fn();
    const onFallback = vi.fn();
    hiddenValue = true;

    const stop = installAutoReload({
      build: "2.3.0",
      client,
      getViewerId: () => "reader",
      onFallback,
      monitor: { snapshot: () => "2.3.0" },
      reload,
    });

    vi.advanceTimersByTime(HIDDEN_GRACE_MS);
    expect(reload).not.toHaveBeenCalled();
    expect(onFallback).toHaveBeenCalledExactlyOnceWith("2.3.0");
    stop();
  });

  it("falls back to StaleTabNotice after 60 minutes continuously visible and stale", () => {
    const client = new QueryClient();
    const onFallback = vi.fn();
    hiddenValue = false;

    const stop = installAutoReload({
      build: "2.4.0",
      client,
      getViewerId: () => "reader",
      onFallback,
      monitor: { snapshot: () => "2.4.0" },
    });

    vi.advanceTimersByTime(VISIBLE_FALLBACK_MS - 1);
    expect(onFallback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFallback).toHaveBeenCalledExactlyOnceWith("2.4.0");
    stop();
  });
});

describe("StaleTabNotice with dashboard.auto_reload (#5739)", () => {
  function setup(flags: Record<string, boolean>) {
    const client = new QueryClient();
    client.setQueryData(qk.me, {
      user: { id: "reader" },
      flags: {
        [STALE_TAB_RELOAD_FLAG]: true,
        ...flags,
      },
    });
    const history = createMemoryHistory({ initialEntries: ["/library"] });
    return { client, history };
  }

  it("keeps exact existing StaleTabNotice behavior when dashboard.auto_reload is OFF", async () => {
    const { reload, assign } = stubLocation();
    const { client, history } = setup({ [DASHBOARD_AUTO_RELOAD_FLAG]: false });
    const build = nextBuild();

    render(
      <QueryClientProvider client={client}>
        <StaleTabNotice history={history} />
      </QueryClientProvider>,
    );

    act(() => dashboardBuild.report(build));
    expect(
      screen.getByRole("region", { name: "App update" }),
    ).toHaveTextContent("Update available");

    act(() => setHidden(true));
    act(() => vi.advanceTimersByTime(HIDDEN_GRACE_MS));
    expect(reload).not.toHaveBeenCalled();

    act(() => setHidden(false));
    act(() => {
      history.push("/inbox");
    });
    await Promise.resolve();
    expect(assign).not.toHaveBeenCalled();
    expect(history.location.pathname).toBe("/inbox");
    expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBeNull();
  });

  it("suppresses StaleTabNotice on visible tab when flag ON and hard-navigates on next route change", async () => {
    const { assign } = stubLocation();
    const { client, history } = setup({ [DASHBOARD_AUTO_RELOAD_FLAG]: true });
    const build = nextBuild();

    render(
      <QueryClientProvider client={client}>
        <StaleTabNotice history={history} />
      </QueryClientProvider>,
    );

    act(() => dashboardBuild.report(build));
    expect(screen.queryByText("Update available")).toBeNull();

    await act(async () => {
      history.push("/agents");
      await Promise.resolve();
    });
    expect(assign).toHaveBeenCalledExactlyOnceWith("https://app.test/agents");
    expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBe(build);
  });

  it("immediately shows StaleTabNotice on loop guard hit when targetBuild was already attempted", () => {
    const { reload } = stubLocation();
    const { client, history } = setup({ [DASHBOARD_AUTO_RELOAD_FLAG]: true });
    const build = nextBuild();
    sessionStorage.setItem(AUTO_RELOAD_ATTEMPTED, build);

    render(
      <QueryClientProvider client={client}>
        <StaleTabNotice history={history} />
      </QueryClientProvider>,
    );

    act(() => dashboardBuild.report(build));
    expect(
      screen.getByRole("region", { name: "App update" }),
    ).toHaveTextContent("Update available");

    act(() => setHidden(true));
    act(() => vi.advanceTimersByTime(HIDDEN_GRACE_MS));
    expect(reload).not.toHaveBeenCalled();
  });

  it("reloads hidden tab after 15s when flag ON and safe", () => {
    const { reload } = stubLocation();
    const { client, history } = setup({ [DASHBOARD_AUTO_RELOAD_FLAG]: true });
    const build = nextBuild();
    hiddenValue = true;

    render(
      <QueryClientProvider client={client}>
        <StaleTabNotice history={history} />
      </QueryClientProvider>,
    );

    act(() => dashboardBuild.report(build));
    act(() => vi.advanceTimersByTime(HIDDEN_GRACE_MS - 1));
    expect(reload).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBe(build);
  });

  it("falls back to StaleTabNotice after 60 minutes continuously visible", () => {
    stubLocation();
    const { client, history } = setup({ [DASHBOARD_AUTO_RELOAD_FLAG]: true });
    const build = nextBuild();

    render(
      <QueryClientProvider client={client}>
        <StaleTabNotice history={history} />
      </QueryClientProvider>,
    );

    act(() => dashboardBuild.report(build));
    expect(screen.queryByText("Update available")).toBeNull();
    act(() => vi.advanceTimersByTime(VISIBLE_FALLBACK_MS));
    expect(
      screen.getByRole("region", { name: "App update" }),
    ).toHaveTextContent("Update available");
  });

  it("always shows StaleTabNotice immediately on PRELOAD_FAILURE", () => {
    // Isolate preload failure in a fresh module snapshot test via shouldSuppressStaleNotice
    // plus rendering StaleTabNotice directly when snapshot() returns PRELOAD_FAILURE.
    stubLocation();
    const { client, history } = setup({ [DASHBOARD_AUTO_RELOAD_FLAG]: true });
    vi.spyOn(dashboardBuild, "snapshot").mockReturnValue(PRELOAD_FAILURE);

    render(
      <QueryClientProvider client={client}>
        <StaleTabNotice history={history} />
      </QueryClientProvider>,
    );

    expect(
      screen.getByRole("region", { name: "App update" }),
    ).toHaveTextContent("Page couldn’t load fully.");
  });

  it("unsuppresses StaleTabNotice immediately when vite:preloadError fires after a newer build", async () => {
    const { reload, assign } = stubLocation();
    const { client, history } = setup({ [DASHBOARD_AUTO_RELOAD_FLAG]: true });
    const build = nextBuild();

    render(
      <QueryClientProvider client={client}>
        <StaleTabNotice history={history} />
      </QueryClientProvider>,
    );

    act(() => dashboardBuild.report(build));
    expect(screen.queryByRole("region", { name: "App update" })).toBeNull();

    act(() => {
      window.dispatchEvent(new Event("vite:preloadError"));
    });
    expect(
      screen.getByRole("region", { name: "App update" }),
    ).toHaveTextContent("Update available");

    act(() => setHidden(true));
    act(() => vi.advanceTimersByTime(HIDDEN_GRACE_MS));
    await act(async () => {
      history.push("/settings/profile");
      await Promise.resolve();
    });
    expect(reload).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(history.location.pathname).toBe("/settings/profile");
  });

  it("cleans up timers, preload listener, and history blocker when dashboard.auto_reload flips off", async () => {
    const { reload, assign } = stubLocation();
    const { client, history } = setup({ [DASHBOARD_AUTO_RELOAD_FLAG]: true });
    const build = nextBuild();
    hiddenValue = true;

    render(
      <QueryClientProvider client={client}>
        <StaleTabNotice history={history} />
      </QueryClientProvider>,
    );

    act(() => dashboardBuild.report(build));
    act(() => vi.advanceTimersByTime(HIDDEN_GRACE_MS - 1));
    expect(reload).not.toHaveBeenCalled();

    act(() => {
      client.setQueryData(qk.me, {
        user: { id: "reader" },
        flags: {
          [STALE_TAB_RELOAD_FLAG]: true,
          [DASHBOARD_AUTO_RELOAD_FLAG]: false,
        },
      });
      vi.advanceTimersByTime(0);
    });

    // Existing fallback notice mounts (aria-hidden while document.hidden) once flag flips off.
    expect(screen.getByRole("region", { hidden: true })).toHaveAttribute(
      "aria-hidden",
      "true",
    );

    act(() => vi.advanceTimersByTime(HIDDEN_GRACE_MS));
    expect(reload).not.toHaveBeenCalled();

    act(() => setHidden(false));
    expect(
      screen.getByRole("region", { name: "App update" }),
    ).toHaveTextContent("Update available");
    await act(async () => {
      history.push("/inbox");
      await Promise.resolve();
    });
    expect(assign).not.toHaveBeenCalled();
    expect(history.location.pathname).toBe("/inbox");
    expect(sessionStorage.getItem(AUTO_RELOAD_ATTEMPTED)).toBeNull();
  });
});
