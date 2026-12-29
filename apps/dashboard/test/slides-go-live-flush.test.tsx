import {
  DEFAULT_RUNTIME_FLAGS,
  PROTOCOL_INLINE_EDIT,
  R,
  SLIDES_MANIFEST_PATH,
  SLIDES_MANUAL_EDIT_FLAG,
  type SlidesManifest,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api/client";
import type { useSlideObjects as UseSlideObjects } from "../src/viewer/slides/useSlideObjects";
import type { useSlidesEditor as UseSlidesEditor } from "../src/viewer/slides/useSlidesEditor";
import { events, installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

const hooks = vi.hoisted(() => ({
  flushOverride: null as (() => Promise<boolean>) | null,
  settleOverride: null as ((artifactId: string) => Promise<void>) | null,
  objectsCanEdit: false,
}));

vi.mock("../src/viewer/slides/useSlidesEditor", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../src/viewer/slides/useSlidesEditor")
    >();
  const wrapped: typeof UseSlidesEditor = (opts) => {
    const res = actual.useSlidesEditor(opts);
    return {
      ...res,
      flush: () => (hooks.flushOverride ? hooks.flushOverride() : res.flush()),
    };
  };
  return { ...actual, useSlidesEditor: wrapped };
});

vi.mock("../src/viewer/slides/useSlideObjects", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../src/viewer/slides/useSlideObjects")
    >();
  const wrapped: typeof UseSlideObjects = (opts) => {
    const res = actual.useSlideObjects(opts);
    const artifactId = opts.editor.deck?.slides[0]?.id ?? "deck";
    return {
      ...res,
      canEdit: hooks.objectsCanEdit || res.canEdit,
      settle: () =>
        hooks.settleOverride ? hooks.settleOverride(artifactId) : res.settle(),
    };
  };
  return { ...actual, useSlideObjects: wrapped };
});

installHarness();

const DECK_A = fixtures.artifacts[0]?.id ?? "Cd5fGhJkLm6nPqRs";
const DECK_B = fixtures.artifacts[1]?.id ?? "Ef7hIjKlMn8pQrSt";

const CUSTOM_HTML =
  "<!doctype html><html><body><div class='custom-deck'>Custom</div></body></html>";

function makeManifest(firstSlideId: string, title: string): SlidesManifest {
  return {
    schemaVersion: 1,
    assets: [],
    slides: [
      { id: firstSlideId, title, text: "Slide 1", alt: [] },
      { id: "two", title: "Slide 2", text: "Slide 2", alt: [] },
    ],
  };
}

function registerDeckMocks(
  decks: Array<{ id: string; title: string; firstSlideId: string }>,
) {
  const deckIds = new Set(decks.map((d) => d.id));
  const defaultVersion = events.currentVersion;
  events.currentVersion = (id) => (deckIds.has(id) ? 1 : defaultVersion?.(id));
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          [SLIDES_MANUAL_EDIT_FLAG]: true,
        },
      }),
    ),
    ...decks.flatMap(({ id, title, firstSlideId }) => {
      const manifest = makeManifest(firstSlideId, title);
      return [
        http.get(`*${R.artifact(id)}`, () =>
          HttpResponse.json({
            ...fixtures.artifacts[0],
            id,
            title,
            format: "slides" as const,
            currentVersion: 1,
            access: "owner" as const,
            comments: true,
            can: {
              edit: true,
              delete: true,
              share: true,
              setVisibility: true,
              transfer: true,
              move: true,
              comment: true,
              dataWrite: true,
            },
          }),
        ),
        http.get(`*${R.versions(id)}`, () =>
          HttpResponse.json([
            {
              version: 1,
              entry: "deck.html",
              format: "slides",
              language: null,
              message: null,
              createdAt: "2026-12-10T00:00:00.000Z",
              createdBy: fixtures.me.user,
              agent: null,
              contentHash: null,
              textIndexed: true,
              files: [
                {
                  path: "deck.html",
                  size: CUSTOM_HTML.length,
                  contentType: "text/html; charset=utf-8",
                },
                {
                  path: SLIDES_MANIFEST_PATH,
                  size: JSON.stringify(manifest).length,
                  contentType: "application/json; charset=utf-8",
                },
              ],
            },
          ]),
        ),
        http.get(`*${R.contentUrl(id)}`, () =>
          HttpResponse.json({
            url: `https://content.example/p/${id}/v1/__view`,
            expiresAt: null,
            version: 1,
          }),
        ),
        http.get(`*/api/v1/artifacts/${id}/versions/:v/files/slides.json`, () =>
          HttpResponse.json(manifest),
        ),
        http.get(
          `*/api/v1/artifacts/${id}/versions/:v/files/deck.html`,
          () =>
            new HttpResponse(CUSTOM_HTML, {
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
        ),
        http.get(`*/api/v1/artifacts/${id}/versions/:v/presenter-notes`, () =>
          HttpResponse.json({ notes: {} }),
        ),
        http.get(`*${R.artifactAgents(id)}`, () => HttpResponse.json([])),
      ];
    }),
  );
}

