import {
  DEFAULT_RUNTIME_FLAGS,
  GA_RUNTIME_FLAGS,
  type Me,
  R,
  RUNTIME_FLAGS,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { qk } from "../src/api/queries";
import { useFlag, useFlagState } from "../src/api/useFlag";
import { useMe } from "../src/auth/useMe";
import { setEmbedForTests } from "../src/embed";
import { installHarness, lastClient, server, wrapper } from "./harness";

installHarness();

afterEach(() => {
  setEmbedForTests(false);
});

describe("useFlag (#3947)", () => {
  it("defaults to the compiled default (GA flags on, the rest off) before /me loads", () => {
    const ga = new Set<string>(GA_RUNTIME_FLAGS);
    for (const key of RUNTIME_FLAGS) {
      const { result } = renderHook(() => useFlag(key), { wrapper });
      expect(result.current, key).toBe(ga.has(key));
    }
    const { result } = renderHook(() => useFlag("folders.enabled"), {
      wrapper,
    });
    expect(result.current).toBe(true);
    const { result: chat } = renderHook(() => useFlag("comments.page_chat"), {
      wrapper,
    });
    expect(chat.current).toBe(false);
  });

  it("reads me.flags", () => {
    lastClient.setQueryData<Me>(qk.me, {
      ...fixtures.me,
      flags: {
        ...DEFAULT_RUNTIME_FLAGS,
        // kill-switch: a GA flag set off in Quonfig.
        "folders.enabled": false,
        "comments.page_chat": true,
      },
    });
    const { result } = renderHook(() => useFlag("folders.enabled"), {
      wrapper,
    });
    expect(result.current).toBe(false);
    const { result: chat } = renderHook(() => useFlag("comments.page_chat"), {
      wrapper,
    });
    expect(chat.current).toBe(true);
  });

  it("falls back per key when a flag is missing from me.flags", () => {
    lastClient.setQueryData<Me>(qk.me, {
      ...fixtures.me,
      flags: {
        "folders.enabled": true,
        "comments.page_chat": false,
        "comments.ask_cards_v2": false,
        // agents.consolidated_view intentionally absent
      } as Me["flags"],
    });
    const { result } = renderHook(() => useFlag("agents.consolidated_view"), {
      wrapper,
    });
    expect(result.current).toBe(false);
    // A missing GA flag falls back on.
    const { result: ga } = renderHook(() => useFlag("asks.phase2"), {
      wrapper,
    });
    expect(ga.current).toBe(true);
  });

  describe("fails closed for viewers /me never describes (#4323)", () => {
    const noRetryWrapper = () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      return ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
    };
    // useFlag is passive: mount useMe beside it, as the app does.
    const both = (key: (typeof GA_RUNTIME_FLAGS)[number]) => () => ({
      me: useMe(),
      flag: useFlag(key),
    });

    it("turns every GA flag off for a signed-out viewer (401)", async () => {
      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json(
            { error: { code: "unauthorized", message: "Sign in required" } },
            { status: 401 },
          ),
        ),
      );
      for (const key of GA_RUNTIME_FLAGS) {
        const { result } = renderHook(both(key), {
          wrapper: noRetryWrapper(),
        });
        await waitFor(() => expect(result.current.me.status).toBe("anonymous"));
        expect(result.current.flag, key).toBe(false);
      }
    });

    it("turns a GA flag off when /me fails with no data (500)", async () => {
      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json(
            { error: { code: "internal", message: "Server error" } },
            { status: 500 },
          ),
        ),
      );
      const { result } = renderHook(both("comments.ask_cards_v2"), {
        wrapper: noRetryWrapper(),
      });
      await waitFor(() => expect(result.current.me.status).toBe("error"));
      expect(result.current.flag).toBe(false);
    });

    it("turns a GA flag off in embed mode", () => {
      setEmbedForTests(true);
      const { result } = renderHook(() => useFlag("comments.ask_cards_v2"), {
        wrapper: noRetryWrapper(),
      });
      expect(result.current).toBe(false);
    });

    it("keeps a GA flag on for a signed-in viewer once /me loads", async () => {
      server.use(
        http.get(`*${R.me}`, () =>
          HttpResponse.json({ ...fixtures.me, flags: DEFAULT_RUNTIME_FLAGS }),
        ),
      );
      const { result } = renderHook(both("comments.ask_cards_v2"), {
        wrapper: noRetryWrapper(),
      });
      await waitFor(() => expect(result.current.me.status).toBe("authed"));
      expect(result.current.flag).toBe(true);
    });
  });
});

