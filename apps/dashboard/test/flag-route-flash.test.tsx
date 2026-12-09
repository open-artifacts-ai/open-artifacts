// #4189: regression tests ensuring flag-gated routes return null while
// /api/v1/me is loading (never flashing "Page not found" or firing premature
// redirects) and still fail closed once /api/v1/me resolves off / 401 / 500.
import { DEFAULT_RUNTIME_FLAGS, type Me, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it } from "vitest";
import { qk } from "../src/api/queries";
import { calls, installHarness, lastClient, mount, server } from "./harness";

installHarness();

const VALID_PRESENTER_SESSION = "abcdefghijklmnopqrstuvwx1234";

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

function watchForNotFound() {
  let sawNotFound = false;
  const check = () => {
    if (document.body.textContent?.includes("Page not found")) {
      sawNotFound = true;
    }
  };
  check();
  const observer = new MutationObserver(check);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  return {
    saw: () => {
      check();
      return sawNotFound;
    },
    disconnect: () => observer.disconnect(),
  };
}

function deferMe(response: () => Response) {
  let markRequested!: () => void;
  const requested = new Promise<void>((resolve) => {
    markRequested = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.get(`*${R.me}`, async () => {
      markRequested();
      await gate;
      return response();
    }),
  );
  return {
    requested,
    release,
  };
}

const meWithFlags = (
  flags: Partial<Me["flags"]>,
  extra: Partial<Me> = {},
): Me => ({
  ...fixtures.me,
  ...extra,
  flags: { ...DEFAULT_RUNTIME_FLAGS, ...flags },
});

describe("flag-gated routes do not flash 404 while /me is loading (#4189)", () => {
  it("/f/:folderId waits for /me and renders FolderView without ever flashing Page not found", async () => {
    server.use(
      ...createHandlers({
        flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
      }),
    );
    const me = deferMe(() =>
      HttpResponse.json(meWithFlags({ "folders.enabled": true })),
    );
    const gets = calls("GET");
    const watcher = watchForNotFound();
    try {
      mount("/f/FldQ4Launch00001");
      await me.requested;

      // While /me is pending: no 404 flash and zero folder API calls.
      expect(screen.queryByText(/page not found/i)).toBeNull();
      expect(watcher.saw()).toBe(false);
      expect(gets.filter((c) => c.path.includes("/folders"))).toEqual([]);

      me.release();

      await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });
      expect(watcher.saw()).toBe(false);
      expect(gets.some((c) => c.path.includes("/folders"))).toBe(true);
    } finally {
      watcher.disconnect();
    }
  });

  it("/f/:folderId fails closed to Page not found when a /me refetch returns 500", async () => {
    server.use(
      ...createHandlers({
        flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
      }),
    );
    let requestCount = 0;
    let markRefetchStarted!: () => void;
    const refetchStarted = new Promise<void>((resolve) => {
      markRefetchStarted = resolve;
    });
    let releaseRefetch!: () => void;
    const refetchGate = new Promise<void>((resolve) => {
      releaseRefetch = resolve;
    });
    server.use(
      http.get(`*${R.me}`, async () => {
        requestCount += 1;
        if (requestCount === 1) {
          return HttpResponse.json(meWithFlags({ "folders.enabled": true }));
        }
        markRefetchStarted();
        await refetchGate;
        return HttpResponse.json(
          { error: { code: "internal", message: "Boom" } },
          { status: 500 },
        );
      }),
    );

    mount("/f/FldQ4Launch00001");
    lastClient.setDefaultOptions({ queries: { retry: false } });

    await screen.findByRole("heading", { level: 1, name: "Q4 Launch" });

    // Start a /me refetch; while in flight with cached data, FolderView stays visible.
    const refetch = lastClient.refetchQueries({ queryKey: qk.me });
    await refetchStarted;
    expect(
      screen.getByRole("heading", { level: 1, name: "Q4 Launch" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/page not found/i)).toBeNull();

    // Once the refetch settles in 500, the flag-gated route must fail closed.
    releaseRefetch();
    await refetch;
    await screen.findByRole("heading", { level: 1, name: "Page not found" });
  });

  it("/f/:folderId stays empty while loading and fails closed to Page not found when folders.enabled is false", async () => {
    const me = deferMe(() =>
      HttpResponse.json(meWithFlags({ "folders.enabled": false })),
    );
    const gets = calls("GET");
    mount("/f/FldQ4Launch00001");
    await me.requested;

    expect(screen.queryByText(/page not found/i)).toBeNull();
    expect(gets.filter((c) => c.path.includes("/folders"))).toEqual([]);

    me.release();

    await screen.findByRole("heading", { level: 1, name: "Page not found" });
    expect(gets.filter((c) => c.path.includes("/folders"))).toEqual([]);
  });

  it("/decisions waits for /me and renders DecisionsPage without flashing Page not found", async () => {
    server.use(
      http.get(`*${R.meDecisions}`, () => HttpResponse.json({ items: [] })),
    );
    const me = deferMe(() =>
      HttpResponse.json(meWithFlags({ "asks.phase2": true })),
    );
    const watcher = watchForNotFound();
    try {
      mount("/decisions");
      await me.requested;

      expect(screen.queryByText(/page not found/i)).toBeNull();
      expect(watcher.saw()).toBe(false);

      me.release();

      await screen.findByRole("heading", { level: 1, name: "Decisions" });
      expect(watcher.saw()).toBe(false);
    } finally {
      watcher.disconnect();
    }
  });

  it("/decisions fails closed to Page not found when asks.phase2 is false", async () => {
    const me = deferMe(() =>
      HttpResponse.json(meWithFlags({ "asks.phase2": false })),
    );
    mount("/decisions");
    await me.requested;

    expect(screen.queryByText(/page not found/i)).toBeNull();

    me.release();

    await screen.findByRole("heading", { level: 1, name: "Page not found" });
  });

  it("/a/:id/v/:v/presenter waits for /me and mounts PresenterConsole without flashing Page not found", async () => {
    const baseArtifact = fixtures.artifacts[0];
    if (!baseArtifact) throw new Error("expected artifact fixture");
    const deck = {
      ...baseArtifact,
      id: "ArtSlidesDeck001",
      title: "Q4 Pitch",
      format: "slides" as const,
      currentVersion: 1,
    };
    server.use(
      http.get(`*${R.artifact(deck.id)}`, () => HttpResponse.json(deck)),
      http.get(`*${R.contentUrl(deck.id)}`, () =>
        HttpResponse.json({
          url: "https://content.example/slides.html",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      ),
      http.get(`*${R.presenterNotes(deck.id, 1)}`, () =>
        HttpResponse.json({ notes: {} }),
      ),
      http.get(
        `*/api/v1/artifacts/${deck.id}/versions/1/files/slides.json`,
        () =>
          HttpResponse.json({
            schemaVersion: 1,
            assets: [],
            slides: [{ id: "s1", title: "Cover", text: "Hello", alt: [] }],
          }),
      ),
    );
    window.history.replaceState(
      null,
      "",
      `/a/${deck.id}/v/1/presenter#session=${VALID_PRESENTER_SESSION}`,
    );
    const me = deferMe(() =>
      HttpResponse.json(meWithFlags({ "slides.enabled": true })),
    );
    const watcher = watchForNotFound();
    try {
      mount(`/a/${deck.id}/v/1/presenter`);
      await me.requested;

      expect(screen.queryByText(/page not found/i)).toBeNull();
      expect(watcher.saw()).toBe(false);

      me.release();

      await screen.findByText(/Q4 Pitch/);
      expect(watcher.saw()).toBe(false);
    } finally {
      watcher.disconnect();
    }
  });

  it("/a/:id/v/:v/presenter fails closed to Page not found when slides.enabled is false", async () => {
    const id = fixtures.artifacts[0]?.id ?? "ArtFixture000001";
    window.history.replaceState(
      null,
      "",
      `/a/${id}/v/1/presenter#session=${VALID_PRESENTER_SESSION}`,
    );

    const meOff = deferMe(() =>
      HttpResponse.json(meWithFlags({ "slides.enabled": false })),
    );
    mount(`/a/${id}/v/1/presenter`);
    await meOff.requested;
    expect(screen.queryByText(/page not found/i)).toBeNull();
    meOff.release();
    await screen.findByRole("heading", { level: 1, name: "Page not found" });
  });

  it("/a/:id/v/:v/presenter fails closed to Page not found on 401 anonymous", async () => {
    const id = fixtures.artifacts[0]?.id ?? "ArtFixture000001";
    window.history.replaceState(
      null,
      "",
      `/a/${id}/v/1/presenter#session=${VALID_PRESENTER_SESSION}`,
    );

    let meCalls = 0;
    const me401 = deferMe(() => {
      meCalls += 1;
      return HttpResponse.json(
        { error: { code: "unauthorized", message: "Sign in required" } },
        { status: 401 },
      );
    });
    mount(`/a/${id}/v/1/presenter`);
    await me401.requested;
    expect(screen.queryByText(/page not found/i)).toBeNull();
    me401.release();
    await screen.findByRole("heading", { level: 1, name: "Page not found" });
    expect(meCalls).toBe(1);
  });

  it("/a/:id/v/:v/presenter fails closed to Page not found on 500 error", async () => {
    const id = fixtures.artifacts[0]?.id ?? "ArtFixture000001";
    window.history.replaceState(
      null,
      "",
      `/a/${id}/v/1/presenter#session=${VALID_PRESENTER_SESSION}`,
    );

    const me500 = deferMe(() =>
      HttpResponse.json(
        { error: { code: "internal", message: "Boom" } },
        { status: 500 },
      ),
    );
    mount(`/a/${id}/v/1/presenter`);
    await me500.requested;
    expect(screen.queryByText(/page not found/i)).toBeNull();
    me500.release();
    await screen.findByRole("heading", { level: 1, name: "Page not found" });
  });

  it("/a/:id/v/:v/presenter with invalid params fails closed immediately even while /me is pending", async () => {
    const id = fixtures.artifacts[0]?.id ?? "ArtFixture000001";
    window.history.replaceState(
      null,
      "",
      `/a/${id}/v/0/presenter#session=too-short`,
    );
    const me = deferMe(() =>
      HttpResponse.json(meWithFlags({ "slides.enabled": true })),
    );
    mount(`/a/${id}/v/0/presenter`);
    await me.requested;

    await screen.findByRole("heading", { level: 1, name: "Page not found" });
    me.release();
  });

  it("/agents/roles waits for /me without premature redirect or 404 flash when agents.consolidated_view is true", async () => {
    server.use(
      ...createHandlers({
        bus: true,
        flags: { ...DEFAULT_RUNTIME_FLAGS, "agents.consolidated_view": true },
      }),
    );
    const me = deferMe(() =>
      HttpResponse.json(
        meWithFlags(
          { "agents.consolidated_view": true },
          { busOn: true, canConnect: true },
        ),
      ),
    );
    const watcher = watchForNotFound();
    try {
      const router = mount("/agents/roles");
      await me.requested;

      expect(router.state.location.pathname).toBe("/agents/roles");
      expect(screen.queryByText(/page not found/i)).toBeNull();
      expect(watcher.saw()).toBe(false);

      me.release();

      await screen.findByRole("navigation", { name: "Agents sections" });
      expect(router.state.location.pathname).toBe("/agents/roles");
      expect(watcher.saw()).toBe(false);
    } finally {
      watcher.disconnect();
    }
  });

  it("/settings/agents waits for /me before redirecting when agents.consolidated_view is true", async () => {
    server.use(
      ...createHandlers({
        bus: true,
        flags: { ...DEFAULT_RUNTIME_FLAGS, "agents.consolidated_view": true },
      }),
    );
    const me = deferMe(() =>
      HttpResponse.json(
        meWithFlags(
          { "agents.consolidated_view": true },
          { busOn: true, canConnect: true },
        ),
      ),
    );
    const watcher = watchForNotFound();
    try {
      const router = mount("/settings/agents?proposal=prop_1");
      await me.requested;

      // Still on /settings/agents while /me is pending (no premature redirect or 404).
      expect(router.state.location.pathname).toBe("/settings/agents");
      expect(screen.queryByText(/page not found/i)).toBeNull();
      expect(watcher.saw()).toBe(false);

      me.release();

      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/agents/roles");
        expect(router.state.location.searchStr).toBe("?proposal=prop_1");
      });
      expect(watcher.saw()).toBe(false);
    } finally {
      watcher.disconnect();
    }
  });
});
