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

const activeToasts = () =>
  document.querySelectorAll('[data-sonner-toast]:not([data-removed="true"])');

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
  },
);