async function armIframe(expectedTitle: string) {
  await screen.findAllByRole(
    "heading",
    { name: expectedTitle },
    { timeout: FIRST_LOAD_MS },
  );
  const iframe = await waitFor(() => {
    const el = document.querySelector<HTMLIFrameElement>("iframe.oa-vframe");
    expect(el).not.toBeNull();
    return el as HTMLIFrameElement;
  });
  const nonce = /#oa=([\w-]{22})$/.exec(iframe.src)?.[1];
  const fakeWin = {
    postMessage(msg: unknown) {
      if (
        msg &&
        typeof msg === "object" &&
        (msg as { type?: string }).type === "inlineEdit.flush"
      ) {
        queueMicrotask(() =>
          window.dispatchEvent(
            new MessageEvent("message", {
              origin: "null",
              source: fakeWin as unknown as MessageEventSource,
              data: {
                oa: 1,
                nonce,
                type: "inlineEdit.flushed",
                requestId: (msg as { requestId: string }).requestId,
                hasError: false,
              },
            }),
          ),
        );
      }
    },
  } as unknown as Window;
  Object.defineProperty(iframe, "contentWindow", {
    configurable: true,
    value: fakeWin,
  });
  fireEvent.load(iframe);
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: "null",
      source: fakeWin as unknown as MessageEventSource,
      data: {
        oa: 1,
        nonce,
        type: "hello",
        protocol: PROTOCOL_INLINE_EDIT,
        kind: "slides",
      },
    }),
  );
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "null",
        source: fakeWin as unknown as MessageEventSource,
        data: {
          oa: 1,
          nonce,
          type: "slides.state",
          protocol: 1,
          index: 0,
          count: 2,
          step: 0,
          steps: 0,
        },
      }),
    );
  });
  const goLive = await screen.findByRole("button", { name: "Go live" });
  await waitFor(() => expect(goLive).toBeEnabled());
  return goLive;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const activePresentation = {
  active: true,
  sessionId: "live-1",
  presenterName: "Ada Lovelace",
  index: 0,
  step: 0,
  blank: false,
  viewerCount: 2,
  version: 1,
  startedAt: 1,
  updatedAt: 1,
};

