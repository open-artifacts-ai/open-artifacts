import { R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { events, installHarness, mount, server } from "./harness";

type Rect = {
  x: number;
  y: number;
  width: number;
  height: number;
  clipTop?: number;
  clipBottom?: number;
};
type Opts = {
  iframe: HTMLIFrameElement;
  url: string;
  onHello: () => void;
  onAskSlots?: (
    s: { key: string; rect: Rect; kind?: "reference" | "list" }[],
  ) => void;
};
const opts: Opts[] = [];
const setAskSlotSize = vi.fn();
const scrollAskSlot = vi.fn(() => true);
const overlayCommit = vi.fn();
vi.mock(import("../src/viewer/comments/AskSlots"), async (load) => {
  const actual = await load();
  return {
    ...actual,
    AskSlots: (props) => (
      <Profiler id="ask-overlay" onRender={overlayCommit}>
        <actual.AskSlots {...props} />
      </Profiler>
    ),
  };
});
vi.mock("../src/viewer/bridge", async () => {
  const { loadArtifactFrame } = await import("../src/viewer/frame");
  return {
    createBridge: (o: Opts) => {
      loadArtifactFrame(o.iframe, o.url);
      opts.push(o);
      return {
        dispose: () => {},
        requestThumbnail: () => {},
        setTheme: () => {},
        setArtifact: () => {},
        scrollTo: () => {},
        setCommentsMode: vi.fn(),
        setComments: vi.fn(),
        focusComment: vi.fn(),
        setAskSlotSize,
        scrollAskSlot,
      };
    },
  };
});

installHarness();

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;
const HOME = "HomeArtifact0001";

const ask = (over: object = {}) => ({
  question: "Ship it Friday?",
  options: [
    { id: "yes", label: "Yes, Friday" },
    { id: "no", label: "Not yet" },
  ],
  to: [{ kind: "user", id: "me", name: "Me", me: true }],
  closed: false,
  ...over,
});
const slot = (key: string, over: object = {}) => ({
  key,
  home: { artifactId: OWNED, title: "Landing page" },
  threadId: `t-${key}`,
  commentId: `c-${key}`,
  ask: ask(),
  author: { kind: "agent", name: "Atlas", me: false },
  ...over,
});
const serve = (slots: unknown[] | 404) =>
  server.use(
    http.get(`*/api/v1/artifacts/${OWNED}/ask-slots`, () =>
      slots === 404
        ? HttpResponse.json(
            { error: { code: "not_found", message: "no" } },
            { status: 404 },
          )
        : HttpResponse.json(slots),
    ),
  );
const R1: Rect = { x: 20, y: 100, width: 400, height: 10 };
const report = (keys: string[]) =>
  act(async () => {
    await waitFor(() => expect(opts.length).toBeGreaterThan(0));
    opts.at(-1)?.onHello();
    opts
      .at(-1)
      ?.onAskSlots?.(
        keys.map((key, i) => ({ key, rect: { ...R1, y: 100 + i * 200 } })),
      );
  });
const card = (key: string) =>
  document.querySelector<HTMLElement>(`[data-ask-slot="${key}"]`);
const sizes = () => setAskSlotSize.mock.calls.map((c) => [c[0], c[1]]);

beforeEach(() => {
  opts.length = 0;
  setAskSlotSize.mockClear();
  scrollAskSlot.mockReset().mockReturnValue(true);
  // jsdom lays nothing out.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(120);
});
afterEach(() => vi.restoreAllMocks());

describe("ask cards in page slots (#2426 B, kill-switch: asks.phase2 off)", () => {
  // asks.phase2 is GA; this describe covers the Phase 1 read-only summary
  // cards that the kill-switch restores.
  beforeEach(() => {
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags = { ...me.flags, "asks.phase2": false };
        return HttpResponse.json(me);
      }),
    );
  });
  it("draws a card only for a key the server returned, and closes the rest", async () => {
    serve([slot("launch-day")]);
    mount(viewerPath(OWNED));
    await report(["launch-day", "invented"]);
    await waitFor(() => expect(card("launch-day")).not.toBeNull());
    expect(card("invented")).toBeNull();
    await waitFor(() => expect(sizes()).toContainEqual(["invented", 0]));
    // The card's own height goes back for the page to make room.
    expect(sizes()).toContainEqual(["launch-day", 120]);
    expect(sizes()).not.toContainEqual(["launch-day", 0]);
  });

  it("closes every key when the server has no route (404)", async () => {
    serve(404);
    mount(viewerPath(OWNED));
    await report(["a", "b"]);
    await waitFor(() =>
      expect(sizes()).toEqual([
        ["a", 0],
        ["b", 0],
      ]),
    );
    expect(document.querySelector("[data-ask-slot]")).toBeNull();
  });

  it("a withdrawn ask shows nothing and its slot closes", async () => {
    serve([
      slot("old", { ask: ask({ withdrawn: { at: "2026-11-05T10:00:00Z" } }) }),
    ]);
    mount(viewerPath(OWNED));
    await report(["old"]);
    await waitFor(() => expect(sizes()).toContainEqual(["old", 0]));
    expect(card("old")).toBeNull();
  });

  it("a card on this page is a summary: clicking it opens the thread, no answering in place", async () => {
    let answered: unknown = null;
    serve([slot("launch-day")]);
    // The ask's thread is one of this page's comment threads.
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: "t-launch-day",
              anchor: { kind: "note" },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-11-05T10:00:00Z",
              comments: [
                {
                  id: "c-launch-day",
                  body: "Ship it Friday?",
                  author: { kind: "agent", name: "Atlas", me: false },
                  createdAt: "2026-11-05T10:00:00Z",
                  editedAt: null,
                  typed: false,
                  can: { edit: false, delete: false },
                  ask: ask(),
                },
              ],
            },
          ],
          open: 1,
          truncated: false,
        }),
      ),
      http.post(
        `*${R.commentAnswer(OWNED, "t-launch-day", "c-launch-day")}`,
        async ({ request }) => {
          answered = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    await report(["launch-day"]);
    const el = await waitFor(() => {
      const c = card("launch-day");
      if (!c) throw new Error("no card");
      return c;
    });
    // The summary says who asks and what: no option buttons, no pick route.
    expect(el.textContent).toContain("Atlas asks you");
    expect(el.textContent).toContain("Ship it Friday?");
    expect(
      within(el).queryByRole("button", { name: /Yes, Friday/ }),
    ).toBeNull();
    expect(within(el).queryByRole("button", { name: /Not yet/ })).toBeNull();
    // The page's own list knows that thread (the click is checked against it).
    await screen.findByRole("button", { name: "Comments, 1 open" });
    // Clicking it opens the thread in the comments, where the answer goes.
    fireEvent.click(within(el).getByRole("button", { name: /Atlas asks you/ }));
    // jsdom has no 960px media query: this is the side panel's Comments tab.
    const panel = await screen.findByRole("complementary", {
      name: "Side panel",
    });
    await waitFor(() =>
      expect(
        within(panel).getByRole("button", { name: "Reply" }),
      ).toBeInTheDocument(),
    );
    // The thread that opened is the ask's own.
    expect(
      document.querySelector('[data-thread="t-launch-day"][data-active]'),
    ).not.toBeNull();
    expect(answered).toBeNull();
  });

  it("hides a card whose slot is out of the visible frame", async () => {
    serve([slot("launch-day")]);
    mount(viewerPath(OWNED));
    await report(["launch-day"]);
    await waitFor(() => expect(card("launch-day")).not.toBeNull());
    expect(card("launch-day")?.style.visibility).toBe("visible");
    await act(async () =>
      opts
        .at(-1)
        ?.onAskSlots?.([{ key: "launch-day", rect: { ...R1, y: 5000 } }]),
    );
    expect(card("launch-day")?.style.visibility).toBe("hidden");
  });

  it("applies scroll geometry synchronously without a React commit", async () => {
    serve([slot("launch-day")]);
    mount(viewerPath(OWNED));
    await report(["launch-day"]);
    await screen.findByText("Ship it Friday?");
    const el = card("launch-day");
    if (!el) throw new Error("Missing placed ask card");
    expect(el.style.transform).toBe("translate3d(20px, 100px, 0)");
    overlayCommit.mockClear();
    act(() => {
      opts
        .at(-1)
        ?.onAskSlots?.([
          { key: "launch-day", rect: { ...R1, x: 30, y: -11, width: 321 } },
        ]);
      expect(el.style.transform).toBe("translate3d(30px, -11px, 0)");
      expect(el.style.width).toBe("321px");
      expect(el.style.pointerEvents).toBe("auto");
    });
    expect(overlayCommit).not.toHaveBeenCalled();
    act(() => {
      opts
        .at(-1)
        ?.onAskSlots?.([{ key: "launch-day", rect: { ...R1, y: 700 } }]);
      expect(el.style.visibility).toBe("hidden");
      expect(el.style.pointerEvents).toBe("none");
    });
    expect(overlayCommit).not.toHaveBeenCalled();
  });

  it("keeps the latest transform when refreshed card content re-renders", async () => {
    serve([slot("launch-day")]);
    mount(viewerPath(OWNED));
    await report(["launch-day"]);
    await screen.findByText("Ship it Friday?");
    const el = card("launch-day");
    act(() =>
      opts
        .at(-1)
        ?.onAskSlots?.([{ key: "launch-day", rect: { ...R1, y: 37 } }]),
    );
    serve([slot("launch-day", { ask: ask({ question: "Ship it Monday?" }) })]);
    await waitFor(() => expect(events.connections(OWNED)).toBeGreaterThan(0));
    act(() => events.emitComments(OWNED, 0));
    await screen.findByText("Ship it Monday?");
    expect(card("launch-day")).toBe(el);
    expect(el?.style.transform).toBe("translate3d(20px, 37px, 0)");
  });

  it("chains wheel input at either card boundary and keeps native scrolling between them", async () => {
    serve([slot("launch-day")]);
    mount(viewerPath(OWNED));
    await report(["launch-day"]);
    const question = await screen.findByText("Ship it Friday?");
    const el = card("launch-day");
    if (!el) throw new Error("Missing placed ask card");
    const wheel = (y: number) =>
      fireEvent.wheel(question, {
        bubbles: true,
        cancelable: true,
        deltaY: y,
        deltaMode: 1,
      });
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      expect(
        fireEvent.wheel(question, { cancelable: true, deltaY: 3, ...modifier }),
      ).toBe(true);
    }
    expect(scrollAskSlot).not.toHaveBeenCalled();
    // With no overflow the native event is canceled exactly when the frame accepts it.
    expect(wheel(3)).toBe(false);
    expect(scrollAskSlot).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: "launch-day" }),
      0,
      3,
      1,
    );
    scrollAskSlot.mockReturnValueOnce(false);
    expect(wheel(3)).toBe(true);
    Object.defineProperty(el, "scrollHeight", {
      configurable: true,
      value: el.clientHeight + 1,
    });
    expect(wheel(3)).toBe(false);
    Object.defineProperty(el, "scrollHeight", { value: el.clientHeight + 200 });
    el.scrollTop = 90;
    scrollAskSlot.mockClear();
    expect(wheel(3)).toBe(true);
    expect(wheel(-3)).toBe(true);
    el.scrollTop = 199.4;
    expect(wheel(-3)).toBe(true);
    expect(scrollAskSlot).not.toHaveBeenCalled();
    expect(wheel(3)).toBe(false);
    el.scrollTop = 0.6;
    expect(wheel(-3)).toBe(false);
    expect(scrollAskSlot).toHaveBeenCalledTimes(2);

    // Canceling the forwarded axis must still scroll the other axis locally.
    const scrollBy = vi.fn();
    Object.defineProperty(el, "scrollBy", { value: scrollBy });
    for (const [mode, unit] of [
      [1, 16],
      [2, window.innerHeight],
    ] as const) {
      expect(
        fireEvent.wheel(question, {
          cancelable: true,
          deltaX: -4,
          deltaY: 2,
          deltaMode: mode,
        }),
      ).toBe(false);
      expect(scrollAskSlot).toHaveBeenLastCalledWith(
        expect.objectContaining({ key: "launch-day" }),
        -4,
        0,
        mode,
      );
      expect(scrollBy).toHaveBeenLastCalledWith({
        left: 0,
        top: 2 * unit,
        behavior: "instant",
      });
    }
    Object.defineProperty(el, "scrollWidth", { value: el.clientWidth + 100 });
    expect(
      fireEvent.wheel(question, {
        cancelable: true,
        deltaMode: 2,
        deltaX: 1,
        deltaY: -1,
      }),
    ).toBe(false);
    expect(scrollBy).toHaveBeenLastCalledWith({
      left: window.innerWidth,
      top: 0,
      behavior: "instant",
    });
  });

  it("preserves native wheel scrolling inside a card until its descendant reaches the boundary", async () => {
    serve([slot("launch-day")]);
    mount(viewerPath(OWNED));
    await report(["launch-day"]);
    const question = await screen.findByText("Ship it Friday?");
    const el = card("launch-day");
    if (!el) throw new Error("Missing placed ask card");
    const scrollBy = vi.fn();
    Object.defineProperties(el, {
      scrollBy: { value: scrollBy },
      scrollWidth: { value: el.clientWidth + 100 },
    });
    const inner = document.createElement("div");
    inner.style.overflowY = "auto";
    Object.defineProperty(inner, "scrollHeight", {
      value: inner.clientHeight + 30,
    });
    question.append(inner);
    const child = inner.appendChild(document.createElement("span"));
    expect(
      fireEvent.wheel(child, { cancelable: true, deltaX: 1, deltaY: 1 }),
    ).toBe(true);
    expect(scrollAskSlot).not.toHaveBeenCalled();
    expect(scrollBy).not.toHaveBeenCalled();
    inner.scrollTop = 29.4;
    expect(fireEvent.wheel(child, { cancelable: true, deltaY: 1 })).toBe(false);
    expect(scrollAskSlot).toHaveBeenCalledTimes(1);
  });

  it("an ask from another page: header, context link, note, and no answering here", async () => {
    let answered: unknown = null;
    serve([
      slot("runbook", {
        home: { artifactId: HOME, title: "Opening runbook" },
        note: "Sign off by noon",
        placer: { name: "Sam" },
      }),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(HOME, "t-runbook", "c-runbook")}`,
        async ({ request }) => {
          answered = await request.json();
          return HttpResponse.json({});
        },
      ),
    );
    mount(viewerPath(OWNED));
    await report(["runbook"]);
    const el = await waitFor(() => {
      const c = card("runbook");
      if (!c) throw new Error("no card");
      return c;
    });
    expect(el.textContent).toContain("Atlas asks you");
    expect(el.textContent).toContain("from Opening runbook");
    const link = within(el).getByRole("link", { name: /Opening runbook/ });
    expect(link).toHaveAttribute("href", viewerPath(HOME));
    expect(link).toHaveAttribute("target", "_blank");
    expect(
      within(el).getByRole("link", { name: /See it in context/ }),
    ).toHaveAttribute("href", `${viewerPath(HOME)}?thread=t-runbook`);
    expect(el.querySelector("[data-ask-slot-note]")?.textContent).toBe(
      "Note from Sam, who put this here: Sign off by noon",
    );
    // No options in the page: the home page's thread is where it is answered.
    expect(within(el).queryByRole("button", { name: /Not yet/ })).toBeNull();
    expect(answered).toBeNull();
  });

  it("a decided ask reads '✓ Decided: option'", async () => {
    serve([
      slot("done", {
        ask: ask({
          closed: true,
          answer: {
            optionId: "yes",
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T11:00:00Z",
            typed: true,
            yes: true,
          },
        }),
      }),
    ]);
    mount(viewerPath(OWNED));
    await report(["done"]);
    await waitFor(() => expect(card("done")).not.toBeNull());
    expect(card("done")?.textContent).toContain("✓ Decided: Yes, Friday");
  });

  it("bypasses browser HTTP cache on reads and sends Cache-Control: no-cache only on post-mutation refreshes (#3504)", async () => {
    const seen: { cache: RequestCache | undefined; cc: string | null }[] = [];
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes(`/api/v1/artifacts/${OWNED}/ask-slots`)) {
        const headers = new Headers(init?.headers);
        seen.push({ cache: init?.cache, cc: headers.get("cache-control") });
      }
      return origFetch(input, init);
    });

    let answered = false;
    let resolved = false;
    const currentAsk = () =>
      ask({
        closed: resolved,
        ...(answered
          ? {
              answer: {
                optionId: "yes",
                by: { kind: "user", id: "me", name: "Me", me: true },
                at: "2026-11-05T11:00:00Z",
                typed: true,
                yes: true,
              },
            }
          : {}),
      });
    const currentThread = () => ({
      id: "t-launch-day",
      anchor: { kind: "note" as const },
      version: 1,
      status: resolved ? ("resolved" as const) : ("open" as const),
      resolvedBy: resolved
        ? { kind: "user" as const, id: "me", name: "Me", me: true }
        : null,
      resolvedAt: resolved ? "2026-11-05T11:01:00Z" : null,
      createdAt: "2026-11-05T10:00:00Z",
      comments: [
        {
          id: "c-launch-day",
          body: "Ship it Friday?",
          author: { kind: "agent" as const, name: "Atlas", me: false },
          createdAt: "2026-11-05T10:00:00Z",
          editedAt: null,
          typed: false,
          can: { edit: false, delete: false },
          ask: currentAsk(),
        },
      ],
    });

    server.use(
      http.get(`*/api/v1/artifacts/${OWNED}/ask-slots`, () =>
        HttpResponse.json([slot("launch-day", { ask: currentAsk() })], {
          headers: { "cache-control": "private, max-age=5" },
        }),
      ),
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [currentThread()],
          open: resolved ? 0 : 1,
          truncated: false,
        }),
      ),
      http.post(
        `*${R.commentAnswer(OWNED, "t-launch-day", "c-launch-day")}`,
        () => {
          answered = true;
          return HttpResponse.json(currentThread().comments[0]);
        },
      ),
      http.patch(`*${R.commentThread(OWNED, "t-launch-day")}`, () => {
        resolved = true;
        return HttpResponse.json(currentThread());
      }),
    );

    mount(viewerPath(OWNED));
    await report(["launch-day"]);
    await waitFor(() =>
      expect(card("launch-day")?.textContent).toContain(
        "Open the thread to answer.",
      ),
    );
    // Initial normal read: uses default fetch caching and omits Cache-Control so 5s caches still hit.
    expect(seen).toEqual([{ cache: undefined, cc: null }]);

    // Click slot card to open the ask thread, answer it, and resolve it.
    await screen.findByRole("button", { name: "Comments, 1 open" });
    fireEvent.click(
      within(card("launch-day") as HTMLElement).getByRole("button", {
        name: /Atlas asks you/,
      }),
    );
    const panel = await screen.findByRole("complementary", {
      name: "Side panel",
    });
    fireEvent.click(
      await within(panel).findByRole("button", { name: /Yes, Friday/ }),
    );
    await waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(2));
    fireEvent.click(within(panel).getByRole("button", { name: /^Resolve/ }));

    // Slot card immediately transitions to Decided without waiting 5s.
    await waitFor(() =>
      expect(card("launch-day")?.textContent).toContain(
        "✓ Decided: Yes, Friday",
      ),
    );
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(
      seen.slice(1).every((r) => r.cache === "reload" && r.cc === "no-cache"),
    ).toBe(true);
  });

  it("a live comments event sends Cache-Control: no-cache and closes a withdrawn slot immediately (#3504)", async () => {
    const seen: { cache: RequestCache | undefined; cc: string | null }[] = [];
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes(`/api/v1/artifacts/${OWNED}/ask-slots`)) {
        const headers = new Headers(init?.headers);
        seen.push({ cache: init?.cache, cc: headers.get("cache-control") });
      }
      return origFetch(input, init);
    });

    let withdrawn = false;
    server.use(
      http.get(`*/api/v1/artifacts/${OWNED}/ask-slots`, () =>
        HttpResponse.json(withdrawn ? [] : [slot("launch-day")], {
          headers: { "cache-control": "private, max-age=5" },
        }),
      ),
    );

    mount(viewerPath(OWNED));
    await report(["launch-day"]);
    await waitFor(() => expect(card("launch-day")).not.toBeNull());
    await waitFor(() => expect(events.connections(OWNED)).toBeGreaterThan(0));
    expect(seen[0]).toEqual({ cache: undefined, cc: null });

    withdrawn = true;
    act(() => {
      expect(events.emitComments(OWNED, 0)).toBeGreaterThan(0);
    });

    await waitFor(() => expect(card("launch-day")).toBeNull());
    await waitFor(() => expect(sizes()).toContainEqual(["launch-day", 0]));
    expect(seen.at(-1)).toEqual({ cache: "reload", cc: "no-cache" });
  });

  it("refetches with cache bypass when a mutation settles during the first in-flight ask-slots GET without a socket event (#3504)", async () => {
    const seen: { cache: RequestCache | undefined; cc: string | null }[] = [];
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes(`/api/v1/artifacts/${OWNED}/ask-slots`)) {
        const headers = new Headers(init?.headers);
        seen.push({ cache: init?.cache, cc: headers.get("cache-control") });
      }
      return origFetch(input, init);
    });

    let answered = false;
    let resolved = false;
    const currentAsk = () =>
      ask({
        closed: resolved,
        ...(answered
          ? {
              answer: {
                optionId: "yes",
                by: { kind: "user", id: "me", name: "Me", me: true },
                at: "2026-11-05T11:00:00Z",
                typed: true,
                yes: true,
              },
            }
          : {}),
      });
    const currentThread = () => ({
      id: "t-launch-day",
      anchor: { kind: "note" as const },
      version: 1,
      status: resolved ? ("resolved" as const) : ("open" as const),
      resolvedBy: resolved
        ? { kind: "user" as const, id: "me", name: "Me", me: true }
        : null,
      resolvedAt: resolved ? "2026-11-05T11:01:00Z" : null,
      createdAt: "2026-11-05T10:00:00Z",
      comments: [
        {
          id: "c-launch-day",
          body: "Ship it Friday?",
          author: { kind: "agent" as const, name: "Atlas", me: false },
          createdAt: "2026-11-05T10:00:00Z",
          editedAt: null,
          typed: false,
          can: { edit: false, delete: false },
          ask: currentAsk(),
        },
      ],
    });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let firstStarted!: () => void;
    const firstInFlight = new Promise<void>((r) => {
      firstStarted = r;
    });
    let reqCount = 0;

    server.use(
      http.get(`*/api/v1/artifacts/${OWNED}/ask-slots`, async () => {
        reqCount += 1;
        if (reqCount === 1) {
          // Capture pre-mutation state and hold until mutations have settled.
          const stale = [slot("launch-day", { ask: currentAsk() })];
          firstStarted();
          await firstGate;
          return HttpResponse.json(stale, {
            headers: { "cache-control": "private, max-age=5" },
          });
        }
        return HttpResponse.json([slot("launch-day", { ask: currentAsk() })], {
          headers: { "cache-control": "private, max-age=5" },
        });
      }),
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [currentThread()],
          open: resolved ? 0 : 1,
          truncated: false,
        }),
      ),
      http.post(
        `*${R.commentAnswer(OWNED, "t-launch-day", "c-launch-day")}`,
        () => {
          answered = true;
          return HttpResponse.json(currentThread().comments[0]);
        },
      ),
      http.patch(`*${R.commentThread(OWNED, "t-launch-day")}`, () => {
        resolved = true;
        return HttpResponse.json(currentThread());
      }),
    );

    mount(viewerPath(OWNED));
    await report(["launch-day"]);
    await firstInFlight;
    expect(seen).toEqual([{ cache: undefined, cc: null }]);

    // Open Comments directly while the first ask-slots GET is still in flight;
    // answer and resolve (no WS comments frame emitted).
    fireEvent.click(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    );
    const panel = await screen.findByRole("complementary", {
      name: "Side panel",
    });
    fireEvent.click(
      await within(panel).findByRole("button", { name: /Yes, Friday/ }),
    );
    await waitFor(() => expect(answered).toBe(true));
    fireEvent.click(within(panel).getByRole("button", { name: /^Resolve/ }));
    await waitFor(() => expect(resolved).toBe(true));

    // Now release the deferred pre-mutation first GET.
    releaseFirst();

    // A second GET must follow automatically with cache bypass and show Decided.
    await waitFor(() =>
      expect(card("launch-day")?.textContent).toContain(
        "✓ Decided: Yes, Friday",
      ),
    );
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.at(-1)).toEqual({ cache: "reload", cc: "no-cache" });
  });

  it("a reconnect hello marks ask-slots fresh to catch updates missed while disconnected (#3504)", async () => {
    const seen: { cache: RequestCache | undefined; cc: string | null }[] = [];
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes(`/api/v1/artifacts/${OWNED}/ask-slots`)) {
        const headers = new Headers(init?.headers);
        seen.push({ cache: init?.cache, cc: headers.get("cache-control") });
      }
      return origFetch(input, init);
    });

    let missedDecided = false;
    server.use(
      http.get(`*/api/v1/artifacts/${OWNED}/ask-slots`, () =>
        HttpResponse.json(
          [
            slot("launch-day", {
              ask: missedDecided
                ? ask({
                    closed: true,
                    answer: {
                      optionId: "yes",
                      by: { kind: "user", id: "me", name: "Me", me: true },
                      at: "2026-11-05T11:00:00Z",
                      typed: true,
                      yes: true,
                    },
                  })
                : ask(),
            }),
          ],
          { headers: { "cache-control": "private, max-age=5" } },
        ),
      ),
    );

    mount(viewerPath(OWNED));
    await report(["launch-day"]);
    await waitFor(() =>
      expect(card("launch-day")?.textContent).toContain(
        "Open the thread to answer.",
      ),
    );
    await waitFor(() => expect(events.connections(OWNED)).toBe(1));
    // Initial read + initial hello stay normal cached reads.
    expect(seen.every((r) => r.cache === undefined && r.cc === null)).toBe(
      true,
    );

    // An update happens while the socket drops and reconnects (no comments frame).
    const before = seen.length;
    missedDecided = true;
    act(() => {
      expect(events.emitGone(OWNED, "changed")).toBe(1);
    });

    await waitFor(() =>
      expect(card("launch-day")?.textContent).toContain(
        "✓ Decided: Yes, Friday",
      ),
    );
    expect(seen.length).toBeGreaterThan(before);
    expect(seen.at(-1)).toEqual({ cache: "reload", cc: "no-cache" });
  });
});

describe("placed ask cards answer-in-place (#2456 Phase 2, asks.phase2=true)", () => {
  const enablePhase2 = () => {
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags = { ...me.flags, "asks.phase2": true };
        return HttpResponse.json(me);
      }),
    );
  };

  it("shows a live chip and list only in the shell, and clears both on a denied refresh", async () => {
    enablePhase2();
    let allowed = true;
    const homeSlot = slot("gate", {
      home: { artifactId: HOME, title: "Runbook" },
    });
    server.use(
      http.get(`*${R.askSlots(OWNED)}`, ({ request }) =>
        allowed
          ? HttpResponse.json(
              new URL(request.url).searchParams.get("view") === "list"
                ? { items: [homeSlot], nextOffset: null }
                : [homeSlot],
            )
          : HttpResponse.json([], { status: 403 }),
      ),
    );
    mount(viewerPath(OWNED));
    await report([]);
    act(() =>
      opts.at(-1)?.onAskSlots?.([
        { key: "gate", kind: "reference", rect: R1 },
        { key: "all", kind: "list", rect: R1 },
      ]),
    );
    const chip = await screen.findByRole("button", {
      name: "◷ Ask · waiting on Me",
    });
    expect(chip.textContent).not.toContain("Ship it");
    expect(screen.getByRole("region", { name: "Live asks" })).toHaveTextContent(
      "Ship it Friday?",
    );
    fireEvent.click(chip);
    expect(
      screen.getByRole("dialog", { name: "Ask details" }),
    ).toHaveTextContent("Ship it Friday?");
    allowed = false;
    act(() => events.emitComments(OWNED, 0));
    await waitFor(() =>
      expect(screen.queryByText("Ship it Friday?")).toBeNull(),
    );
    expect(
      screen.getByRole("button", { name: "An ask you can't open" }),
    ).toBeDisabled();
  });

  it("routes wheel events on live lists, reference chips and expanded references to their own marker", async () => {
    enablePhase2();
    const item = slot("gate");
    server.use(
      http.get(`*${R.askSlots(OWNED)}`, ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get("view") === "list"
            ? { items: [item], nextOffset: null }
            : [item],
        ),
      ),
    );
    mount(viewerPath(OWNED));
    await report([]);
    const chipMarker = {
      key: "gate",
      kind: "reference" as const,
      instance: 1,
      rect: R1,
    };
    const listMarker = {
      key: "gate",
      kind: "list" as const,
      instance: 2,
      rect: R1,
    };
    act(() => opts.at(-1)?.onAskSlots?.([chipMarker, listMarker]));
    const chip = await screen.findByRole("button", {
      name: "◷ Ask · waiting on Me",
    });
    const list = screen.getByRole("region", { name: "Live asks" });
    const wheel = (el: HTMLElement) =>
      fireEvent.wheel(el, {
        cancelable: true,
        deltaY: 28,
        deltaX: 3,
        bubbles: true,
      });
    expect(wheel(await within(list).findByText("Ship it Friday?"))).toBe(false);
    expect(scrollAskSlot).toHaveBeenLastCalledWith(
      expect.objectContaining({ instance: 2 }),
      3,
      28,
      0,
    );
    // A truncated chip has clipped text but no native horizontal scrolling.
    Object.defineProperty(chip, "scrollWidth", {
      value: chip.clientWidth + 40,
    });
    expect(wheel(chip)).toBe(false);
    expect(scrollAskSlot).toHaveBeenLastCalledWith(
      expect.objectContaining({ instance: 1 }),
      3,
      28,
      0,
    );
    fireEvent.click(chip);
    const dialog = screen.getByRole("dialog", { name: "Ask details" });
    expect(dialog.style.left).toBe("20px");
    expect(dialog.style.top).toBe("124px");
    expect(dialog.style.transform).toBe("");
    expect(wheel(within(dialog).getByText("Ship it Friday?"))).toBe(false);
    expect(scrollAskSlot).toHaveBeenLastCalledWith(
      expect.objectContaining({ instance: 1 }),
      3,
      28,
      0,
    );
    expect(scrollAskSlot).toHaveBeenCalledTimes(3);

    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390);
    act(() =>
      opts
        .at(-1)
        ?.onAskSlots?.([
          { ...chipMarker, rect: { ...R1, y: 125 } },
          listMarker,
        ]),
    );
    expect(dialog.style.left).toBe("0px");
    expect(dialog.style.top).toBe("auto");
    expect(dialog.style.bottom).toBe(`${window.innerHeight}px`);
  });

  it("distinguishes a pending reference and a failed request from an inaccessible ask", async () => {
    enablePhase2();
    let fail = () => {};
    const release = new Promise<void>((resolve) => {
      fail = resolve;
    });
    server.use(
      http.get(`*${R.askSlots(OWNED)}`, async () => {
        await release;
        return HttpResponse.json(
          { error: { code: "internal", message: "Unavailable" } },
          { status: 500 },
        );
      }),
    );
    mount(viewerPath(OWNED));
    await report([]);
    act(() =>
      opts.at(-1)?.onAskSlots?.([{ key: "gate", kind: "reference", rect: R1 }]),
    );
    expect(
      await screen.findByRole("button", { name: "Loading ask…" }),
    ).toBeDisabled();
    fail();
    expect(
      await screen.findByRole("button", { name: "Couldn’t load ask" }),
    ).toBeDisabled();
    expect(screen.queryByText("An ask you can't open")).toBeNull();
  });

  it("reflects a closed and reopened unanswered ask on its reference", async () => {
    enablePhase2();
    let closed = true;
    server.use(
      http.get(`*${R.askSlots(OWNED)}`, () =>
        HttpResponse.json([slot("gate", { ask: ask({ closed }) })]),
      ),
    );
    mount(viewerPath(OWNED));
    await report([]);
    act(() =>
      opts.at(-1)?.onAskSlots?.([{ key: "gate", kind: "reference", rect: R1 }]),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Ask closed" }));
    expect(
      screen.getByRole("dialog", { name: "Ask details" }),
    ).toHaveTextContent("Closed.");
    expect(screen.queryByRole("group", { name: "Answer options" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    closed = false;
    act(() => events.emitComments(OWNED, 0));
    expect(
      await screen.findByRole("button", { name: "◷ Ask · waiting on Me" }),
    ).toBeVisible();
  });

  it.each([null, 10])(
    "appends incoming asks from the start of the visit (next offset %s)",
    async (nextOffset) => {
      enablePhase2();
      const first = slot("first"),
        arrival = slot("arrival", { ask: ask({ question: "New question?" }) });
      const stamp = "2026-12-01T10:00:00.000Z";
      server.use(
        http.get(`*${R.askSlots(OWNED)}`, ({ request }) => {
          const after = new URL(request.url).searchParams.get("after");
          return HttpResponse.json({
            items: after === stamp ? [arrival] : [first],
            asOf: stamp,
            nextOffset: after ? null : nextOffset,
          });
        }),
      );
      mount(viewerPath(OWNED));
      await report([]);
      act(() =>
        opts.at(-1)?.onAskSlots?.([{ key: "queue", kind: "list", rect: R1 }]),
      );
      expect(await screen.findByText("Ship it Friday?")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Show more" }) !== null).toBe(
        nextOffset !== null,
      );
      act(() => events.emitComments(OWNED, 0));
      expect(await screen.findByText("New question?")).toBeVisible();
      expect(screen.getByText("New")).toBeVisible();
      expect(screen.getAllByRole("listitem").at(-1)).toHaveTextContent(
        "New question?",
      );
    },
  );

  it("fetches one arrival batch per page and continues from Show more", async () => {
    enablePhase2();
    const offsets: string[] = [];
    server.use(
      http.get(`*${R.askSlots(OWNED)}`, ({ request }) => {
        const q = new URL(request.url).searchParams;
        const offset = q.get("offset") ?? "0";
        if (q.has("after")) offsets.push(offset);
        return HttpResponse.json({
          items: [slot(q.has("after") ? `new-${offset}` : "base")],
          nextOffset: q.has("after") && offset === "0" ? 10 : null,
          asOf: "2026-12-01T10:00:00.000Z",
        });
      }),
    );
    mount(viewerPath(OWNED));
    await report([]);
    act(() =>
      opts.at(-1)?.onAskSlots?.([{ key: "team", kind: "list", rect: R1 }]),
    );
    await screen.findByText("Ship it Friday?");
    act(() => events.emitComments(OWNED, 0));
    const more = await screen.findByRole("button", { name: "Show more" });
    expect(offsets).toEqual(["0"]);
    fireEvent.click(more);
    await waitFor(() =>
      expect(screen.getAllByRole("listitem")).toHaveLength(3),
    );
    expect(offsets).toEqual(["0", "10"]);
    expect(screen.getAllByText("New")).toHaveLength(2);
  });

  it("lets a reader inspect another person's row and hides its controls when scrolled away", async () => {
    enablePhase2();
    server.use(
      http.get(`*${R.askSlots(OWNED)}`, () =>
        HttpResponse.json({
          items: [
            slot("other", {
              ask: ask({
                to: [{ kind: "user", id: "sam", name: "Sam", me: false }],
              }),
            }),
          ],
          nextOffset: null,
        }),
      ),
    );
    mount(viewerPath(OWNED));
    await report([]);
    const reportAt = (y: number) =>
      act(() =>
        opts
          .at(-1)
          ?.onAskSlots?.([{ key: "team", kind: "list", rect: { ...R1, y } }]),
      );
    reportAt(20);
    const question = await screen.findByRole("button", {
      name: "Ship it Friday?",
    });
    expect(screen.getByText(/Waiting on Sam/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Landing page" })).toHaveAttribute(
      "href",
      `${viewerPath(OWNED)}?thread=t-other`,
    );
    fireEvent.click(question);
    expect(screen.getByRole("region", { name: "Ask" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Yes, Friday" })).toBeNull();
    reportAt(-500);
    expect(screen.queryByRole("region", { name: "Live asks" })).toBeNull();
    expect(question.closest("[inert]")).toBeTruthy();
  });

  it("renders interactive option buttons on a cross-page placed card, posts to home thread, and refreshes immediately", async () => {
    enablePhase2();
    let answeredBody: unknown = null;
    let decided = false;
    const currentSlot = () =>
      slot("runbook", {
        home: { artifactId: HOME, title: "Opening runbook" },
        note: "Sign off by noon",
        placer: { name: "Sam" },
        ask: ask(
          decided
            ? {
                answer: {
                  optionId: "yes",
                  by: { kind: "user", id: "me", name: "Me", me: true },
                  at: "2026-11-05T11:00:00Z",
                  typed: true,
                  yes: true,
                },
              }
            : {},
        ),
      });
    server.use(
      http.get(`*/api/v1/artifacts/${OWNED}/ask-slots`, () =>
        HttpResponse.json([currentSlot()]),
      ),
      http.post(
        `*${R.commentAnswer(HOME, "t-runbook", "c-runbook")}`,
        async ({ request }) => {
          answeredBody = await request.json();
          decided = true;
          return HttpResponse.json({
            id: "c-runbook",
            body: "Ship it Friday?",
            author: { kind: "agent", name: "Atlas", me: false },
            createdAt: "2026-11-05T10:00:00Z",
            editedAt: null,
            typed: false,
            can: { edit: false, delete: false },
            ask: currentSlot().ask,
          });
        },
      ),
    );

    mount(viewerPath(OWNED));
    await report(["runbook"]);
    const el = await waitFor(() => {
      const c = card("runbook");
      if (!c) throw new Error("no card");
      return c;
    });

    // Context link to home page is preserved.
    expect(
      within(el).getByRole("link", { name: /View context on Opening runbook/ }),
    ).toHaveAttribute("href", `${viewerPath(HOME)}?thread=t-runbook`);

    // Interactive option buttons are rendered right on the placed card.
    const yesBtn = within(el).getByRole("button", { name: /Yes, Friday/ });
    expect(within(el).getByRole("button", { name: /Not yet/ })).toBeEnabled();

    // Clicking posts to the canonical ask on HOME and immediately refreshes the card.
    fireEvent.click(yesBtn);
    await waitFor(() => expect(answeredBody).toEqual({ optionId: "yes" }));
    await waitFor(() =>
      expect(card("runbook")?.textContent).toContain("✓ Decided: Yes, Friday"),
    );
    expect(
      within(card("runbook") as HTMLElement).queryByRole("button", {
        name: /Yes, Friday/,
      }),
    ).toBeNull();
  });

  it("keeps non-addressee / unauthorized viewer in read-only state with no answer buttons", async () => {
    enablePhase2();
    serve([
      slot("other", {
        home: { artifactId: HOME, title: "Opening runbook" },
        ask: ask({
          to: [{ kind: "user", id: "u_sam", name: "Sam", me: false }],
        }),
      }),
    ]);

    mount(viewerPath(OWNED));
    await report(["other"]);
    const el = await waitFor(() => {
      const c = card("other");
      if (!c) throw new Error("no card");
      return c;
    });

    expect(
      within(el).queryByRole("button", { name: /Yes, Friday/ }),
    ).toBeNull();
    expect(within(el).queryByRole("button", { name: /Not yet/ })).toBeNull();
    expect(el.querySelector("[data-ask-slot-readonly]")?.textContent).toContain(
      "Read-only",
    );
    expect(
      within(el).getByRole("link", { name: /View context on Opening runbook/ }),
    ).toBeInTheDocument();
  });

  it("blocks one-click answering on action-asks and directs viewer to context", async () => {
    enablePhase2();
    serve([
      slot("risky", {
        home: { artifactId: HOME, title: "Deploy plan" },
        ask: ask({
          options: [
            {
              id: "deploy",
              label: "Deploy to prod",
              action: "deploy",
            },
            { id: "wait", label: "Wait" },
          ],
        }),
      }),
    ]);

    mount(viewerPath(OWNED));
    await report(["risky"]);
    const el = await waitFor(() => {
      const c = card("risky");
      if (!c) throw new Error("no card");
      return c;
    });

    expect(
      within(el).queryByRole("button", { name: /Deploy to prod/ }),
    ).toBeNull();
    expect(within(el).queryByRole("button", { name: /Wait/ })).toBeNull();
    expect(el.querySelector("[data-ask-slot-risky]")?.textContent).toContain(
      "Action ask — review and answer in context.",
    );
    expect(
      within(el).getByRole("link", { name: /View context on Deploy plan/ }),
    ).toHaveAttribute("href", `${viewerPath(HOME)}?thread=t-risky`);
  });

  it("blocks one-click answering on passkey-gated asks and directs viewer to context", async () => {
    enablePhase2();
    serve([
      slot("passkey", {
        home: { artifactId: HOME, title: "Access change" },
        ask: ask({ confirm: "passkey" }),
      }),
    ]);

    mount(viewerPath(OWNED));
    await report(["passkey"]);
    const el = await waitFor(() => {
      const c = card("passkey");
      if (!c) throw new Error("no card");
      return c;
    });

    expect(
      within(el).queryByRole("button", { name: /Yes, Friday/ }),
    ).toBeNull();
    expect(el.querySelector("[data-ask-slot-risky]")?.textContent).toContain(
      "Verification required — review and answer in context.",
    );
  });

  it("shows pick history ('Was: ...') on a decided placed card when changed", async () => {
    enablePhase2();
    serve([
      slot("changed", {
        home: { artifactId: HOME, title: "Launch checklist" },
        ask: ask({
          closed: true,
          answer: {
            optionId: "no",
            by: { kind: "user", id: "me", name: "Me", me: true },
            at: "2026-11-05T12:00:00Z",
            typed: true,
            yes: true,
            was: { optionId: "yes", at: "2026-11-05T11:00:00Z" },
          },
        }),
      }),
    ]);

    mount(viewerPath(OWNED));
    await report(["changed"]);
    const el = await waitFor(() => {
      const c = card("changed");
      if (!c) throw new Error("no card");
      return c;
    });

    expect(el.textContent).toContain("✓ Decided: Not yet");
    expect(el.querySelector("[data-ask-slot-was]")?.textContent).toBe(
      "Was: Yes, Friday",
    );
  });

  it("hides interactive answer buttons for read-only / guest viewers even when addressed", async () => {
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags = { ...me.flags, "asks.phase2": true };
        me.auth = {
          method: "code",
          readOnly: true,
          cap: "restricted",
          expiresAt: null,
        };
        return HttpResponse.json(me);
      }),
    );
    serve([
      slot("ro-slot", {
        home: { artifactId: HOME, title: "Opening runbook" },
      }),
    ]);

    mount(viewerPath(OWNED));
    await report(["ro-slot"]);
    const el = await waitFor(() => {
      const c = card("ro-slot");
      if (!c) throw new Error("no card");
      return c;
    });

    expect(
      within(el).queryByRole("button", { name: /Yes, Friday/ }),
    ).toBeNull();
    expect(within(el).queryByRole("button", { name: /Not yet/ })).toBeNull();
    expect(el.querySelector("[data-ask-slot-readonly]")?.textContent).toContain(
      "Read-only",
    );
  });

  it("shows 'Closed.' for a closed unanswered action/passkey ask instead of 'review and answer in context'", async () => {
    enablePhase2();
    serve([
      slot("closed-risky", {
        home: { artifactId: HOME, title: "Deploy plan" },
        ask: ask({
          closed: true,
          confirm: "passkey",
          options: [
            { id: "deploy", label: "Deploy to prod", action: "deploy" },
            { id: "wait", label: "Wait" },
          ],
        }),
      }),
    ]);

    mount(viewerPath(OWNED));
    await report(["closed-risky"]);
    const el = await waitFor(() => {
      const c = card("closed-risky");
      if (!c) throw new Error("no card");
      return c;
    });

    expect(el.querySelector("[data-ask-slot-risky]")).toBeNull();
    expect(el.querySelector("[data-ask-slot-readonly]")?.textContent).toBe(
      "Closed.",
    );
  });

  it("clears stale error alert once the slot updates to answered after refetch", async () => {
    enablePhase2();
    let decided = false;
    const currentSlot = () =>
      slot("err-clear", {
        home: { artifactId: HOME, title: "Opening runbook" },
        ask: ask(
          decided
            ? {
                answer: {
                  optionId: "yes",
                  by: { kind: "user", id: "me", name: "Me", me: true },
                  at: "2026-11-05T11:00:00Z",
                  typed: true,
                  yes: true,
                },
              }
            : {},
        ),
      });

    server.use(
      http.get(`*/api/v1/artifacts/${OWNED}/ask-slots`, () =>
        HttpResponse.json([currentSlot()]),
      ),
      http.post(`*${R.commentAnswer(HOME, "t-err-clear", "c-err-clear")}`, () =>
        HttpResponse.json(
          { error: { code: "forbidden", message: "Nope" } },
          { status: 403 },
        ),
      ),
    );

    mount(viewerPath(OWNED));
    await report(["err-clear"]);
    const el = await waitFor(() => {
      const c = card("err-clear");
      if (!c) throw new Error("no card");
      return c;
    });

    fireEvent.click(within(el).getByRole("button", { name: /Yes, Friday/ }));
    await waitFor(() =>
      expect(el.querySelector("[data-ask-slot-error]")).not.toBeNull(),
    );

    // Slot updates to answered via live event refetch: stale error clears.
    decided = true;
    await waitFor(() => expect(events.connections(OWNED)).toBeGreaterThan(0));
    act(() => {
      events.emitComments(OWNED, 0);
    });
    await waitFor(() =>
      expect(card("err-clear")?.textContent).toContain(
        "✓ Decided: Yes, Friday",
      ),
    );
    expect(
      card("err-clear")?.querySelector("[data-ask-slot-error]"),
    ).toBeNull();
  });

  it("renders Decided immediately on click before POST resolves, reconciles on success, and rolls back on 409 (#4190)", async () => {
    enablePhase2();
    let resolvePost!: (res: Response) => void;
    let blockRefetch = false;
    let resolveRefetch!: () => void;
    const refetchGate = new Promise<void>((r) => {
      resolveRefetch = r;
    });
    const baseSlot = () =>
      slot("opt-slot", {
        home: { artifactId: HOME, title: "Opening runbook" },
        ask: ask(),
      });
    server.use(
      http.get(`*/api/v1/artifacts/${OWNED}/ask-slots`, async () => {
        if (blockRefetch) await refetchGate;
        return HttpResponse.json([baseSlot()]);
      }),
      http.post(
        `*${R.commentAnswer(HOME, "t-opt-slot", "c-opt-slot")}`,
        () =>
          new Promise<Response>((r) => {
            resolvePost = r;
          }),
      ),
    );

    mount(viewerPath(OWNED));
    await report(["opt-slot"]);
    const el = await waitFor(() => {
      const c = card("opt-slot");
      if (!c) throw new Error("no card");
      return c;
    });

    // Click option -> immediately shows Decided before POST resolves.
    fireEvent.click(within(el).getByRole("button", { name: /Yes, Friday/ }));
    await waitFor(() =>
      expect(card("opt-slot")?.textContent).toContain("✓ Decided: Yes, Friday"),
    );
    expect(
      card("opt-slot")?.querySelector("section[data-sending]"),
    ).not.toBeNull();

    // Server refuses with 409 -> rolls back to open options and displays inline error.
    await act(async () => {
      resolvePost(new HttpResponse(null, { status: 409 }));
    });
    await waitFor(() =>
      expect(
        card("opt-slot")?.querySelector("[data-ask-slot-error]"),
      ).toHaveTextContent(
        "The agent already closed this ask, so it can't be changed.",
      ),
    );
    expect(
      within(card("opt-slot") as HTMLElement).getByRole("button", {
        name: /Yes, Friday/,
      }),
    ).toBeEnabled();

    // Retry succeeds -> reconciles directly from POST response even while GET refetch is blocked.
    fireEvent.click(
      within(card("opt-slot") as HTMLElement).getByRole("button", {
        name: /Yes, Friday/,
      }),
    );
    await waitFor(() =>
      expect(card("opt-slot")?.textContent).toContain("✓ Decided: Yes, Friday"),
    );
    blockRefetch = true;
    await act(async () => {
      resolvePost(
        HttpResponse.json({
          id: "c-opt-slot",
          body: "Ship it Friday?",
          author: { kind: "agent", name: "Atlas", me: false },
          createdAt: "2026-11-05T10:00:00Z",
          editedAt: null,
          typed: false,
          can: { edit: false, delete: false },
          ask: ask({
            answer: {
              optionId: "yes",
              by: { kind: "user", id: "me", name: "Me", me: true },
              at: "2026-11-05T11:00:00Z",
              typed: true,
              yes: true,
            },
          }),
        }),
      );
    });
    await waitFor(() =>
      expect(
        card("opt-slot")?.querySelector("section[data-sending]"),
      ).toBeNull(),
    );
    expect(card("opt-slot")?.textContent).toContain("✓ Decided: Yes, Friday");
    resolveRefetch();
  });

  it("renders weigh-in picks optimistically on inline AskSlots and rolls back on error (#4190)", async () => {
    enablePhase2();
    let resolveWeigh!: (res: Response) => void;
    const me = { kind: "user" as const, id: "me", name: "Me", me: true };
    const sam = { kind: "user" as const, id: "sam", name: "Sam", me: false };
    serve([
      slot("weigh-slot", {
        home: { artifactId: HOME, title: "Opening runbook" },
        ask: ask({ role: "weigh", decider: sam, to: [me, sam], picks: [] }),
      }),
      slot("signoff-slot", {
        home: { artifactId: HOME, title: "Opening runbook" },
        ask: ask({
          shape: "signoff",
          signoffState: "waiting",
          canSignOff: true,
          to: [me, sam],
          options: [
            { id: "ready", label: "Ready" },
            { id: "not_yet", label: "Not yet" },
          ],
          picks: [],
        }),
      }),
    ]);
    server.use(
      http.post(
        `*${R.commentAnswer(HOME, "t-weigh-slot", "c-weigh-slot")}`,
        () =>
          new Promise<Response>((r) => {
            resolveWeigh = r;
          }),
      ),
    );

    mount(viewerPath(OWNED));
    await report(["weigh-slot", "signoff-slot"]);
    await waitFor(() => {
      expect(card("weigh-slot")).not.toBeNull();
      expect(card("signoff-slot")).not.toBeNull();
    });

    // Weigh-in click immediately shows "✓ Your view: Yes, Friday" before POST resolves.
    fireEvent.click(
      within(card("weigh-slot") as HTMLElement).getByRole("button", {
        name: /Yes, Friday/,
      }),
    );
    await waitFor(() =>
      expect(
        card("weigh-slot")?.querySelector("[data-ask-slot-weighed]"),
      ).toHaveTextContent("✓ Your view: Yes, Friday"),
    );

    // #4510: a stored sign-off slot offers no Ready or Not yet button.
    const retired = card("signoff-slot") as HTMLElement;
    expect(
      within(retired).queryByRole("button", { name: /Ready|Not yet/ }),
    ).toBeNull();
    expect(retired.querySelector("[data-ask-slot-option]")).toBeNull();
    expect(retired.textContent).toContain("Sign-off (retired)");

    // Errors roll the weigh-in back cleanly.
    await act(async () => {
      resolveWeigh(new HttpResponse(null, { status: 500 }));
    });
    await waitFor(() =>
      expect(
        card("weigh-slot")?.querySelector("[data-ask-slot-error]"),
      ).not.toBeNull(),
    );
    expect(
      card("weigh-slot")?.querySelector("[data-ask-slot-weighed]"),
    ).toBeNull();
  });

  it("scopes disabled:opacity-100 strictly to sending state on inline weigh-in slots", async () => {
    enablePhase2();
    let resolveWeigh!: (res: Response) => void;
    const me = {
      kind: "user" as const,
      id: fixtures.me.user.id,
      name: fixtures.me.user.name ?? "Ada",
      me: true,
    };
    const sam = { kind: "user" as const, id: "sam", name: "Sam", me: false };
    let settledPick:
      | {
          by: typeof me;
          optionId: string;
          at: string;
          typed: boolean;
        }
      | undefined;
    server.use(
      http.get(`*/api/v1/artifacts/${OWNED}/ask-slots`, () =>
        HttpResponse.json([
          slot("weigh-style", {
            home: { artifactId: HOME, title: "Opening runbook" },
            ask: ask({
              role: "weigh",
              decider: sam,
              to: [me, sam],
              picks: settledPick ? [settledPick] : [],
            }),
          }),
        ]),
      ),
      http.post(
        `*${R.commentAnswer(HOME, "t-weigh-style", "c-weigh-style")}`,
        () =>
          new Promise<Response>((r) => {
            resolveWeigh = r;
          }),
      ),
    );

    mount(viewerPath(OWNED));
    await report(["weigh-style"]);
    await waitFor(() => {
      expect(card("weigh-style")).not.toBeNull();
    });

    const yesBtn = () =>
      within(card("weigh-style") as HTMLElement).getByRole("button", {
        name: /Yes, Friday/,
      });
    fireEvent.click(yesBtn());

    // While sending: picked option keeps full opacity (`disabled:opacity-100`).
    await waitFor(() => {
      expect(yesBtn()).toHaveAttribute("aria-pressed", "true");
      expect(yesBtn()).toBeDisabled();
    });
    expect(yesBtn().className).toContain("disabled:opacity-100");

    // Once settled: `disabled:opacity-100` is removed so settled inline weigh-ins keep existing styling.
    settledPick = {
      by: me,
      optionId: "yes",
      at: "2026-11-05T11:00:00Z",
      typed: true,
    };
    await act(async () => {
      resolveWeigh(
        HttpResponse.json({
          id: "c-weigh-style",
          body: "Ship it Friday?",
          author: { kind: "agent", name: "Atlas", me: false },
          createdAt: "2026-11-05T10:00:00Z",
          editedAt: null,
          typed: false,
          can: { edit: false, delete: false },
          ask: ask({
            role: "weigh",
            decider: sam,
            to: [me, sam],
            picks: [settledPick],
          }),
        }),
      );
    });
    await waitFor(() =>
      expect(
        card("weigh-style")?.querySelector("section[data-sending]"),
      ).toBeNull(),
    );
    expect(yesBtn()).toHaveAttribute("aria-pressed", "true");
    expect(yesBtn()).toBeDisabled();
    expect(yesBtn().className).not.toContain("disabled:opacity-100");
    expect(yesBtn().className).toContain("disabled:opacity-60");
  });
});

describe("withdraw ask on placed cards (#4401)", () => {
  const enablePhase2 = () => {
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags = { ...me.flags, "asks.phase2": true };
        return HttpResponse.json(me);
      }),
    );
  };
  const meAuthor = { kind: "user" as const, id: "me", name: "Me", me: true };

  it("shows Withdraw on same-page ask authored by the current user", async () => {
    enablePhase2();
    serve([slot("mine", { author: meAuthor })]);
    mount(viewerPath(OWNED));
    await report(["mine"]);
    const el = await waitFor(() => {
      const c = card("mine");
      if (!c) throw new Error("no card");
      return c;
    });
    expect(
      within(el).getByRole("button", { name: "Withdraw" }),
    ).toBeInTheDocument();
  });

  it("allows withdrawal on a closed local card without offering an answer (#4936)", async () => {
    enablePhase2();
    serve([slot("mine", { author: meAuthor, ask: ask({ closed: true }) })]);
    mount(viewerPath(OWNED));
    await report(["mine"]);
    const el = await screen.findByRole("region", { name: "Ask" });
    expect(within(el).getByText("Closed.")).toBeInTheDocument();
    expect(
      within(el).queryByRole("group", { name: "Answer options" }),
    ).toBeNull();
    fireEvent.click(within(el).getByRole("button", { name: "Withdraw" }));
    expect(within(el).getByText("Withdraw ask?")).toBeInTheDocument();
    expect(
      within(el).getByRole("button", { name: "View context in thread" }),
    ).toBeInTheDocument();
  });

  it("hides Withdraw when the ask is not authored by me", async () => {
    enablePhase2();
    serve([slot("other")]);
    mount(viewerPath(OWNED));
    await report(["other"]);
    const el = await waitFor(() => {
      const c = card("other");
      if (!c) throw new Error("no card");
      return c;
    });
    expect(within(el).queryByRole("button", { name: "Withdraw" })).toBeNull();
  });

  it("hides Withdraw on a cross-page card even when authored by me", async () => {
    enablePhase2();
    serve([
      slot("cross", {
        author: meAuthor,
        home: { artifactId: HOME, title: "Other page" },
      }),
    ]);
    mount(viewerPath(OWNED));
    await report(["cross"]);
    const el = await waitFor(() => {
      const c = card("cross");
      if (!c) throw new Error("no card");
      return c;
    });
    expect(within(el).queryByRole("button", { name: "Withdraw" })).toBeNull();
  });

  it("two-step confirm and cancel reverts on slot card", async () => {
    enablePhase2();
    serve([slot("mine", { author: meAuthor })]);
    mount(viewerPath(OWNED));
    await report(["mine"]);
    const el = await waitFor(() => {
      const c = card("mine");
      if (!c) throw new Error("no card");
      return c;
    });
    fireEvent.click(within(el).getByRole("button", { name: "Withdraw" }));
    expect(within(el).getByText("Withdraw ask?")).toBeInTheDocument();
    expect(
      within(el).getByRole("button", { name: "Withdraw" }),
    ).toBeInTheDocument();
    fireEvent.click(within(el).getByRole("button", { name: "Cancel" }));
    expect(within(el).queryByText("Withdraw ask?")).toBeNull();
    expect(
      within(el).getByRole("button", { name: "Withdraw" }),
    ).toBeInTheDocument();
  });

  it("confirming Withdraw calls POST .../withdraw and the slot disappears", async () => {
    enablePhase2();
    let withdrawn = false;
    const currentSlot = () =>
      slot("mine", {
        author: meAuthor,
        ask: ask(
          withdrawn
            ? { withdrawn: { at: "2026-11-05T11:00:00Z" }, closed: true }
            : {},
        ),
      });
    server.use(
      http.get(`*/api/v1/artifacts/${OWNED}/ask-slots`, () =>
        HttpResponse.json([currentSlot()]),
      ),
      http.post(`*${R.commentWithdraw(OWNED, "t-mine", "c-mine")}`, () => {
        withdrawn = true;
        return HttpResponse.json({
          id: "c-mine",
          body: "Ship it Friday?",
          author: meAuthor,
          createdAt: "2026-11-05T10:00:00Z",
          editedAt: null,
          typed: false,
          can: { edit: false, delete: false },
          ask: currentSlot().ask,
        });
      }),
    );
    mount(viewerPath(OWNED));
    await report(["mine"]);
    const el = await waitFor(() => {
      const c = card("mine");
      if (!c) throw new Error("no card");
      return c;
    });
    fireEvent.click(within(el).getByRole("button", { name: "Withdraw" }));
    fireEvent.click(within(el).getByRole("button", { name: "Withdraw" }));
    await waitFor(() => expect(card("mine")).toBeNull());
    await waitFor(() => expect(sizes()).toContainEqual(["mine", 0]));
  });

  it("shows inline error on withdraw failure", async () => {
    enablePhase2();
    serve([slot("mine", { author: meAuthor })]);
    server.use(
      http.post(`*${R.commentWithdraw(OWNED, "t-mine", "c-mine")}`, () =>
        HttpResponse.json(
          { error: { code: "forbidden", message: "Not allowed" } },
          { status: 403 },
        ),
      ),
    );
    mount(viewerPath(OWNED));
    await report(["mine"]);
    const el = await waitFor(() => {
      const c = card("mine");
      if (!c) throw new Error("no card");
      return c;
    });
    fireEvent.click(within(el).getByRole("button", { name: "Withdraw" }));
    fireEvent.click(within(el).getByRole("button", { name: "Withdraw" }));
    await waitFor(() =>
      expect(within(el).getByRole("alert")).toBeInTheDocument(),
    );
  });
});

describe("clip-path from iframe sticky/fixed occlusion (#4373)", () => {
  it("applies clip-path: inset(...) when clipTop > 0", async () => {
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags = { ...me.flags, "asks.phase2": false };
        return HttpResponse.json(me);
      }),
    );
    serve([slot("clipped")]);
    mount(viewerPath(OWNED));
    await act(async () => {
      await waitFor(() => expect(opts.length).toBeGreaterThan(0));
      opts.at(-1)?.onHello();
      opts.at(-1)?.onAskSlots?.([
        {
          key: "clipped",
          rect: { x: 20, y: 100, width: 400, height: 180, clipTop: 30 },
        },
      ]);
    });
    await waitFor(() => expect(card("clipped")).not.toBeNull());
    expect(card("clipped")?.style.clipPath).toBe("inset(30px 0px 0px 0px)");
    expect(card("clipped")?.style.visibility).toBe("visible");
    expect(card("clipped")?.style.pointerEvents).toBe("auto");
  });

  it("applies clip-path: inset(...) with both clipTop and clipBottom", async () => {
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags = { ...me.flags, "asks.phase2": false };
        return HttpResponse.json(me);
      }),
    );
    serve([slot("both")]);
    mount(viewerPath(OWNED));
    await act(async () => {
      await waitFor(() => expect(opts.length).toBeGreaterThan(0));
      opts.at(-1)?.onHello();
      opts.at(-1)?.onAskSlots?.([
        {
          key: "both",
          rect: {
            x: 20,
            y: 100,
            width: 400,
            height: 180,
            clipTop: 20,
            clipBottom: 15,
          },
        },
      ]);
    });
    await waitFor(() => expect(card("both")).not.toBeNull());
    expect(card("both")?.style.clipPath).toBe("inset(20px 0px 15px 0px)");
  });

  it("hides fully occluded card when clipTop + clipBottom >= height - 1", async () => {
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags = { ...me.flags, "asks.phase2": false };
        return HttpResponse.json(me);
      }),
    );
    serve([slot("hidden")]);
    mount(viewerPath(OWNED));
    await act(async () => {
      await waitFor(() => expect(opts.length).toBeGreaterThan(0));
      opts.at(-1)?.onHello();
      opts.at(-1)?.onAskSlots?.([
        {
          key: "hidden",
          rect: {
            x: 20,
            y: 100,
            width: 400,
            height: 120,
            clipTop: 120,
          },
        },
      ]);
    });
    await waitFor(() => expect(card("hidden")).not.toBeNull());
    expect(card("hidden")?.style.visibility).toBe("hidden");
    expect(card("hidden")?.style.pointerEvents).toBe("none");
  });

  it("clears clip-path when clipTop and clipBottom are both 0 or absent", async () => {
    server.use(
      http.get(`*${R.me}`, () => {
        const me = structuredClone(fixtures.me);
        me.flags = { ...me.flags, "asks.phase2": false };
        return HttpResponse.json(me);
      }),
    );
    serve([slot("unclipped")]);
    mount(viewerPath(OWNED));
    await act(async () => {
      await waitFor(() => expect(opts.length).toBeGreaterThan(0));
      opts.at(-1)?.onHello();
      opts.at(-1)?.onAskSlots?.([
        {
          key: "unclipped",
          rect: { x: 20, y: 100, width: 400, height: 180 },
        },
      ]);
    });
    await waitFor(() => expect(card("unclipped")).not.toBeNull());
    expect(card("unclipped")?.style.clipPath).toBe("");
    expect(card("unclipped")?.style.visibility).toBe("visible");
  });
});