describe("useFlagState (#4189)", () => {
  const noRetryWrapper = () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };

  it("returns null while /me is loading, then resolves to true when enabled", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get(`*${R.me}`, async () => {
        await gate;
        return HttpResponse.json({
          ...fixtures.me,
          flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
        });
      }),
    );

    const { result } = renderHook(() => useFlagState("folders.enabled"), {
      wrapper: noRetryWrapper(),
    });
    expect(result.current).toBeNull();

    release();
    await waitFor(() => expect(result.current).toBe(true));
  });

  it("resolves to false when flag is false or missing in /me", async () => {
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": false },
        }),
      ),
    );

    const { result } = renderHook(() => useFlagState("folders.enabled"), {
      wrapper: noRetryWrapper(),
    });
    await waitFor(() => expect(result.current).toBe(false));
  });

  it("fails closed to false on 401 anonymous", async () => {
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json(
          { error: { code: "unauthorized", message: "Sign in required" } },
          { status: 401 },
        ),
      ),
    );

    const { result } = renderHook(() => useFlagState("folders.enabled"), {
      wrapper: noRetryWrapper(),
    });
    await waitFor(() => expect(result.current).toBe(false));
  });

  it("fails closed to false on 401 break_glass_required", async () => {
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "break_glass_required",
              message: "Break glass required",
              details: { fresh: true },
            },
          },
          { status: 401 },
        ),
      ),
    );

    const { result } = renderHook(() => useFlagState("folders.enabled"), {
      wrapper: noRetryWrapper(),
    });
    await waitFor(() => expect(result.current).toBe(false));
  });

  it("fails closed to false on 500 server error", async () => {
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json(
          { error: { code: "internal", message: "Server error" } },
          { status: 500 },
        ),
      ),
    );

    const { result } = renderHook(() => useFlagState("folders.enabled"), {
      wrapper: noRetryWrapper(),
    });
    await waitFor(() => expect(result.current).toBe(false));
  });

  it("fails closed to false immediately in embed mode without fetching /me", () => {
    setEmbedForTests(true);
    const { result } = renderHook(() => useFlagState("slides.enabled"), {
      wrapper: noRetryWrapper(),
    });
    expect(result.current).toBe(false);
  });

  it("stays true during in-flight /me refetch and transient retry, then fails closed on settled 500", async () => {
    let attempt = 0;
    let markRetryStarted!: () => void;
    const retryStarted = new Promise<void>((resolve) => {
      markRetryStarted = resolve;
    });
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });

    server.use(
      http.get(`*${R.me}`, async () => {
        attempt += 1;
        if (attempt === 1) {
          return HttpResponse.json({
            ...fixtures.me,
            flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
          });
        }
        if (attempt === 2) {
          return HttpResponse.json(
            { error: { code: "internal", message: "Transient failure" } },
            { status: 500 },
          );
        }
        markRetryStarted();
        await retryGate;
        return HttpResponse.json(
          { error: { code: "internal", message: "Persistent failure" } },
          { status: 500 },
        );
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0 } },
    });
    const customWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useFlagState("folders.enabled"), {
      wrapper: customWrapper,
    });
    await waitFor(() => expect(result.current).toBe(true));

    // Trigger refetch: attempt 2 fails with 500, attempt 3 hangs while retrying.
    const refetchPromise = client.refetchQueries({ queryKey: qk.me });
    await retryStarted;

    // While retry is in flight (error not yet settled), cached flag remains true.
    expect(result.current).toBe(true);

    // Let retry settle in error -> must fail closed even though q.data is retained.
    releaseRetry();
    await refetchPromise;
    await waitFor(() => expect(result.current).toBe(false));
  });
});