beforeEach(() => {
  hooks.flushOverride = null;
  hooks.settleOverride = null;
  hooks.objectsCanEdit = false;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Go live flush & lifetime guards (PR #6081 review)", () => {
  it("blocks presentation and broadcast when slidesEditor.flush() returns false, then succeeds on retry", async () => {
    registerDeckMocks([
      { id: DECK_A, title: "Deck Alpha", firstSlideId: "alpha-1" },
    ]);
    let shouldSucceed = false;
    const flushSpy = vi.fn(async () => shouldSucceed);
    hooks.flushOverride = flushSpy;

    mount(`/a/${DECK_A}`);
    const goLive = await armIframe("Deck Alpha");
    const send = vi
      .spyOn(api, "send")
      .mockResolvedValue({ presentation: activePresentation });

    fireEvent.click(goLive);
    await waitFor(() => expect(flushSpy).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });

    expect(document.querySelector("[data-presenting]")).toBeNull();
    expect(send).not.toHaveBeenCalled();

    // Retry after fixing the flush failure succeeds cleanly.
    shouldSucceed = true;
    fireEvent.click(goLive);
    await waitFor(() =>
      expect(document.querySelector("[data-presenting]")).toBeTruthy(),
    );
    expect(flushSpy).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      "POST",
      R.presentation(DECK_A),
      { action: "start", index: 0, step: 0, blank: false },
      expect.anything(),
    );
  });

  it("catches slidesEditor.flush() rejection without starting broadcast and allows retry", async () => {
    registerDeckMocks([
      { id: DECK_A, title: "Deck Alpha", firstSlideId: "alpha-1" },
    ]);
    let fail = true;
    const flushSpy = vi.fn(async () => {
      if (fail) throw new Error("disk save rejected");
      return true;
    });
    hooks.flushOverride = flushSpy;

    mount(`/a/${DECK_A}`);
    const goLive = await armIframe("Deck Alpha");
    const send = vi
      .spyOn(api, "send")
      .mockResolvedValue({ presentation: activePresentation });

    fireEvent.click(goLive);
    await waitFor(() => expect(flushSpy).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });

    expect(document.querySelector("[data-presenting]")).toBeNull();
    expect(send).not.toHaveBeenCalled();

    fail = false;
    fireEvent.click(goLive);
    await waitFor(() =>
      expect(document.querySelector("[data-presenting]")).toBeTruthy(),
    );
    expect(flushSpy).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("holds busy guard across pending slidesEditor.flush() so a second Go live click does not duplicate flush or start", async () => {
    registerDeckMocks([
      { id: DECK_A, title: "Deck Alpha", firstSlideId: "alpha-1" },
    ]);
    const pendingFlush = deferred<boolean>();
    const flushSpy = vi.fn(() => pendingFlush.promise);
    hooks.flushOverride = flushSpy;

    mount(`/a/${DECK_A}`);
    const goLive = await armIframe("Deck Alpha");
    const send = vi
      .spyOn(api, "send")
      .mockResolvedValue({ presentation: activePresentation });

    fireEvent.click(goLive);
    await waitFor(() => expect(flushSpy).toHaveBeenCalledTimes(1));

    // Second click while slidesEditor.flush() is still pending must not re-run flush or fire start early.
    fireEvent.click(goLive);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(document.querySelector("[data-presenting]")).toBeNull();

    await act(async () => {
      pendingFlush.resolve(true);
      await pendingFlush.promise;
    });

    await waitFor(() =>
      expect(document.querySelector("[data-presenting]")).toBeTruthy(),
    );
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("never starts broadcast when unmounted while objects.settle() is pending", async () => {
    registerDeckMocks([
      { id: DECK_A, title: "Deck Alpha", firstSlideId: "alpha-1" },
    ]);
    hooks.objectsCanEdit = true;
    const settleDef = deferred<void>();
    const settleSpy = vi.fn(() => settleDef.promise);
    hooks.settleOverride = settleSpy;

    mount(`/a/${DECK_A}`);
    const goLive = await armIframe("Deck Alpha");
    const send = vi
      .spyOn(api, "send")
      .mockResolvedValue({ presentation: activePresentation });

    fireEvent.click(goLive);
    await waitFor(() => expect(settleSpy).toHaveBeenCalledTimes(1));

    cleanup();

    await act(async () => {
      settleDef.resolve();
      await settleDef.promise;
    });

    expect(send).not.toHaveBeenCalled();
  });

  it("ignores stale artifact A settlement after switching to artifact B without clobbering B's transition", async () => {
    registerDeckMocks([
      { id: DECK_A, title: "Deck Alpha", firstSlideId: "alpha-1" },
      { id: DECK_B, title: "Deck Beta", firstSlideId: "beta-1" },
    ]);
    hooks.objectsCanEdit = true;
    const settleA = deferred<void>();
    const settleB = deferred<void>();
    const settleCalls: string[] = [];
    hooks.settleOverride = (firstSlideId: string) => {
      settleCalls.push(firstSlideId);
      return firstSlideId === "alpha-1" ? settleA.promise : settleB.promise;
    };

    const router = mount(`/a/${DECK_A}`);
    const goLiveA = await armIframe("Deck Alpha");
    const send = vi
      .spyOn(api, "send")
      .mockResolvedValue({ presentation: activePresentation });

    // Start Go live on artifact A (blocked in objects.settle()).
    fireEvent.click(goLiveA);
    await waitFor(() => expect(settleCalls).toContain("alpha-1"));

    // Switch to artifact B before A's settle() finishes.
    await act(async () => {
      await router.navigate({ to: `/a/${DECK_B}` });
    });
    const goLiveB = await armIframe("Deck Beta");

    // Start Go live on artifact B (blocked in B's objects.settle()).
    fireEvent.click(goLiveB);
    await waitFor(() => expect(settleCalls).toContain("beta-1"));

    // Resolve stale artifact A first: must NOT fire POST /presentation or clear B's busy guard.
    await act(async () => {
      settleA.resolve();
      await settleA.promise;
    });
    expect(send).not.toHaveBeenCalled();
    expect(document.querySelector("[data-presenting]")).toBeNull();

    // Clicking Go live on B again while B is still settling must stay guarded (A didn't clear B's busy flag).
    fireEvent.click(goLiveB);
    expect(settleCalls.filter((id) => id === "beta-1")).toHaveLength(1);

    // Now resolve B's settle(): B enters presentation and starts broadcast once.
    await act(async () => {
      settleB.resolve();
      await settleB.promise;
    });
    await waitFor(() =>
      expect(document.querySelector("[data-presenting]")).toBeTruthy(),
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      "POST",
      R.presentation(DECK_B),
      { action: "start", index: 0, step: 0, blank: false },
      expect.anything(),
    );
  });

  it("does not bypass a pending slidesEditor.flush() when a newer version arrives mid-flush and Go live is clicked again", async () => {
    registerDeckMocks([
      { id: DECK_A, title: "Deck Alpha", firstSlideId: "alpha-1" },
    ]);
    const pendingFlush = deferred<boolean>();
    const flushSpy = vi.fn(() => pendingFlush.promise);
    hooks.flushOverride = flushSpy;

    mount(`/a/${DECK_A}`);
    const goLive = await armIframe("Deck Alpha");
    const send = vi
      .spyOn(api, "send")
      .mockResolvedValue({ presentation: activePresentation });

    // First Go live click starts the deferred slidesEditor.flush() on v1.
    fireEvent.click(goLive);
    await waitFor(() => expect(flushSpy).toHaveBeenCalledTimes(1));

    // A newer version arrives while flush is pending, flipping slideCanEdit to false.
    await waitFor(() => expect(events.connections(DECK_A)).toBeGreaterThan(0));
    await act(async () => {
      events.emitVersion(DECK_A, { version: 2 });
    });
    await screen.findByRole(
      "button",
      { name: "New version" },
      { timeout: 3_000 },
    );

    // Clicking Go live again while the pending flush has not settled must NOT bypass it.
    const goLiveAfter = await screen.findByRole("button", { name: "Go live" });
    fireEvent.click(goLiveAfter);
    expect(send).not.toHaveBeenCalled();
    expect(document.querySelector("[data-presenting]")).toBeNull();

    // Resolving the pending flush with false must leave presentation off with 0 POSTs.
    await act(async () => {
      pendingFlush.resolve(false);
      await pendingFlush.promise;
    });
    expect(send).not.toHaveBeenCalled();
    expect(document.querySelector("[data-presenting]")).toBeNull();
  });
});
