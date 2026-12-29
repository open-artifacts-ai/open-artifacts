import { type ArtifactSummary, PINNED_ROOT, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import {
  focusManager,
  onlineManager,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LOAD_PINS_ERROR,
  NETWORK_PINS_HINT,
  OFFLINE_PINS,
  usePinActions,
  useViewerPin,
} from "../src/api/pins";
import { qk } from "../src/api/queries";
import { Toaster } from "../src/layout/toast";
import {
  arts,
  calls,
  findVisibleToast,
  installHarness,
  lastClient,
  mount,
  page,
  server,
} from "./harness";

installHarness();

const folderA = { id: "FldScopeA0000001", name: "Folder A", parentId: null };
const folderB = { id: "FldScopeB0000002", name: "Folder B", parentId: null };
const a: ArtifactSummary = {
  ...(arts[0] as ArtifactSummary),
  id: "PinViewer0000001",
  title: "Viewer Doc",
  pinned: false,
  pinnedAt: null,
  folder: undefined,
};
const b: ArtifactSummary = {
  ...(arts[0] as ArtifactSummary),
  id: "PinViewer0000002",
  title: "Other Pinned",
  pinned: true,
  pinnedAt: "2026-01-02T00:00:00.000Z",
  folder: undefined,
};
const inFolderA: ArtifactSummary = {
  ...a,
  id: "PinViewerFldA001",
  title: "Folder A Doc",
  folder: folderA,
};
const inFolderB: ArtifactSummary = {
  ...a,
  id: "PinViewerFldB002",
  title: "Folder B Doc",
  folder: folderB,
};

const activeToasts = () =>
  document.querySelectorAll('[data-sonner-toast]:not([data-removed="true"])');

const queryOnlyWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={lastClient}>{children}</QueryClientProvider>
);

const pinWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={lastClient}>
    <Toaster />
    {children}
  </QueryClientProvider>
);

function seedMe(hosted: boolean) {
  const me = {
    ...fixtures.me,
    hosted,
    flags: { ...fixtures.me.flags, "library.pins": true },
  };
  lastClient.setQueryData(qk.me, me);
  server.use(
    ...createHandlers({
      hosted,
      flags: { "library.pins": true },
    }),
  );
}

afterEach(() => {
  onlineManager.setOnline(true);
  vi.restoreAllMocks();
});

describe.each([false, true])(
  "useViewerPin background error silence & dedupe (#6071) · hosted=%s",
  (hosted) => {
    it("stays silent on passive background network errors across window-focus refetches", async () => {
      seedMe(hosted);
      let pinFetches = 0;
      server.use(
        http.get(`*${R.artifacts}`, ({ request }) => {
          const q = new URL(request.url).searchParams;
          if (q.has("pinned")) {
            pinFetches += 1;
            return HttpResponse.error();
          }
          return page([a, b], null);
        }),
      );

      renderHook(() => useViewerPin(a, fixtures.me.user.id), {
        wrapper: pinWrapper,
      });

      await waitFor(() => expect(pinFetches).toBeGreaterThanOrEqual(1));
      const afterFirst = pinFetches;

      // Simulate waking from sleep / refocusing the tab repeatedly while network is down.
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await waitFor(() => expect(pinFetches).toBeGreaterThan(afterFirst));

      const afterSecond = pinFetches;
      await act(async () => {
        await lastClient.invalidateQueries({ queryKey: ["artifacts", "pins"] });
      });
      await waitFor(() => expect(pinFetches).toBeGreaterThan(afterSecond));

      expect(document.querySelectorAll("[data-sonner-toast]")).toHaveLength(0);
      expect(screen.queryByText(LOAD_PINS_ERROR)).toBeNull();
    });

    it("surfaces a single deduped toast with network hint on active Pin click even when navigator.onLine is true", async () => {
      seedMe(hosted);
      vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
      let failing = true;
      let pinFetches = 0;
      server.use(
        http.get(`*${R.artifacts}`, ({ request }) => {
          const q = new URL(request.url).searchParams;
          if (q.has("pinned")) {
            pinFetches += 1;
            if (failing) return HttpResponse.error();
            return page(q.get("folderId") === PINNED_ROOT ? [b] : [b], null);
          }
          return page([a, b], null);
        }),
        http.post(`*${R.artifactPin(a.id)}`, () =>
          HttpResponse.json({
            id: a.id,
            pinned: true,
            pinnedAt: "2026-01-03T00:00:00.000Z",
          }),
        ),
      );

      const { result } = renderHook(
        () => useViewerPin(a, fixtures.me.user.id),
        { wrapper: pinWrapper },
      );

      await waitFor(() => expect(pinFetches).toBe(1));
      expect(document.querySelectorAll("[data-sonner-toast]")).toHaveLength(0);

      // User actively clicks Pin while pinned-pages fetch is failing.
      act(() => {
        result.current?.toggle();
      });

      await findVisibleToast(LOAD_PINS_ERROR);
      expect(screen.getByText(NETWORK_PINS_HINT)).toBeVisible();
      expect(activeToasts()).toHaveLength(1);

      // Repeated active clicks and Retry clicks must never stack duplicate toasts.
      const beforeClicks = pinFetches;
      act(() => {
        result.current?.toggle();
      });
      await waitFor(() => expect(pinFetches).toBeGreaterThan(beforeClicks));
      await findVisibleToast(LOAD_PINS_ERROR);
      expect(activeToasts()).toHaveLength(1);

      const beforeRetry = pinFetches;
      fireEvent.click(
        within(activeToasts()[0] as HTMLElement).getByRole("button", {
          name: "Retry",
        }),
      );
      await waitFor(() => expect(pinFetches).toBeGreaterThan(beforeRetry));
      await waitFor(() => expect(activeToasts()).toHaveLength(1));
      const activeAfterRetry = activeToasts()[0] as HTMLElement;
      await waitFor(() =>
        expect(
          within(activeAfterRetry).getByText(LOAD_PINS_ERROR),
        ).toBeVisible(),
      );
      expect(
        within(activeAfterRetry).getByText(NETWORK_PINS_HINT),
      ).toBeVisible();

      // Network recovers: clicking Retry loads pinned pages cleanly with no error toast.
      failing = false;
      const beforeRecover = pinFetches;
      fireEvent.click(
        within(activeAfterRetry).getByRole("button", { name: "Retry" }),
      );
      await waitFor(() => expect(pinFetches).toBeGreaterThan(beforeRecover));
      await waitFor(() => expect(result.current?.location.count).toBe(1));
      expect(activeToasts()).toHaveLength(0);
    });

    it("dedupes offline load error toasts and keeps the toast visible on offline Retry", async () => {
      seedMe(hosted);
      vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      onlineManager.setOnline(false);

      const { result } = renderHook(
        () => useViewerPin(a, fixtures.me.user.id),
        { wrapper: pinWrapper },
      );

      // Passive mount while offline emits zero toasts.
      expect(document.querySelectorAll("[data-sonner-toast]")).toHaveLength(0);

      // Clicking Pin while offline surfaces one deduped toast with offline hint.
      act(() => {
        result.current?.toggle();
      });
      await findVisibleToast(LOAD_PINS_ERROR);
      expect(screen.getByText(OFFLINE_PINS)).toBeVisible();
      expect(activeToasts()).toHaveLength(1);

      // Clicking Pin again and clicking Retry while still offline never stacks or swallows it.
      act(() => {
        result.current?.toggle();
      });
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await findVisibleToast(LOAD_PINS_ERROR);
      expect(screen.getByText(OFFLINE_PINS)).toBeVisible();
      expect(activeToasts()).toHaveLength(1);
    });

    it("recovers and pins on click when a prior background load error has cleared", async () => {
      seedMe(hosted);
      let failing = true;
      let pinFetches = 0;
      const writes = calls("POST");
      server.use(
        http.get(`*${R.artifacts}`, ({ request }) => {
          const q = new URL(request.url).searchParams;
          if (q.has("pinned")) {
            pinFetches += 1;
            return failing ? HttpResponse.error() : page([b], null);
          }
          return page([a, b], null);
        }),
        http.post(`*${R.artifactPin(a.id)}`, () =>
          HttpResponse.json({
            id: a.id,
            pinned: true,
            pinnedAt: "2026-01-03T00:00:00.000Z",
          }),
        ),
      );

      const { result } = renderHook(
        () => useViewerPin(a, fixtures.me.user.id),
        { wrapper: pinWrapper },
      );

      await waitFor(() => expect(pinFetches).toBe(1));
      expect(document.querySelectorAll("[data-sonner-toast]")).toHaveLength(0);

      // Network recovers before user clicks Pin.
      failing = false;
      act(() => {
        result.current?.toggle();
      });

      await findVisibleToast("Pinned to top of Library.");
      expect(writes.filter((w) => w.path === R.artifactPin(a.id))).toHaveLength(
        1,
      );
      expect(screen.queryByText(LOAD_PINS_ERROR)).toBeNull();
    });

    it("dedupes pin mutation failure toasts and shows network hint when navigator.onLine is true", async () => {
      seedMe(hosted);
      vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
      let postCalls = 0;
      server.use(
        http.get(`*${R.artifacts}`, ({ request }) => {
          const q = new URL(request.url).searchParams;
          return q.has("pinned") ? page([b], null) : page([a, b], null);
        }),
        http.post(`*${R.artifactPin(a.id)}`, () => {
          postCalls += 1;
          return HttpResponse.error();
        }),
      );

      const { result } = renderHook(
        () => useViewerPin(a, fixtures.me.user.id),
        { wrapper: pinWrapper },
      );

      await waitFor(() => expect(result.current?.location.count).toBe(1));

      act(() => {
        result.current?.toggle();
      });
      await findVisibleToast("Couldn’t pin");
      expect(screen.getByText(NETWORK_PINS_HINT)).toBeVisible();
      expect(activeToasts()).toHaveLength(1);

      const beforeSecond = postCalls;
      act(() => {
        result.current?.toggle();
      });
      await waitFor(() => expect(postCalls).toBeGreaterThan(beforeSecond));
      await findVisibleToast("Couldn’t pin");
      expect(activeToasts()).toHaveLength(1);
    });

    it("renders clarified inline PinReadError copy with network hint in Library without toasting", async () => {
      vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
      server.use(
        ...createHandlers({
          hosted,
          seedFolders: true,
          flags: { "library.pins": true },
        }),
      );
      server.use(
        http.get(`*${R.artifacts}`, ({ request }) => {
          const q = new URL(request.url).searchParams;
          if (q.has("pinned")) return HttpResponse.error();
          return page([a, b], null);
        }),
      );

      mount("/");
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(LOAD_PINS_ERROR);
      expect(alert).toHaveTextContent(NETWORK_PINS_HINT);
      expect(document.querySelectorAll("[data-sonner-toast]")).toHaveLength(0);
    });

    it("dismisses a stale load-error toast on background query recovery without clearing another scope's alert", async () => {
      seedMe(hosted);
      let rootFailing = true;
      let folderAFailing = true;
      let rootFetches = 0;
      let folderAFetches = 0;
      server.use(
        http.get(`*${R.artifacts}`, ({ request }) => {
          const q = new URL(request.url).searchParams;
          if (!q.has("pinned")) return page([a, b], null);
          const fid = q.get("folderId");
          if (fid === PINNED_ROOT) {
            rootFetches += 1;
            return rootFailing ? HttpResponse.error() : page([b], null);
          }
          if (fid === folderA.id) {
            folderAFetches += 1;
            return folderAFailing ? HttpResponse.error() : page([], null);
          }
          if (fid === folderB.id) {
            return page([], null);
          }
          return page([b], null);
        }),
        http.post(`*${R.artifactPin(a.id)}`, () =>
          HttpResponse.json({
            id: a.id,
            pinned: true,
            pinnedAt: "2026-01-03T00:00:00.000Z",
          }),
        ),
      );

      // 1. Root scope fails -> user clicks Pin -> stale load-error alert shows.
      const rootHook = renderHook(() => useViewerPin(a, fixtures.me.user.id), {
        wrapper: pinWrapper,
      });
      await waitFor(() => expect(rootFetches).toBe(1));
      act(() => {
        rootHook.result.current?.toggle();
      });
      await findVisibleToast(LOAD_PINS_ERROR);
      expect(activeToasts()).toHaveLength(1);

      // Network recovers and root pins query refetches cleanly in the background.
      rootFailing = false;
      await act(async () => {
        await lastClient.invalidateQueries({ queryKey: ["artifacts", "pins"] });
      });
      await waitFor(() =>
        expect(rootHook.result.current?.location.count).toBe(1),
      );
      await waitFor(() => expect(activeToasts()).toHaveLength(0));

      // Clicking Pin now succeeds and leaves only the single success toast.
      act(() => {
        rootHook.result.current?.toggle();
      });
      await findVisibleToast("Pinned to top of Library.");
      expect(activeToasts()).toHaveLength(1);
      expect(
        within(activeToasts()[0] as HTMLElement).queryByText(LOAD_PINS_ERROR),
      ).toBeNull();
      rootHook.unmount();

      // 2. An unrelated scope succeeding must NOT dismiss a newer failure on another scope.
      const folderAHook = renderHook(
        () => useViewerPin(inFolderA, fixtures.me.user.id),
        { wrapper: pinWrapper },
      );
      await waitFor(() => expect(folderAFetches).toBe(1));
      act(() => {
        folderAHook.result.current?.toggle();
      });
      await findVisibleToast(LOAD_PINS_ERROR);

      const folderBHook = renderHook(
        () => useViewerPin(inFolderB, fixtures.me.user.id),
        { wrapper: queryOnlyWrapper },
      );
      await waitFor(() =>
        expect(folderBHook.result.current?.location.count).toBe(0),
      );

      // Folder A's load-error toast must still be visible after Folder B succeeds.
      const remainingErrors = Array.from(activeToasts()).filter((el) =>
        el.textContent?.includes(LOAD_PINS_ERROR),
      );
      expect(remainingErrors).toHaveLength(1);

      // Recovering Folder A itself clears its own toast cleanly.
      folderAFailing = false;
      await act(async () => {
        await lastClient.invalidateQueries({ queryKey: ["artifacts", "pins"] });
      });
      await waitFor(() =>
        expect(folderAHook.result.current?.location.count).toBe(0),
      );
      await waitFor(() =>
        expect(
          Array.from(activeToasts()).filter((el) =>
            el.textContent?.includes(LOAD_PINS_ERROR),
          ),
        ).toHaveLength(0),
      );
    });

    it("scopes pin/unpin mutation error dedupe by artifact and operation while keeping distinct Retry targets", async () => {
      seedMe(hosted);
      let failA = true;
      let failB = true;
      let postACalls = 0;
      let deleteBCalls = 0;
      server.use(
        http.get(`*${R.artifact(a.id)}`, () => HttpResponse.json(a)),
        http.get(`*${R.artifact(b.id)}`, () => HttpResponse.json(b)),
        http.post(`*${R.artifactPin(a.id)}`, () => {
          postACalls += 1;
          return failA
            ? HttpResponse.error()
            : HttpResponse.json({
                id: a.id,
                pinned: true,
                pinnedAt: "2026-01-03T00:00:00.000Z",
              });
        }),
        http.delete(`*${R.artifactPin(b.id)}`, () => {
          deleteBCalls += 1;
          return failB
            ? HttpResponse.error()
            : HttpResponse.json({
                id: b.id,
                pinned: false,
                pinnedAt: null,
              });
        }),
      );

      const { result } = renderHook(() => usePinActions(fixtures.me.user.id), {
        wrapper: pinWrapper,
      });
      const loc = {
        id: PINNED_ROOT,
        name: "Library",
        count: 1,
        atLimit: false,
      };

      // Fail pinning `a` twice -> dedupes to 1 "Couldn’t pin" toast.
      act(() => {
        result.current(a, loc).toggle();
      });
      await findVisibleToast("Couldn’t pin");
      act(() => {
        result.current(a, loc).toggle();
      });
      await waitFor(() => expect(postACalls).toBe(2));
      expect(activeToasts()).toHaveLength(1);

      // Fail unpinning `b` -> keeps BOTH distinct failure toasts with independent Retry targets.
      act(() => {
        result.current(b, loc).toggle();
      });
      await findVisibleToast("Couldn’t unpin");
      await waitFor(() => expect(deleteBCalls).toBe(1));
      expect(activeToasts()).toHaveLength(2);

      // Recover both and retry each toast independently.
      failA = false;
      failB = false;
      const toasts = Array.from(activeToasts()) as HTMLElement[];
      const pinToast = toasts.find((t) =>
        t.textContent?.includes("Couldn’t pin"),
      );
      const unpinToast = toasts.find((t) =>
        t.textContent?.includes("Couldn’t unpin"),
      );
      expect(pinToast).toBeDefined();
      expect(unpinToast).toBeDefined();

      fireEvent.click(
        within(pinToast as HTMLElement).getByRole("button", { name: "Retry" }),
      );
      await waitFor(() => expect(postACalls).toBe(3));
      await findVisibleToast("Pinned to top of Library.");

      fireEvent.click(
        within(unpinToast as HTMLElement).getByRole("button", {
          name: "Retry",
        }),
      );
      await waitFor(() => expect(deleteBCalls).toBe(2));
      await findVisibleToast(`Unpinned “${b.title}”.`);
    });

    it("keeps cached-pin Retry toast visible during a failing reconnect refetch and clears only after a settled success", async () => {
      seedMe(hosted);
      let online = true;
      vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
      let mode: "ok" | "deferred-fail" | "recover" = "ok";
      let releaseDeferred!: () => void;
      let deferredStarted!: () => void;
      const deferredInFlight = new Promise<void>((resolve) => {
        deferredStarted = resolve;
      });
      const deferredGate = new Promise<void>((resolve) => {
        releaseDeferred = resolve;
      });
      let pinFetches = 0;

      server.use(
        http.get(`*${R.artifacts}`, async ({ request }) => {
          const q = new URL(request.url).searchParams;
          if (!q.has("pinned")) return page([a, b], null);
          pinFetches += 1;
          if (mode === "deferred-fail") {
            deferredStarted();
            await deferredGate;
            return HttpResponse.error();
          }
          return page([b], null);
        }),
      );

      const { result } = renderHook(
        () => useViewerPin(a, fixtures.me.user.id),
        { wrapper: pinWrapper },
      );

      // 1. Cached pins load cleanly first.
      await waitFor(() => expect(result.current?.location.count).toBe(1));
      expect(pinFetches).toBe(1);

      // 2. Go offline and trigger a refetch so the cached query enters paused state.
      online = false;
      act(() => {
        onlineManager.setOnline(false);
      });
      const key = ["artifacts", "pins", fixtures.me.user.id, PINNED_ROOT];
      void lastClient.invalidateQueries({ queryKey: key, exact: true });
      await waitFor(() =>
        expect(lastClient.getQueryState(key)?.fetchStatus).toBe("paused"),
      );

      // 3. User clicks Pin while paused -> offline Retry toast appears.
      act(() => {
        result.current?.toggle();
      });
      await findVisibleToast(LOAD_PINS_ERROR);
      expect(activeToasts()).toHaveLength(1);

      // 4. Reconnect with a deferred refetch that will fail:
      // query transitions through status="success", fetchStatus="fetching" first.
      mode = "deferred-fail";
      online = true;
      act(() => {
        onlineManager.setOnline(true);
      });
      await deferredInFlight;
      expect(lastClient.getQueryState(key)?.status).toBe("success");
      expect(lastClient.getQueryState(key)?.fetchStatus).toBe("fetching");
      // Must NOT prematurely dismiss the Retry toast while the refetch is still in flight.
      expect(activeToasts()).toHaveLength(1);
      expect(
        within(activeToasts()[0] as HTMLElement).getByText(LOAD_PINS_ERROR),
      ).toBeVisible();

      // 5. Deferred refetch fails -> toast stays visible.
      releaseDeferred();
      await waitFor(() =>
        expect(lastClient.getQueryState(key)?.status).toBe("error"),
      );
      expect(lastClient.getQueryState(key)?.fetchStatus).toBe("idle");
      expect(activeToasts()).toHaveLength(1);
      expect(
        within(activeToasts()[0] as HTMLElement).getByText(LOAD_PINS_ERROR),
      ).toBeVisible();

      // 6. A subsequent refetch settles with success -> toast clears automatically.
      mode = "recover";
      await act(async () => {
        await lastClient.invalidateQueries({ queryKey: key, exact: true });
      });
      await waitFor(() =>
        expect(lastClient.getQueryState(key)?.status).toBe("success"),
      );
      await waitFor(() => expect(activeToasts()).toHaveLength(0));
    });

    it("keeps Retry bound to the original folder query after the mounted page moves to a healthy folder", async () => {
      seedMe(hosted);
      let folderAFailing = true;
      let folderAFetches = 0;
      let folderBFetches = 0;
      server.use(
        http.get(`*${R.artifacts}`, ({ request }) => {
          const q = new URL(request.url).searchParams;
          if (!q.has("pinned")) return page([inFolderA, inFolderB], null);
          const fid = q.get("folderId");
          if (fid === folderA.id) {
            folderAFetches += 1;
            return folderAFailing ? HttpResponse.error() : page([], null);
          }
          if (fid === folderB.id) {
            folderBFetches += 1;
            return page([], null);
          }
          return page([], null);
        }),
      );

      const { result, rerender } = renderHook(
        ({ art }: { art: ArtifactSummary }) =>
          useViewerPin(art, fixtures.me.user.id),
        { initialProps: { art: inFolderA }, wrapper: pinWrapper },
      );

      // 1. Folder A fails -> active Pin click shows Folder A's Retry toast.
      await waitFor(() => expect(folderAFetches).toBe(1));
      act(() => {
        result.current?.toggle();
      });
      await findVisibleToast(LOAD_PINS_ERROR);
      expect(activeToasts()).toHaveLength(1);

      // 2. Move the same mounted page from Folder A to healthy Folder B.
      rerender({ art: { ...inFolderA, folder: folderB } });
      await waitFor(() => expect(folderBFetches).toBe(1));
      await waitFor(() =>
        expect(result.current?.location.name).toBe("Folder B"),
      );
      await waitFor(() => expect(result.current?.location.count).toBe(0));
      expect(activeToasts()).toHaveLength(1);

      // 3. Clicking Folder A's Retry must refetch Folder A (NOT Folder B) and keep the alert while A fails.
      const beforeRetryA = folderAFetches;
      fireEvent.click(
        within(activeToasts()[0] as HTMLElement).getByRole("button", {
          name: "Retry",
        }),
      );
      await waitFor(() => expect(folderAFetches).toBeGreaterThan(beforeRetryA));
      expect(folderBFetches).toBe(1);
      await waitFor(() => expect(activeToasts()).toHaveLength(1));
      expect(
        within(activeToasts()[0] as HTMLElement).getByText(LOAD_PINS_ERROR),
      ).toBeVisible();

      // 4. Once Folder A recovers, clicking its Retry refetches Folder A and dismisses Folder A's alert.
      folderAFailing = false;
      const beforeRecoverA = folderAFetches;
      fireEvent.click(
        within(activeToasts()[0] as HTMLElement).getByRole("button", {
          name: "Retry",
        }),
      );
      await waitFor(() =>
        expect(folderAFetches).toBeGreaterThan(beforeRecoverA),
      );
      expect(folderBFetches).toBe(1);
      await waitFor(() => expect(activeToasts()).toHaveLength(0));
    });

    it("does not clear the load Retry alert when optimistic edit/rollback cancels a held reconnect GET", async () => {
      seedMe(hosted);
      let online = true;
      vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
      let holdNextGet = false;
      let heldGetStarted!: () => void;
      const heldGetInFlight = new Promise<void>((resolve) => {
        heldGetStarted = resolve;
      });
      let postCalls = 0;

      server.use(
        http.get(`*${R.artifacts}`, async ({ request }) => {
          const q = new URL(request.url).searchParams;
          if (!q.has("pinned")) return page([a, b], null);
          if (holdNextGet) {
            heldGetStarted();
            await new Promise<void>((_, reject) => {
              request.signal.addEventListener("abort", () =>
                reject(new DOMException("Aborted", "AbortError")),
              );
            });
          }
          return page([b], null);
        }),
        http.post(`*${R.artifactPin(a.id)}`, () => {
          postCalls += 1;
          return HttpResponse.error();
        }),
      );

      const { result } = renderHook(
        () => useViewerPin(a, fixtures.me.user.id),
        { wrapper: pinWrapper },
      );

      // 1. Cache 1 pin cleanly.
      await waitFor(() => expect(result.current?.location.count).toBe(1));

      // 2. Go offline and pause a refetch.
      online = false;
      act(() => {
        onlineManager.setOnline(false);
      });
      const key = ["artifacts", "pins", fixtures.me.user.id, PINNED_ROOT];
      void lastClient.invalidateQueries({ queryKey: key, exact: true });
      await waitFor(() =>
        expect(lastClient.getQueryState(key)?.fetchStatus).toBe("paused"),
      );

      // 3. Click Pin while offline -> load Retry alert appears.
      act(() => {
        result.current?.toggle();
      });
      await findVisibleToast(LOAD_PINS_ERROR);

      // 4. Reconnect with GET held open; click Pin again so optimistic mutation
      // cancels the held GET, fails POST, and rolls back setQueryData.
      holdNextGet = true;
      online = true;
      await act(async () => {
        onlineManager.setOnline(true);
        await heldGetInFlight;
      });
      await waitFor(() =>
        expect(lastClient.getQueryState(key)?.fetchStatus).toBe("fetching"),
      );

      const beforeDataCount =
        lastClient.getQueryState(key)?.dataUpdateCount ?? 0;
      act(() => {
        result.current?.toggle();
      });
      await waitFor(() => expect(postCalls).toBe(1));
      await findVisibleToast("Couldn’t pin");
      // Optimistic edit + rollback bumped dataUpdateCount and settled query to success/idle
      // without any real network GET completing.
      await waitFor(() =>
        expect(
          lastClient.getQueryState(key)?.dataUpdateCount ?? 0,
        ).toBeGreaterThan(beforeDataCount),
      );
      expect(lastClient.getQueryState(key)?.status).toBe("success");
      expect(lastClient.getQueryState(key)?.fetchStatus).toBe("idle");

      // Load Retry alert MUST STILL be visible until a real network GET succeeds.
      const loadAlerts = Array.from(activeToasts()).filter((el) =>
        el.textContent?.includes(LOAD_PINS_ERROR),
      );
      expect(loadAlerts).toHaveLength(1);

      // 5. Now let an actual network GET succeed -> load Retry alert clears.
      holdNextGet = false;
      await act(async () => {
        await lastClient.invalidateQueries({ queryKey: key, exact: true });
      });
      await waitFor(() =>
        expect(
          Array.from(activeToasts()).filter((el) =>
            el.textContent?.includes(LOAD_PINS_ERROR),
          ),
        ).toHaveLength(0),
      );
    });
  },
);
