import { ANON_ID_HEADER, R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  configure,
  fireEvent,
  getConfig,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ACTIONS, ACTIONS_PLAIN } from "../src/viewer/comments/CommentsBody";
import { fullPath } from "../src/viewer/paths";
import { installClock, settle } from "./clock";
import {
  calls,
  events,
  installHarness,
  lastClient,
  mount,
  mountHosted,
  server,
  wait,
} from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

type Opts = {
  iframe: HTMLIFrameElement;
  url: string;
  onHello: () => void;
  onInteracted: () => void;
  onCommentSelect: (a: unknown) => void;
  onCommentPositions: (p: unknown[]) => void;
  onCommentOpen: (id: string) => void;
  onCommentSelection: (has: boolean, bottom: number) => void;
  onCommentAway: () => void;
};
const opts: Opts[] = [];
const setMode = vi.fn();
const setComments = vi.fn();
const focus = vi.fn();
const commentOnSelection = vi.fn();
const clearSelection = vi.fn();
// Like the real bridge, the mock loads the frame (Shell ignores earlier loads).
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
        setCommentsMode: setMode,
        setComments,
        focusComment: focus,
        commentOnSelection,
        clearSelection,
      };
    },
  };
});

installHarness();

// Most waits here follow a write: the PATCH or POST, then the list refetch it
// invalidates (a second round trip through MSW), then the render. Each hop is
// CPU-bound and slows about 30x on a loaded runner (#1004), which can pass
// setup.ts's 5 s asyncUtilTimeout. Stay under the test timeout so a wait that
// never resolves still reports its own failure.
const defaultAsyncTimeout = getConfig().asyncUtilTimeout;
beforeAll(() => configure({ asyncUtilTimeout: FIRST_LOAD_MS }));
afterAll(() => configure({ asyncUtilTimeout: defaultAsyncTimeout }));

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as { id: string }
).id;
const PUBLIC = (
  fixtures.artifacts.find((a) => a.title === "Q4 report") as { id: string }
).id;

const oneThread = {
  id: "t1",
  anchor: { kind: "note" },
  version: 1,
  status: "open",
  resolvedBy: null,
  resolvedAt: null,
  createdAt: "2026-11-05T10:00:00Z",
  comments: [
    {
      id: "c1",
      body: "From someone",
      author: { kind: "guest", name: "Guest", me: false },
      createdAt: "2026-11-05T10:00:00Z",
      editedAt: null,
      typed: false,
      can: { edit: false, delete: false },
    },
  ],
};

/** A viewport: matchMedia answers the two breakpoints the comments layout uses. */
const viewport = (width: number, coarse = false, reduced = false) => {
  const eval_ = (q: string) =>
    q === "(min-width: 960px)"
      ? width >= 960
      : q === "(max-width: 600px)"
        ? width <= 600
        : q === "(max-width: 599.98px)"
          ? width < 600
          : q === "(pointer: coarse)"
            ? coarse
            : q === "(prefers-reduced-motion: reduce)"
              ? reduced
              : false;
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches: eval_(q),
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
};

const hello = () =>
  act(async () => {
    await waitFor(() => expect(opts.length).toBeGreaterThan(0));
    opts.at(-1)?.onHello();
  });
/** The column starts closed (#1731): open it with the Comments button. */
const col = async () => {
  const b = await screen.findByRole("button", { name: /^Comments/ });
  if (!screen.queryByRole("complementary", { name: "Side panel" }))
    fireEvent.click(b);
  return screen.findByRole("complementary", { name: "Side panel" });
};
const findSheet = () =>
  screen.findByRole("complementary", { name: "Side panel" });
const querySheet = () =>
  screen.queryByRole("complementary", { name: "Side panel" });
const legacyCol = async () => {
  const b = await screen.findByRole("button", { name: /^Comments/ });
  if (!screen.queryByRole("complementary", { name: "Comments" }))
    fireEvent.click(b);
  return screen.findByRole("complementary", { name: "Comments" });
};
const legacyDialog = () => screen.findByRole("dialog", { name: "Comments" });
const asSignedOutOwned = () =>
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json(
        { error: { code: "unauthorized", message: "no" } },
        { status: 401 },
      ),
    ),
    http.get(`*${R.artifact(OWNED)}`, () =>
      HttpResponse.json({
        ...fixtures.artifacts.find((a) => a.id === OWNED),
        visibility: "public",
        comments: true,
        access: "viewer",
        can: {
          edit: false,
          share: false,
          setVisibility: false,
          delete: false,
          transfer: false,
          move: false,
          dataWrite: false,
          readComments: true,
          comment: true,
        },
      }),
    ),
  );
// #2179: a one-reply thread has no replies button; its quote opens it.
const openReplied = async (c: HTMLElement) => {
  const card = (
    await within(c).findByText("Agreed, shorter is better.")
  ).closest("[data-thread]") as HTMLElement;
  fireEvent.click(
    within(card).getByRole("button", { name: /^Show (in page|pin)/ }),
  );
};
const threadIds = () =>
  [...document.querySelectorAll("[data-thread]")].map((e) =>
    e.getAttribute("data-thread"),
  );

beforeEach(() => {
  opts.length = 0;
  setMode.mockClear();
  setComments.mockClear();
  focus.mockClear();
  commentOnSelection.mockClear();
  viewport(1280);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The SidePanel Comments tab's count badge (open threads). */
const commentsCount = (c: HTMLElement) =>
  within(c)
    .getByRole("tab", { name: /^Comments/ })
    .querySelector(".scnt")?.textContent;

installClock();

describe("comments: layouts", () => {
  it("is a column beside the page at 960px and up, with the open count on the button", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      await within(c).findByText("Can we tighten this headline?"),
    ).toBeInTheDocument();
    expect(commentsCount(c)).toBe("1");
    expect(
      screen.getByRole("button", { name: "Comments, 1 open" }),
    ).toBeInTheDocument();
    // Resolved ones are hidden until asked for.
    expect(within(c).queryByText("Looks good overall.")).toBeNull();
    fireEvent.click(within(c).getByRole("button", { name: "Resolved (1)" }));
    expect(within(c).getByText("Looks good overall.")).toBeInTheDocument();
    fireEvent.click(within(c).getByRole("button", { name: "All (1)" }));
    expect(within(c).queryByText("Looks good overall.")).toBeNull();
  });

  it("folds into a Comments tab of the side panel below 960px", async () => {
    viewport(800);
    mount(viewerPath(OWNED));
    const btn = await screen.findByRole("button", { name: "Comments, 1 open" });
    expect(querySheet()).toBeNull();
    fireEvent.click(btn);
    const tab = await screen.findByRole("tab", { name: "Comments1" });
    expect(tab).toHaveAttribute("data-state", "active");
    expect(
      await screen.findByText("Can we tighten this headline?"),
    ).toBeInTheDocument();
  });

  it("an empty list in the side panel still shows its empty state and grows (#1711)", async () => {
    // CommentsBody is `flex-none` only in the phone sheet's short height; the
    // panel keeps the growing list (its scroll area is a block, so the class is
    // inert there either way) and its empty state.
    viewport(800);
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({ threads: [], open: 0, truncated: false }),
      ),
    );
    mount(viewerPath(OWNED));
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    const tab = await screen.findByRole("tab", { name: /^Comments/ });
    expect(tab).toHaveAttribute("data-state", "active");
    const empty = await screen.findByText(/No comments yet/);
    const body = empty.closest("div.flex") as HTMLElement;
    expect(body.className).toContain("flex-1");
    expect(body.className).not.toContain("flex-none");
  });

  it("is a bottom sheet on phones", async () => {
    viewport(400);
    mount(viewerPath(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    );
    const sheet = await findSheet();
    expect(sheet).toHaveAttribute("data-flat-shelf");
    expect(
      await within(sheet).findByText("Can we tighten this headline?"),
    ).toBeInTheDocument();
    fireEvent.keyDown(sheet, { key: "Escape" });
    await waitFor(() => expect(querySheet()).toBeNull());
  });

  it("focusing a composer in the half-height phone sheet expands it", async () => {
    viewport(400);
    mount(viewerPath(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    );
    const sheet = await findSheet();
    expect(sheet).toHaveAttribute("data-sheet-height", "half");
    const box = await within(sheet).findAllByRole("textbox");
    fireEvent.focus(box[0] as HTMLElement);
    expect(sheet).toHaveAttribute("data-sheet-height", "full");
  });

  it("a phone sheet shrinks further while a pin card is open, so its pin stays in view (#1657)", async () => {
    viewport(400);
    asSignedOutOwned();
    const pin = (id: string, y: number) => ({
      ...oneThread,
      id,
      anchor: { kind: "pin", version: 1, x: 0.5, y, contentHash: null },
    });
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [pin("p1", 0.4), pin("p2", 0.7)],
          open: 2,
          truncated: false,
        }),
      ),
    );
    mount(viewerPath(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: "Comments, 2 open" }),
    );
    const sheet = await legacyDialog();
    expect(sheet).toHaveAttribute("data-sheet-height", "half");
    // The frame opens the pin's card: the sheet gives the image back.
    await act(async () => opts.at(-1)?.onCommentOpen("p1"));
    expect(sheet).toHaveAttribute("data-sheet-height", "pin");
    // The handle still wins: a reader who wants the list gets the full sheet.
    fireEvent.click(screen.getByRole("button", { name: "Expand comments" }));
    expect(sheet).toHaveAttribute("data-sheet-height", "full");
    // Opening a card from full shrinks it again, and moving pin to pin too
    // (the effect keys on the pin, not on "a pin is open").
    await act(async () => opts.at(-1)?.onCommentOpen("p2"));
    expect(sheet).toHaveAttribute("data-sheet-height", "pin");
    fireEvent.click(screen.getByRole("button", { name: "Expand comments" }));
    expect(sheet).toHaveAttribute("data-sheet-height", "full");
    await act(async () => opts.at(-1)?.onCommentOpen("p1"));
    expect(sheet).toHaveAttribute("data-sheet-height", "pin");
  });

  describe("a pin with replies in the short sheet (#1783)", () => {
    const threadOf = (id: string, n: number) => ({
      ...oneThread,
      id,
      anchor: { kind: "pin", version: 1, x: 0.5, y: 0.4, contentHash: null },
      comments: Array.from({ length: n }, (_, i) => ({
        ...oneThread.comments[0],
        id: `${id}-c${i}`,
        body: `${id} comment ${i}`,
      })),
    });
    // jsdom measures nothing: the floating row's outlet is 56px once shown.
    let outletH = 56;
    const realH = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetHeight",
    );
    let rule: HTMLStyleElement;
    beforeEach(() => {
      // jsdom has no Tailwind: the sheet's scroller needs its overflow.
      rule = document.createElement("style");
      rule.textContent = ".overflow-y-auto{overflow-y:auto}";
      document.head.append(rule);
      outletH = 56;
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
        configurable: true,
        get() {
          return (this as HTMLElement).hasAttribute("data-oa-action-outlet")
            ? outletH
            : 0;
        },
      });
    });
    afterEach(() => {
      rule.remove();
      if (realH)
        Object.defineProperty(HTMLElement.prototype, "offsetHeight", realH);
      else
        delete (HTMLElement.prototype as { offsetHeight?: number })
          .offsetHeight;
    });
    const open = async (reduced = false) => {
      viewport(400, false, reduced);
      asSignedOutOwned();
      server.use(
        http.get(`*${R.comments(OWNED)}`, () =>
          HttpResponse.json({
            threads: [threadOf("p0", 1), threadOf("p1", 2), threadOf("p3", 4)],
            open: 3,
            truncated: false,
          }),
        ),
      );
      mount(viewerPath(OWNED));
      fireEvent.click(
        await screen.findByRole("button", { name: "Comments, 3 open" }),
      );
      return legacyDialog();
    };
    it("a pin with replies takes the half height; one without keeps the pin height", async () => {
      const sheet = await open();
      await act(async () => opts.at(-1)?.onCommentOpen("p0"));
      expect(sheet).toHaveAttribute("data-sheet-height", "pin");
      expect(sheet).not.toHaveAttribute("data-pin-replies");
      expect(sheet.className).toContain(
        "data-[pin-replies]:data-[sheet-height=pin]:h-[50dvh]",
      );
      await act(async () => opts.at(-1)?.onCommentOpen("p1"));
      expect(sheet).toHaveAttribute("data-pin-replies");
    });
    it("opening a 3-reply pin scrolls its last reply to the end, above the row, smoothly", async () => {
      const spy = vi.fn();
      Element.prototype.scrollTo = spy;
      await open();
      await act(async () => opts.at(-1)?.onCommentOpen("p3"));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith({
          top: expect.any(Number),
          behavior: "smooth",
        }),
      );
      const el = document.querySelector(
        '[data-comment="p3-c3"]',
      ) as HTMLElement;
      expect(el.style.scrollMarginBottom).toBe("56px");
    });
    it("the margin uses the row's height once the outlet shows, even after the first frame", async () => {
      const spy = vi.fn();
      Element.prototype.scrollTo = spy;
      let fire: () => void = () => {};
      const OriginalRO = globalThis.ResizeObserver;
      globalThis.ResizeObserver = class {
        constructor(cb: () => void) {
          fire = cb;
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      } as unknown as typeof ResizeObserver;
      try {
        outletH = 0; // hidden at the first frame
        await open();
        await act(async () => opts.at(-1)?.onCommentOpen("p3"));
        await settle(50);
        expect(spy).not.toHaveBeenCalledWith(
          expect.objectContaining({ behavior: "smooth" }),
        );
        outletH = 56; // the composer claims it
        act(() => fire());
        expect(spy).toHaveBeenCalledWith({
          top: expect.any(Number),
          behavior: "smooth",
        });
        const el = document.querySelector(
          '[data-comment="p3-c3"]',
        ) as HTMLElement;
        expect(el.style.scrollMarginBottom).toBe("56px");
      } finally {
        globalThis.ResizeObserver = OriginalRO;
      }
    });
    it("focusing the reply box after the first measure doesn't scroll again", async () => {
      const spy = vi.fn();
      Element.prototype.scrollTo = spy;
      let fire: () => void = () => {};
      let disconnected = false;
      const OriginalRO = globalThis.ResizeObserver;
      globalThis.ResizeObserver = class {
        constructor(cb: () => void) {
          fire = cb;
        }
        observe() {}
        disconnect() {
          disconnected = true;
        }
        unobserve() {}
      } as unknown as typeof ResizeObserver;
      try {
        await open();
        await act(async () => opts.at(-1)?.onCommentOpen("p3"));
        await waitFor(() =>
          expect(spy).toHaveBeenCalledWith({
            top: expect.any(Number),
            behavior: "smooth",
          }),
        );
        expect(disconnected).toBe(true);
        const calls = spy.mock.calls.length;
        outletH = 0; // the sheet grew for typing: the outlet is gone
        act(() => fire());
        expect(spy.mock.calls.length).toBe(calls);
      } finally {
        globalThis.ResizeObserver = OriginalRO;
      }
    });
    it("no outlet (the wide overlay at pin height): no last-reply scroll", async () => {
      const spy = vi.fn();
      Element.prototype.scrollTo = spy;
      viewport(800);
      server.use(
        http.get(`*${R.comments(OWNED)}`, () =>
          HttpResponse.json({
            threads: [threadOf("p3", 4)],
            open: 1,
            truncated: false,
          }),
        ),
      );
      mount(fullPath(OWNED));
      fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
      const overlay = await legacyDialog();
      expect(overlay).toHaveAttribute("data-sheet-height", "half");
      await act(async () => opts.at(-1)?.onCommentOpen("p3"));
      expect(overlay).toHaveAttribute("data-sheet-height", "pin");
      await settle(50);
      expect(overlay.querySelector("[data-oa-action-outlet]")).toBeNull();
      expect(spy).not.toHaveBeenCalledWith(
        expect.objectContaining({ behavior: "smooth" }),
      );
    });
    it("a single reply gets no extra scroll", async () => {
      const spy = vi.fn();
      Element.prototype.scrollTo = spy;
      await open();
      await act(async () => opts.at(-1)?.onCommentOpen("p1"));
      await settle(50);
      expect(spy).not.toHaveBeenCalledWith(
        expect.objectContaining({ behavior: "smooth" }),
      );
    });
    it("reduced motion: the scroll is not smooth", async () => {
      const spy = vi.fn();
      Element.prototype.scrollTo = spy;
      await open(true);
      await act(async () => opts.at(-1)?.onCommentOpen("p3"));
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith({
          top: expect.any(Number),
          behavior: "auto",
        }),
      );
    });
  });

  it("the short pin sheet floats the open card's action row in the sheet, clear of the home indicator (#1711)", async () => {
    viewport(400);
    asSignedOutOwned();
    const posts = calls("POST");
    const pin = (id: string, y: number) => ({
      ...oneThread,
      id,
      anchor: { kind: "pin", version: 1, x: 0.5, y, contentHash: null },
    });
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [pin("p1", 0.4), pin("p2", 0.7)],
          open: 2,
          truncated: false,
        }),
      ),
    );
    mount(viewerPath(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: "Comments, 2 open" }),
    );
    const sheet = await legacyDialog();
    // No card is open yet, so nothing floats and the sheet has no outlet.
    expect(sheet.querySelector("[data-oa-action-outlet]")).toBeNull();
    await act(async () => opts.at(-1)?.onCommentOpen("p1"));
    // The outlet is a direct child of the sheet's scroller, stuck to its
    // bottom edge: the row stays in view for a long thread scrolled to its top.
    const outlet = await waitFor(() => {
      const el = sheet.querySelector("[data-oa-action-outlet]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(outlet.parentElement?.className).toContain("overflow-y-auto");
    expect(outlet.className).toContain("sticky");
    expect(outlet.className).toContain("bottom-0");
    // The list keeps its content height (`flex-none`: no shrink, and no zero
    // basis either): when a card is scrolled into view, a compressed body would
    // carry the row up to the sheet's top instead.
    const body = outlet.previousElementSibling as HTMLElement;
    expect(body.className).toContain("flex-none");
    expect(body.className).not.toContain("flex-1");
    // A short list still leaves the row at the sheet's bottom edge.
    expect(outlet.className).toContain("mt-auto");
    // And it clears a phone's home indicator.
    expect(outlet.className).toContain("safe-area-inset-bottom");
    // The row moved out of the card, and still acts for it.
    const row = await within(outlet).findByRole("button", { name: "Reply" });
    expect(row.closest("[data-oa-actions]")).not.toBeNull();
    const card = sheet.querySelector('[data-thread="p1"]') as HTMLElement;
    expect(card.contains(row)).toBe(false);
    // Scrolled: the card is scrolled into view (its own autoscroll), and the
    // row is still the outlet's, not carried back into the card.
    const scroller = outlet.parentElement as HTMLElement;
    Object.defineProperty(scroller, "scrollTop", {
      value: 240,
      configurable: true,
      writable: true,
    });
    fireEvent.scroll(scroller);
    await wait(30);
    expect(card.contains(row)).toBe(false);
    expect(outlet.contains(row)).toBe(true);
    expect(
      within(card)
        .getByRole("textbox", { name: "Reply" })
        .hasAttribute("data-oa-field"),
    ).toBe(true);
    fireEvent.change(within(card).getByRole("textbox", { name: "Reply" }), {
      target: { value: "Floats" },
    });
    fireEvent.click(within(outlet).getByRole("button", { name: "Reply" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body).toEqual({ body: "Floats" });
    // A sheet the reader expands keeps the row in the card, where the reader
    // can see the box it belongs to.
    fireEvent.click(screen.getByRole("button", { name: "Expand comments" }));
    expect(sheet).toHaveAttribute("data-sheet-height", "full");
    expect(sheet.querySelector("[data-oa-action-outlet]")).toBeNull();
    expect(
      within(card as HTMLElement).getByRole("button", { name: "Reply" }),
    ).toBeInTheDocument();
  });

  it("typing in the pin sheet's reply box expands the sheet and puts the row back in the card (#1711)", async () => {
    // #1657's expand gives the phone keyboard its room; the card's own composer
    // then holds the row, right under the box the reader is typing in.
    viewport(400);
    asSignedOutOwned();
    const pin = {
      ...oneThread,
      id: "p1",
      anchor: { kind: "pin", version: 1, x: 0.5, y: 0.4, contentHash: null },
    };
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({ threads: [pin], open: 1, truncated: false }),
      ),
    );
    mount(viewerPath(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    );
    const sheet = await legacyDialog();
    await act(async () => opts.at(-1)?.onCommentOpen("p1"));
    expect(sheet).toHaveAttribute("data-sheet-height", "pin");
    const outlet = await waitFor(() => {
      const el = sheet.querySelector("[data-oa-action-outlet]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    const card = sheet.querySelector('[data-thread="p1"]') as HTMLElement;
    fireEvent.focus(within(card).getByRole("textbox", { name: "Reply" }));
    expect(sheet).toHaveAttribute("data-sheet-height", "full");
    // No outlet in a sheet the reader can see the whole card in.
    expect(sheet.querySelector("[data-oa-action-outlet]")).toBeNull();
    expect(outlet.isConnected).toBe(false);
    const row = within(card).getByRole("button", { name: "Reply" });
    expect(row.closest("[data-oa-actions]")).not.toBeNull();
    fireEvent.change(within(card).getByRole("textbox", { name: "Reply" }), {
      target: { value: "Typed" },
    });
  });

  it("the wide overlay never floats the row, even with a pin card open (#1711)", async () => {
    viewport(1280);
    const pin = {
      ...oneThread,
      id: "p1",
      anchor: { kind: "pin", version: 1, x: 0.5, y: 0.4, contentHash: null },
    };
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({ threads: [pin], open: 1, truncated: false }),
      ),
    );
    mount(fullPath(OWNED));
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    const overlay = await legacyDialog();
    await act(async () => opts.at(-1)?.onCommentOpen("p1"));
    expect(overlay.querySelector("[data-oa-action-outlet]")).toBeNull();
    const card = overlay.querySelector('[data-thread="p1"]') as HTMLElement;
    const row = await within(card).findByRole("button", { name: "Reply" });
    expect(row.closest("[data-oa-actions]")).not.toBeNull();
  });

  it("the short pin sheet drops the whole-page box, so the pinned card is the only thing there (#1783)", async () => {
    // The short height exists to read one pinned card (#1657). The whole-page
    // box above the list filled it and left the open card below the fold: the
    // reader saw an action row with no card above it.
    viewport(390);
    asSignedOutOwned();
    const [c1] = oneThread.comments;
    const pin = {
      ...oneThread,
      id: "p1",
      anchor: { kind: "pin", version: 1, x: 0.5, y: 0.4, contentHash: null },
      comments: [
        { ...c1, id: "c1", body: "Which pin is this?" },
        { ...c1, id: "c2", body: "The one on the button." },
      ],
    };
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({ threads: [pin], open: 1, truncated: false }),
      ),
    );
    mount(viewerPath(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    );
    const sheet = await legacyDialog();
    const wholePage = () =>
      within(sheet).queryByRole("textbox", {
        name: "Comment on the whole page",
      });
    // jsdom loads no CSS, so `hidden` is a class here, not a display: none.
    const wrapper = () =>
      wholePage()?.closest("div.hidden, div.contents") as HTMLElement | null;
    // Half height: the box is part of the list. A draft is typed into it.
    const box = wholePage();
    expect(box).not.toBeNull();
    expect(wrapper()?.className).toContain("contents");
    fireEvent.change(box as HTMLElement, {
      target: { value: "Whole page: the hero is too loud" },
    });
    await act(async () => opts.at(-1)?.onCommentOpen("p1"));
    expect(sheet).toHaveAttribute("data-sheet-height", "pin");
    // Short: the box is hidden (not unmounted: the draft has to survive a pin
    // tap), and the pinned card with its reply is there, so the reader is not
    // left with only an action row.
    expect(wrapper()?.className).toContain("hidden");
    expect(within(sheet).getByText("Which pin is this?")).toBeInTheDocument();
    expect(
      within(sheet).getByText("The one on the button."),
    ).toBeInTheDocument();
    expect(
      within(sheet).getByRole("button", { name: "Reply" }),
    ).toBeInTheDocument();
    // A taller sheet brings the box back with the draft still in it.
    fireEvent.click(screen.getByRole("button", { name: "Expand comments" }));
    expect(sheet).toHaveAttribute("data-sheet-height", "full");
    expect(wholePage()).toHaveValue("Whole page: the hero is too loud");
    expect(wrapper()?.className).toContain("contents");
    // The other way a sheet grows: typing a reply (#1657). Same result, and the
    // whole-page draft is still there.
    fireEvent.click(screen.getByRole("button", { name: "Shrink comments" }));
    expect(sheet).toHaveAttribute("data-sheet-height", "pin");
    fireEvent.focus(within(sheet).getByRole("textbox", { name: "Reply" }));
    expect(sheet).toHaveAttribute("data-sheet-height", "full");
    expect(wrapper()?.className).toContain("contents");
    expect(wholePage()).toHaveValue("Whole page: the hero is too loud");
  });

  it("the phone sheet has a handle that toggles two heights and a backdrop that closes it", async () => {
    viewport(400);
    mount(viewerPath(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    );
    const sheet = await findSheet();
    expect(sheet).toHaveAttribute("data-sheet-height", "half");
    fireEvent.click(screen.getByRole("button", { name: "Expand comments" }));
    expect(sheet).toHaveAttribute("data-sheet-height", "full");
    fireEvent.click(screen.getByRole("button", { name: "Shrink comments" }));
    expect(sheet).toHaveAttribute("data-sheet-height", "half");
    // Dragging the handle up goes to full height; the click that follows does not undo it.
    const handle = screen.getByRole("button", { name: "Expand comments" });
    fireEvent.pointerDown(handle, { clientY: 300 });
    fireEvent.pointerUp(handle, { clientY: 200 });
    fireEvent.click(handle);
    expect(sheet).toHaveAttribute("data-sheet-height", "full");
    // A tap after a finished drag still toggles (the flag is reset on pointerdown).
    fireEvent.pointerDown(handle, { clientY: 100 });
    fireEvent.pointerUp(handle, { clientY: 100 });
    fireEvent.click(handle);
    expect(sheet).toHaveAttribute("data-sheet-height", "half");
    // A cancelled pointer clears the drag: the up that follows is ignored.
    fireEvent.pointerDown(handle, { clientY: 300 });
    fireEvent.pointerCancel(handle);
    fireEvent.pointerUp(handle, { clientY: 100 });
    expect(sheet).toHaveAttribute("data-sheet-height", "half");
    const backdrop = document.querySelector("[data-sheet-backdrop]");
    expect(backdrop).not.toBeNull();
    fireEvent.click(backdrop as Element);
    await waitFor(() => expect(querySheet()).toBeNull());
  });

  it("Esc closes the phone sheet from the page, not only from inside it (#3053)", async () => {
    viewport(400);
    mount(viewerPath(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    );
    await findSheet();
    expect(document.querySelector("[data-sheet-backdrop]")).not.toBeNull();
    // The reader's focus is on the page, not in the sheet: Esc must still close
    // it, or the dimmed backdrop stays over everything.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(querySheet()).toBeNull());
    expect(document.querySelector("[data-sheet-backdrop]")).toBeNull();
  });

  it("a phone sheet left by rotating does not come back, with its backdrop, on rotating again (#3053)", async () => {
    // A viewport whose width can change after mount, firing the change events.
    let width = 400;
    const listeners = new Set<() => void>();
    const evalQuery = (q: string) =>
      q === "(min-width: 960px)"
        ? width >= 960
        : q === "(max-width: 600px)"
          ? width <= 600
          : q === "(max-width: 599.98px)"
            ? width < 600
            : false;
    vi.spyOn(window, "matchMedia").mockImplementation(
      (q: string) =>
        ({
          get matches() {
            return evalQuery(q);
          },
          media: q,
          addEventListener: (_: string, cb: () => void) => listeners.add(cb),
          removeEventListener: (_: string, cb: () => void) =>
            listeners.delete(cb),
        }) as unknown as MediaQueryList,
    );
    const rotate = (to: number) =>
      act(async () => {
        width = to;
        for (const cb of [...listeners]) cb();
      });
    asSignedOutOwned();
    mount(viewerPath(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    );
    await legacyDialog();
    expect(document.querySelector("[data-sheet-backdrop]")).not.toBeNull();
    // Out of the phone layout: the sheet and its backdrop are gone together.
    await rotate(1280);
    expect(
      screen.queryByRole("dialog", { name: "Comments" }),
    ).not.toBeInTheDocument();
    expect(document.querySelector("[data-sheet-backdrop]")).toBeNull();
    // Back to the phone layout: nothing was asked for, nothing is raised.
    await rotate(400);
    expect(
      screen.queryByRole("dialog", { name: "Comments" }),
    ).not.toBeInTheDocument();
    expect(document.querySelector("[data-sheet-backdrop]")).toBeNull();
  });

  it("Esc with words in the composer keeps the sheet, as before (#3053)", async () => {
    viewport(400);
    mount(viewerPath(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    );
    await findSheet();
    const box = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.change(box, { target: { value: "Half typed" } });
    fireEvent.keyDown(box, { key: "Escape" });
    // The field keeps the key: the draft stays and the sheet stays up.
    expect(querySheet()).not.toBeNull();
    expect(box).toHaveValue("Half typed");
  });

  it("shows no Comments button, column or frame highlights when the setting is off", async () => {
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({
          ...fixtures.artifacts.find((a) => a.id === OWNED),
          comments: false,
        }),
      ),
    );
    mount(viewerPath(OWNED));
    await screen.findByRole("button", { name: "More actions" });
    await hello();
    expect(screen.queryByRole("button", { name: /^Comments/ })).toBeNull();
    expect(
      screen.queryByRole("complementary", { name: "Side panel" }),
    ).toBeNull();
    expect(setComments).not.toHaveBeenCalled();
    expect(setMode).toHaveBeenLastCalledWith("off");
  });
});

describe("comments: the frame", () => {
  it("sends the frame anchors and ids only: no text, no names", async () => {
    mount(viewerPath(OWNED));
    await col();
    await hello();
    await waitFor(() => expect(setComments).toHaveBeenCalled());
    expect(setMode).toHaveBeenLastCalledWith("select");
    const sent = JSON.stringify(setComments.mock.calls.at(-1));
    expect(sent).toContain('"exact":"Landing page"');
    expect(sent).not.toContain("tighten");
    expect(sent).not.toContain("Sam Rivera");
  });

  it("selecting a card focuses its highlight in the frame", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: /Show in page/ }),
    );
    const id = threadIds()[0];
    expect(focus).toHaveBeenCalledWith(id);
    await waitFor(() =>
      expect(
        document.querySelector("[data-thread][data-active]"),
      ).not.toBeNull(),
    );
  });

  it("acts on comment.open only for ids in its own list", async () => {
    mount(viewerPath(OWNED));
    await col();
    await screen.findByText("Can we tighten this headline?");
    const id = threadIds()[0] as string;
    await act(async () => opts.at(-1)?.onCommentOpen("forged-id"));
    expect(document.querySelector("[data-thread][data-active]")).toBeNull();
    await act(async () => opts.at(-1)?.onCommentOpen(id));
    expect(
      document
        .querySelector("[data-thread][data-active]")
        ?.getAttribute("data-thread"),
    ).toBe(id);
  });

  it("rate-limits comment.select: the sixth in a second is dropped", async () => {
    // The gate counts a one-second window off `Date.now`: pin the clock so a
    // loaded runner cannot spread six selects over two windows.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-05T10:00:00.000Z"));
    mount(viewerPath(OWNED));
    await col();
    for (let i = 1; i <= 6; i++)
      await act(async () =>
        opts.at(-1)?.onCommentSelect({
          kind: "text",
          exact: `quote-${i}`,
          prefix: "",
          suffix: "",
        }),
      );
    expect(await screen.findByText("quote-5")).toBeInTheDocument();
    expect(screen.queryByText("quote-6")).toBeNull();
  });

  it("ignores positions for unknown ids and orders cards by the rest", async () => {
    mount(viewerPath(OWNED));
    await col();
    await screen.findByText("Can we tighten this headline?");
    const ids = threadIds();
    await act(async () =>
      opts.at(-1)?.onCommentPositions([
        { id: "forged", state: "exact", top: 1 },
        { id: ids[0] as string, state: "partial", top: 20 },
      ]),
    );
    expect(
      await screen.findByText("Text changed since this comment"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Original text: .Landing page./),
    ).toBeInTheDocument();
  });

  it("a selection from the frame only pre-fills a draft: nothing posts until the reader submits", async () => {
    const posts = calls("POST");
    mount(viewerPath(OWNED));
    await col();
    await act(async () =>
      opts.at(-1)?.onCommentSelect({
        kind: "text",
        exact: "<img src=x onerror=alert(1)>",
        prefix: "a ",
        suffix: " b",
      }),
    );
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    // Shown as text, never parsed.
    expect(
      screen.getByText("<img src=x onerror=alert(1)>"),
    ).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
    await wait(30);
    expect(posts).toHaveLength(0);
    fireEvent.change(box, { target: { value: "  Nice  " } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body).toMatchObject({
      anchor: {
        kind: "text",
        version: 2,
        exact: "<img src=x onerror=alert(1)>",
        prefix: "a ",
        suffix: " b",
      },
      body: "Nice",
    });
    await screen.findByText("Nice");
  });
});

describe("comments: actions", () => {
  it("adds a note on the whole page", async () => {
    const posts = calls("POST");
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.focus(
      within(c).getByRole("textbox", { name: "Comment on the whole page" }),
    );
    fireEvent.change(
      within(c).getByRole("textbox", { name: "Comment on the whole page" }),
      {
        target: { value: "Overall: great" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body).toEqual({
      anchor: { kind: "note" },
      body: "Overall: great",
    });
    expect(await within(c).findByText("Overall: great")).toBeInTheDocument();
    expect(within(c).getAllByText("Whole page").length).toBeGreaterThan(0);
  });

  it("#2118: the composer card shows its hint and Comment button on focus, without Record as a decision or HTML Pin controls", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      within(c).getByRole("tab", { name: /^Comments/ }),
    ).toBeInTheDocument();
    fireEvent.focus(
      within(c).getByRole("textbox", { name: "Comment on the whole page" }),
    );
    const btn = within(c).getByRole("button", { name: "Comment" });
    expect(btn).toBeDisabled();
    expect(
      within(c).queryByRole("checkbox", { name: "Record as a decision" }),
    ).toBeNull();
    expect(within(c).queryByRole("button", { name: "Pin" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Comment on an element" }),
    ).toBeNull();
  });

  it("renders a legacy element-anchored thread safely in the sidebar without a pin badge", async () => {
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({
          threads: [
            {
              id: "t-legacy-el",
              anchor: {
                kind: "element",
                version: 1,
                path: "#pricing > h2:nth-of-type(1)",
                label: "heading: Pricing",
                x: 0.5,
                y: 0.5,
              },
              version: 1,
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
              createdAt: "2026-11-05T12:00:00Z",
              comments: [
                {
                  id: "c-legacy-el",
                  body: "Legacy pinned feedback",
                  author: { kind: "user", id: "u1", name: "Ada", me: true },
                  createdAt: "2026-11-05T12:00:00Z",
                  editedAt: null,
                  typed: true,
                  can: { edit: true, delete: true },
                },
              ],
            },
          ],
          open: 1,
          truncated: false,
        }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      await within(c).findByText("Legacy pinned feedback"),
    ).toBeInTheDocument();
    expect(within(c).getByText("heading: Pricing")).toBeInTheDocument();
    expect(c.querySelector("[data-pin-number]")).toBeNull();
  });

  it("#2118: Ctrl+Enter sends the note", async () => {
    const posts = calls("POST");
    mount(viewerPath(OWNED));
    const c = await col();
    const box = within(c).getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.change(box, { target: { value: "Sent by key" } });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body).toMatchObject({ body: "Sent by key" });
  });

  it("#2234: Ctrl+Enter while an IME is composing does not send", async () => {
    const posts = calls("POST");
    mount(viewerPath(OWNED));
    const c = await col();
    const box = within(c).getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.change(box, { target: { value: "Composing" } });
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true, isComposing: true });
    await wait(30);
    expect(posts).toHaveLength(0);
  });

  it("the phone sheet closes on Esc with an empty note box, and on its × even with a field focused", async () => {
    viewport(400);
    mount(viewerPath(OWNED));
    const opener = () =>
      screen.findByRole("button", { name: "Comments, 1 open" });
    fireEvent.click(await opener());
    let sheet = await findSheet();
    const box = await within(sheet).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    box.focus();
    fireEvent.keyDown(box, { key: "Escape" });
    await waitFor(() => expect(querySheet()).toBeNull());
    fireEvent.click(await opener());
    sheet = await findSheet();
    const again = await within(sheet).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    again.focus();
    fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
    await waitFor(() => expect(querySheet()).toBeNull());
  });

  it("#2118: Esc in the note box keeps the draft and does not close the phone sheet", async () => {
    viewport(400);
    mount(viewerPath(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    );
    const sheet = await findSheet();
    const box = await within(sheet).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.change(box, { target: { value: "Keep me" } });
    fireEvent.keyDown(box, { key: "Escape" });
    expect(querySheet()).toBeInTheDocument();
    expect(box).toHaveValue("Keep me");
  });

  it("#2118: Resolved filter pill is shown with the count", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    const btn = await within(c).findByRole("button", {
      name: "Resolved (1)",
    });
    expect(btn).toBeInTheDocument();
  });

  it("#2118: a quoted draft is one composer with the quote at its top", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    await hello();
    await act(async () =>
      opts.at(-1)?.onCommentSelect({
        kind: "text",
        exact: "Landing",
        prefix: "",
        suffix: "",
      }),
    );
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    const card = box.parentElement?.parentElement as HTMLElement; // field wrapper, then card
    expect(card.firstElementChild?.textContent).toBe("Landing");
    expect(card.querySelectorAll("textarea")).toHaveLength(1);
    // #2234: the quote composer's field is the outlined, growing one.
    expect(box.hasAttribute("data-oa-field")).toBe(true);
    expect(box.className).toContain("border-input");
    expect(box.className).toContain("max-h-");
    expect(
      c.querySelectorAll('textarea[aria-label="Add a comment"]'),
    ).toHaveLength(1);
  });

  it("#2118: only the quote composer shows while a quote is open; the note box returns on Cancel", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    await hello();
    await act(async () =>
      opts.at(-1)?.onCommentSelect({
        kind: "text",
        exact: "Landing",
        prefix: "",
        suffix: "",
      }),
    );
    await screen.findByRole("textbox", { name: "Add a comment" });
    expect(
      within(c).getAllByRole("textbox", { name: /comment/i }),
    ).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Comment" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      await within(c).findByRole("textbox", {
        name: "Comment on the whole page",
      }),
    ).toBeInTheDocument();
  });

  it("#2118: the send hint is hidden on a touch screen", async () => {
    viewport(1280, true);
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.focus(
      within(c).getByRole("textbox", { name: "Comment on the whole page" }),
    );
    expect(
      within(c).getByRole("button", { name: "Comment" }),
    ).toBeInTheDocument();
    expect(c.querySelector("[data-send-hint]")).toBeNull();
  });

  it("#2118: no open count with no comments", async () => {
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", () =>
        HttpResponse.json({ threads: [], open: 0, truncated: false }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText(/No comments yet/);
    expect(within(c).queryByText(/\d+ open/)).toBeNull();
  });

  it.each(["self-hosted", "hosted"])(
    "keeps Reply blue beside outline Resolve and Reopen (%s)",
    async (mode) => {
      (mode === "hosted" ? mountHosted : mount)(viewerPath(OWNED));
      const c = await col();
      const checkAction = (action: "Resolve" | "Reopen") => {
        const status = within(c).getByRole("button", { name: action });
        const card = within(status.closest("[data-thread]") as HTMLElement);
        const pair = () => {
          expect(card.getByRole("button", { name: action })).toHaveAttribute(
            "data-variant",
            "outline",
          );
          const reply = card.getByRole("button", { name: "Reply" });
          expect(reply).toHaveClass(
            "bg-[var(--oa-accent)]",
            "text-[var(--oa-accent-text)]",
            "hover:bg-[var(--oa-accent-fg)]",
          );
          return reply;
        };
        fireEvent.click(pair());
        expect(pair()).toBeDisabled();
        fireEvent.change(card.getByRole("textbox", { name: "Reply" }), {
          target: { value: "Done" },
        });
        expect(pair()).toBeEnabled();
      };
      checkAction("Resolve");
      fireEvent.click(
        await within(c).findByRole("button", { name: "Resolved (1)" }),
      );
      checkAction("Reopen");
    },
  );

  it("replies, and resolves from the reply box", async () => {
    const posts = calls("POST");
    const patches = calls("PATCH");
    mount(viewerPath(OWNED));
    const c = await col();
    // Two comments: collapsed to a count until the card is selected.
    await openReplied(c);
    // #1657: in the phone sheet's short height the action row stays on screen.
    const actions = within(c)
      .getByRole("button", { name: "Reply" })
      .closest("[data-oa-actions]") as HTMLElement;
    expect(actions).not.toBeNull();
    expect(actions.className).toContain(
      "group-data-[sheet-height=pin]/sheet:sticky",
    );
    // Floating over scrolling text needs an opaque surface, never an inherited
    // one: a card's own, and the sheet's in the note composer (#1696).
    expect(actions.className).toContain(
      "group-data-[sheet-height=pin]/sheet:bg-card",
    );
    expect(ACTIONS).not.toContain("bg-inherit");
    expect(ACTIONS_PLAIN).toContain(
      "group-data-[sheet-height=pin]/sheet:bg-card",
    );
    expect(
      await within(c).findByText("Agreed, shorter is better."),
    ).toBeInTheDocument();
    fireEvent.change(within(c).getByRole("textbox", { name: "Reply" }), {
      target: { value: "Done" },
    });
    fireEvent.click(within(c).getByRole("button", { name: "Reply" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.path).toMatch(/\/comments\/[^/]+\/replies$/);
    expect(posts[0]?.body).toEqual({ body: "Done" });
    await within(c).findByText("Done");
    fireEvent.click(within(c).getByRole("button", { name: "Resolve" }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]?.body).toEqual({ status: "resolved" });
    await waitFor(() => expect(commentsCount(c)).toBe("0"));
  });

  it("reopens a resolved thread from its card", async () => {
    const patches = calls("PATCH");
    mount(viewerPath(OWNED));
    const c = await col();
    fireEvent.click(
      await within(c).findByRole("button", { name: "Resolved (1)" }),
    );
    const card = (await within(c).findByText("Looks good overall.")).closest(
      "[data-thread]",
    ) as HTMLElement;
    const line = within(card).getByText(/Resolved by Sam Rivera/);
    expect(line).toBeInTheDocument();
    expect(line.className).toMatch(/text-green-/);
    expect(line.querySelector("svg")).not.toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(patches[0]?.body).toEqual({ status: "open" }));
    await waitFor(() => expect(commentsCount(c)).toBe("2"));
  });

  it("edits your own comment and shows it as edited", async () => {
    const patches = calls("PATCH");
    mount(viewerPath(OWNED));
    const c = await col();
    await openReplied(c);
    const mine = (
      await within(c).findByText("Agreed, shorter is better.")
    ).closest("li") as HTMLElement;
    fireEvent.click(
      within(mine).getByRole("button", { name: "Comment actions" }),
    );
    fireEvent.click(within(mine).getByRole("button", { name: "Edit" }));
    fireEvent.change(
      within(mine).getByRole("textbox", { name: "Edit comment" }),
      {
        target: { value: "Agreed, much shorter." },
      },
    );
    fireEvent.click(within(mine).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(patches[0]?.body).toEqual({ body: "Agreed, much shorter." }),
    );
    // The saved row can re-render after it first shows (the refetch replaces
    // the node): query fresh on each try instead of holding a found node.
    await waitFor(() => {
      expect(within(c).getByText("Agreed, much shorter.")).toBeInTheDocument();
      expect(within(c).getByText(/edited/)).toBeInTheDocument();
    });
  });

  it("deletes a reply after Delete this reply?, and a root after Delete this thread?", async () => {
    const dels = calls("DELETE");
    mount(viewerPath(OWNED));
    const c = await col();
    await openReplied(c);
    const reply = (
      await within(c).findByText("Agreed, shorter is better.")
    ).closest("li") as HTMLElement;
    fireEvent.click(
      within(reply).getByRole("button", { name: "Comment actions" }),
    );
    fireEvent.click(within(reply).getByRole("button", { name: "Delete" }));
    expect(within(reply).getByText("Delete this reply?")).toBeInTheDocument();
    fireEvent.click(within(reply).getByRole("button", { name: "Keep" }));
    expect(dels).toHaveLength(0);
    fireEvent.click(
      within(reply).getByRole("button", { name: "Comment actions" }),
    );
    fireEvent.click(within(reply).getByRole("button", { name: "Delete" }));
    fireEvent.click(within(reply).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(dels).toHaveLength(1));
    await waitFor(() =>
      expect(within(c).queryByText("Agreed, shorter is better.")).toBeNull(),
    );
    const root = within(c)
      .getByText("Can we tighten this headline?")
      .closest("li") as HTMLElement;
    fireEvent.click(
      within(root).getByRole("button", { name: "Comment actions" }),
    );
    fireEvent.click(within(root).getByRole("button", { name: "Delete" }));
    expect(
      within(root).getByText("Delete this thread? Its replies go too."),
    ).toBeInTheDocument();
  });

  it("places Edit/Delete and the Delete confirmation directly below the header, above the body (#3532)", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    await openReplied(c);

    for (const [text, prompt] of [
      [
        "Can we tighten this headline?",
        "Delete this thread? Its replies go too.",
      ],
      ["Agreed, shorter is better.", "Delete this reply?"],
    ] as const) {
      const bodyEl = await within(c).findByText(text);
      const row = bodyEl.closest("li") as HTMLElement;
      const header = row.querySelector("[data-header-stage]") as HTMLElement;
      expect(header).toBeTruthy();

      fireEvent.click(
        within(row).getByRole("button", { name: "Comment actions" }),
      );
      const deleteBtn = within(row).getByRole("button", { name: "Delete" });
      expect(
        header.compareDocumentPosition(deleteBtn) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        deleteBtn.compareDocumentPosition(bodyEl) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      fireEvent.click(deleteBtn);
      const dialog = within(row).getByRole("alertdialog", { name: "Delete" });
      expect(within(dialog).getByText(prompt)).toBeInTheDocument();
      expect(
        header.compareDocumentPosition(dialog) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        dialog.compareDocumentPosition(bodyEl) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      fireEvent.click(within(dialog).getByRole("button", { name: "Keep" }));
      expect(
        within(row).queryByRole("alertdialog", { name: "Delete" }),
      ).toBeNull();
    }
  });

  it("P2: opening the column fetches no agents; focusing a composer fetches once", async () => {
    const agentCalls: string[] = [];
    server.use(
      http.get(`*${R.artifactAgents(OWNED)}`, ({ request }) => {
        agentCalls.push(request.url);
        return HttpResponse.json(
          { error: { code: "not_found", message: "no" } },
          { status: 404 },
        );
      }),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    const box = await within(c).findByRole("textbox", {
      name: "Comment on the whole page",
    });
    await wait(50);
    expect(agentCalls).toHaveLength(0);
    fireEvent.focus(box);
    await waitFor(() => expect(agentCalls).toHaveLength(1));
    // A 404 is final: more typing or focus asks again for nothing, and no picker shows.
    fireEvent.blur(box);
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "hello @" } });
    fireEvent.change(box, { target: { value: "hello @O" } });
    await wait(50);
    expect(agentCalls).toHaveLength(1);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("P2: the column opens on its own with no threads, and an explicit close sticks", async () => {
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", () =>
        HttpResponse.json({ threads: [], open: 0, truncated: false }),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      await within(c).findByRole("textbox", {
        name: "Comment on the whole page",
      }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Comments" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Side panel" }),
      ).toBeNull(),
    );
  });

  it("P2: narrower than 960px the column stays closed until there is something to show", async () => {
    viewport(800);
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", () =>
        HttpResponse.json({ threads: [], open: 0, truncated: false }),
      ),
    );
    mount(viewerPath(OWNED));
    await screen.findByRole("button", { name: "Comments" });
    expect(
      screen.queryByRole("complementary", { name: "Side panel" }),
    ).toBeNull();
  });

  it("P2: below 960px Comments is the first tab of the side panel", async () => {
    viewport(800);
    mount(`${viewerPath(OWNED)}?panel=open&tab=comments`);
    const tabs = await screen.findAllByRole("tab");
    expect(tabs.map((t) => t.textContent?.replace(/\d+$/, ""))).toEqual([
      "Comments",
      "Files",
      "Info",
    ]);
  });

  it("P2: the new-comment row has Cancel, then the accent Comment, at the right", async () => {
    mount(viewerPath(OWNED));
    await col();
    await act(async () =>
      opts.at(-1)?.onCommentSelect({
        kind: "text",
        exact: "hello",
        prefix: "",
        suffix: "",
      }),
    );
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    const row = screen.getByRole("button", { name: "Comment" })
      .parentElement as HTMLElement;
    const names = [...row.querySelectorAll("button")].map((b) => b.textContent);
    expect(names.slice(-2)).toEqual(["Cancel", "Comment"]);
    expect(
      within(row).queryByRole("checkbox", { name: "Record as a decision" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Comment" }).className).toContain(
      "--oa-accent",
    );
    expect(box).toBeInTheDocument();
  });

  it("the Comments setting in Share turns comments off", async () => {
    const patches = calls("PATCH");
    mount(`${viewerPath(OWNED)}?panel=open&tab=share`);
    const select = await screen.findByRole("combobox", {
      name: "Who can comment",
    });
    expect(select).toHaveValue("comment_edit");
    fireEvent.change(select, { target: { value: "nobody" } });
    await waitFor(() =>
      expect(
        patches.some(
          (p) => (p.body as { comments?: boolean })?.comments === false,
        ),
      ).toBe(true),
    );
  });
});

describe("comments: errors", () => {
  const fillNote = async (text: string) => {
    const c = await col();
    const box = within(c).getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    return c;
  };
  const fail = (status: number, code: string) =>
    server.use(
      http.post("*/api/v1/artifacts/:id/comments", () =>
        HttpResponse.json({ error: { code, message: "x" } }, { status }),
      ),
    );

  it("rate limited", async () => {
    mount(viewerPath(OWNED));
    fail(429, "rate_limited");
    const c = await fillNote("hi");
    expect(
      await within(c).findByText("Too many comments. Try again in a minute."),
    ).toBeInTheDocument();
  });

  it("a failed post keeps the text and says so", async () => {
    mount(viewerPath(OWNED));
    fail(500, "internal");
    const c = await fillNote("keep me");
    expect(
      await within(c).findByText("Couldn't post your comment. Try again."),
    ).toBeInTheDocument();
    expect(
      within(c).getByRole("textbox", { name: "Comment on the whole page" }),
    ).toHaveValue("keep me");
  });

  it("anchor_not_in_version offers a page note with the same words", async () => {
    const posts = calls("POST");
    mount(viewerPath(OWNED));
    await col();
    await act(async () =>
      opts.at(-1)?.onCommentSelect({
        kind: "text",
        exact: "gone",
        prefix: "",
        suffix: "",
      }),
    );
    fail(422, "anchor_not_in_version");
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Add a comment" }),
      {
        target: { value: "about this" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const offer = await screen.findByRole("button", {
      name: "Add as a page note",
    });
    server.resetHandlers();
    // Back to the working mock for the note.
    const { createHandlers } = await import("@oa/shared/mocks");
    server.use(...createHandlers({ events }), ...events.handlers);
    fireEvent.click(offer);
    await waitFor(() =>
      expect(posts.at(-1)?.body).toEqual({
        anchor: { kind: "note" },
        body: "about this",
      }),
    );
  });

  it("starts closed on a wide screen even with open threads (#1731)", async () => {
    mount(viewerPath(OWNED));
    const btn = await screen.findByRole("button", { name: "Comments, 1 open" });
    await hello();
    await wait(100);
    expect(
      screen.queryByRole("complementary", { name: "Side panel" }),
    ).toBeNull();
    expect(btn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(btn);
    expect(
      await screen.findByRole("complementary", { name: "Side panel" }),
    ).toBeInTheDocument();
  });

  it("a selection in the page opens the closed column on a draft (#1731)", async () => {
    mount(viewerPath(OWNED));
    await screen.findByRole("button", { name: "Comments, 1 open" });
    await hello();
    expect(
      screen.queryByRole("complementary", { name: "Side panel" }),
    ).toBeNull();
    await act(async () =>
      opts.at(-1)?.onCommentSelect({
        kind: "text",
        exact: "headline",
        prefix: "",
        suffix: "",
      }),
    );
    const c = await screen.findByRole("complementary", { name: "Side panel" });
    expect(
      within(c).getByRole("textbox", { name: "Add a comment" }),
    ).toBeInTheDocument();
  });

  it("a list that fails to load opens the column on its own (#1731)", async () => {
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", () =>
        HttpResponse.json(
          { error: { code: "internal", message: "x" } },
          { status: 500 },
        ),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      await within(c).findByText("Couldn't load comments."),
    ).toBeInTheDocument();
  });

  it("a list that fails to load offers Retry", async () => {
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", () =>
        HttpResponse.json(
          { error: { code: "internal", message: "x" } },
          { status: 500 },
        ),
      ),
    );
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      await within(c).findByText("Couldn't load comments."),
    ).toBeInTheDocument();
    expect(
      within(c).getByRole("button", { name: "Retry" }),
    ).toBeInTheDocument();
  });
});

describe("comments: live and logged out", () => {
  it("refetches the list when the events socket says comments changed", async () => {
    // This one stays on real timers: with the file's fake clock frozen, the
    // refetch the socket frame asks for is never made.
    vi.useRealTimers();
    const gets = calls("GET");
    mount(viewerPath(OWNED));
    await col();
    await waitFor(() => expect(events.connections(OWNED)).toBe(1));
    const n = () => gets.filter((g) => g.path.endsWith("/comments")).length;
    const before = n();
    await act(async () => {
      events.emitComments(OWNED, 3);
    });
    await waitFor(() => expect(n()).toBeGreaterThan(before));
  });

  it("a logged-out visitor who can't comment sees the list and Log in to comment.", async () => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json(
          { error: { code: "unauthorized", message: "no" } },
          { status: 401 },
        ),
      ),
      http.get(`*${R.artifact(PUBLIC)}`, () =>
        HttpResponse.json({
          ...fixtures.artifacts.find((a) => a.id === PUBLIC),
          // The server says this visitor can't comment (can.comment false).
          can: {
            edit: false,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: false,
            comment: false,
          },
          visibility: "public",
          dataWriters: "editors",
          allowAnonymousWrites: false,
        }),
      ),
      http.get(`*${R.comments(PUBLIC)}`, () =>
        HttpResponse.json({ threads: [oneThread], open: 1, truncated: false }),
      ),
    );
    mount(viewerPath(PUBLIC));
    const c = await legacyCol();
    const link = await within(c).findByRole("link", {
      name: "Log in to comment",
    });
    expect(link).toHaveAttribute(
      "href",
      `/sign-in?next=${encodeURIComponent(window.location.pathname + window.location.search)}`,
    );
    expect(within(c).getByText("From someone")).toBeInTheDocument();
    expect(within(c).queryByRole("button", { name: "Resolve" })).toBeNull();
    expect(within(c).queryByRole("textbox")).toBeNull();
  });

  it("#2080: commenters logged-in bars a guest without can.comment, and the refusal reads Log in to comment.", async () => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json(
          { error: { code: "unauthorized", message: "no" } },
          { status: 401 },
        ),
      ),
      http.get(`*${R.artifact(PUBLIC)}`, () =>
        HttpResponse.json({
          ...fixtures.artifacts.find((a) => a.id === PUBLIC),
          visibility: "public",
          commenters: "signed-in",
          comments: true,
        }),
      ),
      http.get(`*${R.comments(PUBLIC)}`, () =>
        HttpResponse.json({ threads: [oneThread], open: 1, truncated: false }),
      ),
    );
    mount(viewerPath(PUBLIC));
    const c = await legacyCol();
    expect(
      await within(c).findByRole("link", { name: "Log in to comment" }),
    ).toBeInTheDocument();
    expect(within(c).getByText("From someone")).toBeInTheDocument();
    expect(within(c).queryByRole("textbox")).toBeNull();
    const { ApiClientError } = await import("../src/api/client");
    const { commentError } = await import("../src/api/comments");
    expect(
      commentError(
        new ApiClientError(
          "comments_signed_in_only",
          "Log in to comment.",
          403,
        ),
        false,
      ),
    ).toBe("Log in to comment.");
  });

  it("a guest on a public artifact that allows anonymous writes gets a name field", async () => {
    const posts = calls("POST");
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json(
          { error: { code: "unauthorized", message: "no" } },
          { status: 401 },
        ),
      ),
      http.get(`*${R.artifact(PUBLIC)}`, () =>
        HttpResponse.json({
          ...fixtures.artifacts.find((a) => a.id === PUBLIC),
          can: undefined,
          visibility: "public",
          dataWriters: "viewers",
          allowAnonymousWrites: true,
        }),
      ),
      http.get(`*${R.comments(PUBLIC)}`, () =>
        HttpResponse.json({ threads: [], open: 0, truncated: false }),
      ),
      http.post(`*${R.comments(PUBLIC)}`, () =>
        HttpResponse.json(
          { error: { code: "internal", message: "x" } },
          { status: 500 },
        ),
      ),
    );
    mount(viewerPath(PUBLIC));
    const c = await legacyCol();
    // The whole-page box: Sign in at the left of the row, back to this page.
    fireEvent.focus(
      within(c).getByRole("textbox", { name: "Comment on the whole page" }),
    );
    // (jsdom's window.location is "/", not the memory router's path.)
    expect(
      within(c).getByRole("link", { name: "Log in" }).getAttribute("href"),
    ).toMatch(/^\/sign-in\?next=%2F/);
    fireEvent.change(within(c).getByRole("textbox", { name: "Your name" }), {
      target: { value: "Pat" },
    });
    const box = within(c).getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body).toEqual({
      anchor: { kind: "note" },
      body: "hello",
      guestName: "Pat",
    });
  });
});

describe("comments: contract edges", () => {
  const send = (method: string, path: string, body?: unknown) =>
    fetch(path, {
      method,
      headers: { "X-OA-Request": "1", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it("the mock answers a malformed thread or comment id with 400 bad_request", async () => {
    for (const [m, p, b] of [
      [
        "POST",
        `/api/v1/artifacts/${OWNED}/comments/bad%20id/replies`,
        { body: "x" },
      ],
      [
        "PATCH",
        `/api/v1/artifacts/${OWNED}/comments/bad%20id`,
        { status: "open" },
      ],
      [
        "PATCH",
        `/api/v1/artifacts/${OWNED}/comments/t/comments/bad%20id`,
        { body: "x" },
      ],
      [
        "DELETE",
        `/api/v1/artifacts/${OWNED}/comments/t/comments/bad%20id`,
        undefined,
      ],
    ] as const) {
      const r = await send(m, p, b);
      expect(r.status).toBe(400);
      expect((await r.json()).error.code).toBe("bad_request");
    }
  });

  it("the mock answers a thread's 201st reply with 409 conflict, and the card says so", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Can we tighten this headline?");
    const tid = threadIds()[0] as string;
    const url = `/api/v1/artifacts/${OWNED}/comments/${tid}/replies`;
    // The seeded thread has 1 reply: add 199 more, the 201st is refused.
    for (let i = 0; i < 199; i++)
      expect((await send("POST", url, { body: `r${i}` })).status).toBe(201);
    const r = await send("POST", url, { body: "one too many" });
    expect(r.status).toBe(409);
    expect((await r.json()).error.code).toBe("conflict");
  });

  it("shows the conflict copy when a reply is refused", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    await openReplied(c);
    server.use(
      http.post("*/api/v1/artifacts/:id/comments/:tid/replies", () =>
        HttpResponse.json(
          { error: { code: "conflict", message: "x" } },
          { status: 409 },
        ),
      ),
    );
    fireEvent.change(within(c).getByRole("textbox", { name: "Reply" }), {
      target: { value: "more" },
    });
    fireEvent.click(within(c).getByRole("button", { name: "Reply" }));
    expect(
      await within(c).findByText(
        "This thread has too many replies. Start a new comment instead.",
      ),
    ).toBeInTheDocument();
  });

  it("a comments event never touches version state: no content or artifact refetch, no Versions dot", async () => {
    const gets = calls("GET");
    mount(viewerPath(OWNED));
    await col();
    await waitFor(() => expect(events.connections(OWNED)).toBe(1));
    await wait(50);
    const other = () =>
      gets.filter((g) => !g.path.endsWith("/comments")).length;
    const before = other();
    await act(async () => {
      events.emitComments(OWNED, 7);
    });
    await wait(100);
    expect(other()).toBe(before);
    expect(screen.queryByRole("button", { name: "New version" })).toBeNull();
    // Control: the same setup shows New version for a real new version when the
    // frame has been interacted with (holding the swap).
    await act(async () => opts.at(-1)?.onInteracted());
    await act(async () => {
      events.emitVersion(OWNED, { version: 99 });
    });
    expect(
      await screen.findByRole("button", { name: "New version" }),
    ).toBeInTheDocument();
  });
});

describe("comments: guests and Retry-After", () => {
  beforeEach(async () => {
    (await import("../src/viewer/anonId")).resetAnonMemory();
  });
  const TOKEN = `${"A".repeat(22)}.${Math.floor(Date.now() / 1000).toString(36)}.${"B".repeat(43)}`;
  const guestMocks = () => {
    const seenTokens: (string | null)[] = [];
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json(
          { error: { code: "unauthorized", message: "no" } },
          { status: 401 },
        ),
      ),
      http.get(`*${R.artifact(PUBLIC)}`, () =>
        HttpResponse.json({
          ...fixtures.artifacts.find((a) => a.id === PUBLIC),
          can: undefined,
          visibility: "public",
          dataWriters: "viewers",
          allowAnonymousWrites: true,
        }),
      ),
      // A GET never mints: it reads the token if one is sent, else as a guest.
      http.get(`*${R.comments(PUBLIC)}`, ({ request }) => {
        seenTokens.push(request.headers.get(ANON_ID_HEADER));
        return HttpResponse.json({ threads: [], open: 0, truncated: false });
      }),
    );
    return seenTokens;
  };

  it("a guest reads without a token, and the POST that mints returns it: stored, then sent on later requests", async () => {
    const seenTokens = guestMocks();
    const writes: (string | null)[] = [];
    server.use(
      http.post(`*${R.comments(PUBLIC)}`, ({ request }) => {
        writes.push(request.headers.get(ANON_ID_HEADER));
        return HttpResponse.json(oneThread, {
          status: 201,
          headers: { [ANON_ID_HEADER]: TOKEN },
        });
      }),
    );
    mount(viewerPath(PUBLIC));
    const c = await legacyCol();
    // The list's first read starts at mount, before the socket says hello;
    // the hello reads it once more (#291, #3095). Both reads done:
    await waitFor(() => expect(events.connections(PUBLIC)).toBe(1));
    await waitFor(() => expect(lastClient.isFetching()).toBe(0));
    // Exactly those two reads, and neither sent a token or minted one.
    expect(seenTokens).toEqual([null, null]);
    expect(localStorage.getItem("oa.anonId")).toBeNull();
    const box = within(c).getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(writes).toEqual([null]));
    await waitFor(() => expect(localStorage.getItem("oa.anonId")).toBe(TOKEN));
    // The refetch after the post carries the stored token.
    await waitFor(() => expect(seenTokens.at(-1)).toBe(TOKEN));
  });

  it("a fresh guest can Resolve with no token and no lock: the status change never mints", async () => {
    guestMocks();
    const seen: (string | null)[] = [];
    let thread: object = oneThread;
    server.use(
      http.get(`*${R.comments(PUBLIC)}`, () =>
        HttpResponse.json({ threads: [thread], open: 1, truncated: false }),
      ),
      http.patch("*/api/v1/artifacts/:id/comments/:tid", ({ request }) => {
        seen.push(request.headers.get(ANON_ID_HEADER));
        thread = {
          ...oneThread,
          status: "resolved",
          resolvedBy: { kind: "guest", name: "Guest", me: true },
          resolvedAt: "2026-11-05T11:00:00Z",
        };
        return HttpResponse.json(thread);
      }),
    );
    const request = vi.fn(
      (_n: string, _o: unknown, cb: () => Promise<unknown>) => cb(),
    );
    Object.defineProperty(navigator, "locks", {
      value: { request },
      configurable: true,
    });
    try {
      mount(viewerPath(PUBLIC));
      const c = await legacyCol();
      fireEvent.click(
        await within(c).findByRole("button", { name: "Resolve" }),
      );
      await waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]).toBeNull();
      expect(request).not.toHaveBeenCalled();
      expect(localStorage.getItem("oa.anonId")).toBeNull();
      // Resolved, shown as Guest, and Reopen is offered.
      fireEvent.click(
        await within(c).findByRole("button", { name: "Show resolved (1)" }),
      );
      expect(
        await within(c).findByText(/Resolved by Guest/),
      ).toBeInTheDocument();
      expect(
        within(c).getByRole("button", { name: "Reopen" }),
      ).toBeInTheDocument();
    } finally {
      Reflect.deleteProperty(navigator, "locks");
    }
  });

  it("a logged-in viewer never sends the anon token", async () => {
    localStorage.setItem("oa.anonId", TOKEN);
    const got: (string | null)[] = [];
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", ({ request }) => {
        got.push(request.headers.get(ANON_ID_HEADER));
        return HttpResponse.json({ threads: [], open: 0, truncated: false });
      }),
    );
    mount(viewerPath(OWNED));
    await waitFor(() => expect(got.length).toBeGreaterThan(0));
    expect(got.every((t) => t === null)).toBe(true);
  });

  const limited = (retry?: string) =>
    server.use(
      http.post("*/api/v1/artifacts/:id/comments", () =>
        HttpResponse.json(
          { error: { code: "rate_limited", message: "x" } },
          { status: 429, headers: retry ? { "Retry-After": retry } : {} },
        ),
      ),
    );
  const post = async () => {
    const c = await col();
    const box = within(c).getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    return c;
  };

  it.each([
    ["7", "Too many comments. Try again in 7 seconds."],
    ["1", "Too many comments. Try again in 1 second."],
    ["130", "Too many comments. Try again in 3 minutes."],
    [undefined, "Too many comments. Try again in a minute."],
    ["soon", "Too many comments. Try again in a minute."],
  ])("429 with Retry-After %s", async (retry, copy) => {
    mount(viewerPath(OWNED));
    limited(retry);
    const c = await post();
    expect(await within(c).findByText(copy)).toBeInTheDocument();
  });
});

/** A new version is published: the artifact now reports it as current, then the event arrives. */
const bump = async (id: string, version: number) => {
  const a = fixtures.artifacts.find((x) => x.id === id);
  // Refetches report the new version too, as the server would.
  server.use(
    http.get(`*${R.artifact(id)}`, () =>
      HttpResponse.json({ ...a, currentVersion: version }),
    ),
  );
  await act(async () => {
    lastClient.setQueryData(["artifact", id], {
      ...a,
      currentVersion: version,
    });
    events.emitVersion(id, { version });
  });
};

describe("comments: review round 1", () => {
  const sel = (exact: string) => ({
    kind: "text",
    exact,
    prefix: "",
    suffix: "",
  });
  const view = () => screen.queryByRole("button", { name: "New version" });

  it("B1: a live swap never drops a comment being written: the chip shows instead", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    await hello();
    const box = within(c).getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "half written" } });
    await bump(OWNED, 99);
    expect(
      await screen.findByRole("button", { name: "New version" }),
    ).toBeInTheDocument();
    // Re-queried: the same box, not a detached one.
    expect(
      within(await col()).getByRole("textbox", {
        name: "Comment on the whole page",
      }),
    ).toHaveValue("half written");
    expect(
      screen.getAllByRole("textbox", { name: "Comment on the whole page" }),
    ).toHaveLength(1);
  });

  it("B1 control: with nothing being written the same version swaps in quietly", async () => {
    mount(viewerPath(OWNED));
    await col();
    await hello();
    await bump(OWNED, 99);
    await waitFor(() =>
      expect(document.querySelectorAll("iframe").length).toBeGreaterThan(1),
    );
    expect(view()).toBeNull();
  });

  it("P2: an explicit column close survives a live version swap", async () => {
    mount(viewerPath(OWNED));
    await col();
    await hello();
    fireEvent.click(screen.getByRole("button", { name: /^Comments/ }));
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Side panel" }),
      ).toBeNull(),
    );
    await bump(OWNED, 97);
    await waitFor(() =>
      expect(document.querySelectorAll("iframe").length).toBeGreaterThan(1),
    );
    // Hidden layers included: the preloaded one must not open its own column.
    expect(
      screen.queryAllByRole("complementary", {
        name: "Side panel",
        hidden: true,
      }),
    ).toHaveLength(0);
  });

  it("B1: a typed reply and an open delete confirm hold a swap too", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    await hello();
    await openReplied(c);
    fireEvent.change(within(c).getByRole("textbox", { name: "Reply" }), {
      target: { value: "typing a reply" },
    });
    await bump(OWNED, 98);
    expect(
      await screen.findByRole("button", { name: "New version" }),
    ).toBeInTheDocument();
    // Re-queried from the DOM: the list still shows the thread and the text.
    expect(
      await screen.findByText("Agreed, shorter is better."),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue(
      "typing a reply",
    );
    // Clear the reply, open a delete confirm instead.
    fireEvent.change(screen.getByRole("textbox", { name: "Reply" }), {
      target: { value: "" },
    });
    const row = screen
      .getByText("Agreed, shorter is better.")
      .closest("li") as HTMLElement;
    fireEvent.click(
      within(row).getByRole("button", { name: "Comment actions" }),
    );
    fireEvent.click(within(row).getByRole("button", { name: "Delete" }));
    expect(screen.getByText("Delete this reply?")).toBeInTheDocument();
    await bump(OWNED, 99);
    expect(
      await screen.findByRole("button", { name: "New version" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Delete this reply?")).toBeInTheDocument();
  });

  it("B1: an edit in progress and a pending draft count as writing too", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    await openReplied(c);
    const mine = (
      await within(c).findByText("Agreed, shorter is better.")
    ).closest("li") as HTMLElement;
    expect(document.querySelector("[data-oa-composing]")).toBeNull();
    fireEvent.click(
      within(mine).getByRole("button", { name: "Comment actions" }),
    );
    fireEvent.click(within(mine).getByRole("button", { name: "Edit" }));
    expect(document.querySelector("[data-oa-composing]")).not.toBeNull();
    fireEvent.click(within(mine).getByRole("button", { name: "Cancel" }));
    expect(document.querySelector("[data-oa-composing]")).toBeNull();
    await act(async () => opts.at(-1)?.onCommentSelect(sel("q")));
    expect(document.querySelector("[data-oa-composing]")).not.toBeNull();
  });

  it("M1: a second comment.select does not replace the quote under typed words", async () => {
    const posts = calls("POST");
    mount(viewerPath(OWNED));
    await col();
    await act(async () => opts.at(-1)?.onCommentSelect(sel("first-quote")));
    await act(async () => opts.at(-1)?.onCommentSelect(sel("second-quote")));
    // Nothing typed yet: replacing is fine.
    expect(await screen.findByText("second-quote")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Add a comment" }), {
      target: { value: "my words" },
    });
    await act(async () => opts.at(-1)?.onCommentSelect(sel("forged-quote")));
    expect(screen.queryByText("forged-quote")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Add a comment" })).toHaveValue(
      "my words",
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    const sent = posts[0]?.body as { anchor: { exact: string } } | undefined;
    expect(sent?.anchor.exact).toBe("second-quote");
  });

  it("M1: a replaced anchor never keeps the old text (keyed on the anchor)", async () => {
    mount(viewerPath(OWNED));
    await col();
    await act(async () => opts.at(-1)?.onCommentSelect(sel("a-quote")));
    // Cleared box, new anchor.
    await act(async () => opts.at(-1)?.onCommentSelect(sel("b-quote")));
    expect(screen.getByRole("textbox", { name: "Add a comment" })).toHaveValue(
      "",
    );
    expect(screen.queryByText("a-quote")).toBeNull();
  });

  const threadAt = (
    id: string,
    kind: "note" | "text",
    v: number,
    body: string,
  ) => ({
    id,
    anchor:
      kind === "note"
        ? { kind: "note" }
        : {
            kind: "text",
            version: v,
            exact: `q-${id}`,
            prefix: "",
            suffix: "",
          },
    version: v,
    status: "open",
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-11-05T10:00:00Z",
    comments: [
      {
        id: `c-${id}`,
        body,
        author: { kind: "user", name: "Sam", me: false },
        createdAt: "2026-11-05T10:00:00Z",
        editedAt: null,
        typed: false,
        can: { edit: false, delete: false },
      },
    ],
  });

  it("M2: on an older version, whole-page notes still show, text threads are that version's, and the note composer doesn't claim a version", async () => {
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", () =>
        HttpResponse.json({
          threads: [
            threadAt("n2", "note", 2, "note made on current"),
            threadAt("t2", "text", 2, "text made on current"),
            threadAt("t1", "text", 1, "text made on one"),
          ],
          open: 3,
          truncated: false,
        }),
      ),
    );
    mount(viewerPath(OWNED, 1));
    const c = await col();
    expect(
      await within(c).findByText("note made on current"),
    ).toBeInTheDocument();
    expect(within(c).getByText("text made on one")).toBeInTheDocument();
    expect(within(c).queryByText("text made on current")).toBeNull();
    expect(within(c).queryByText(/You're commenting on version/)).toBeNull();
    // A text draft is version-bound and says so.
    await act(async () => opts.at(-1)?.onCommentSelect(sel("zz")));
    expect(
      await within(c).findByText("You're commenting on version 1."),
    ).toBeInTheDocument();
  });

  it("#1529/#1789: relative times carry the full date, an agent author reads as the agent, and the column count follows the version", async () => {
    const t = (id: string, v: number, author: object) => ({
      ...threadAt(id, "text", v, `body ${id}`),
      comments: [
        {
          ...threadAt(id, "text", v, `body ${id}`).comments[0],
          author,
        },
      ],
    });
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", () =>
        HttpResponse.json({
          threads: [
            t("a", 1, {
              kind: "agent",
              name: "Claude Code",
              for: "Sam",
              me: false,
            }),
            t("b", 1, { kind: "agent", name: "Cursor", me: false }),
            t("c", 1, { kind: "user", name: "Sam", me: false }),
            t("d", 2, { kind: "user", name: "Sam", me: false }),
          ],
          open: 4,
          truncated: false,
        }),
      ),
    );
    mount(viewerPath(OWNED, 1));
    const c = await col();
    await within(c).findByText("body a");
    const rowOf = (id: string) =>
      within(c).getByText(`body ${id}`).closest("[data-thread]") as HTMLElement;
    // Agent: bot icon (not initials), name, "agent" tag, muted "for <person>"; no "via".
    const row = rowOf("a");
    expect(row.querySelector('[data-avatar="agent"] svg')).not.toBeNull();
    expect(row.querySelector("[data-avatar]")?.textContent).toBe("");
    expect(within(row).getByText("Claude Code")).toBeInTheDocument();
    expect(within(row).getByText("agent")).toBeInTheDocument();
    const forEl = within(row).getByText("not linked · for Sam");
    expect(forEl.className).toMatch(/text-muted-foreground/);
    expect(within(c).queryByText(/^via /)).toBeNull();
    // No "for" without a person.
    expect(within(rowOf("b")).queryByText(/^for /)).toBeNull();
    expect(within(rowOf("b")).getByText("agent")).toBeInTheDocument();
    // A user is unchanged: initials avatar, no tag.
    const user = rowOf("c");
    expect(user.querySelector("[data-avatar]")?.textContent).toBe("SA");
    expect(user.querySelector("[data-agent-tag]")).toBeNull();
    // Three threads were made on version 1; the artifact has four. The toolbar badge follows the column.
    expect(commentsCount(c)).toBe("3");
    expect(
      screen.getByRole("button", { name: /Comments, 3 open/ }),
    ).toBeInTheDocument();
    const when = row.querySelector("span[title]") as HTMLElement;
    expect(when.getAttribute("title")).toMatch(/^November 5(, 2026)? at \d/);
    expect(when.textContent).not.toBe(when.getAttribute("title"));
    // The author line never wraps: the name truncates, the time stays put (jsdom has no layout).
    const line = when.parentElement as HTMLElement;
    expect(line.className).not.toMatch(/flex-wrap/);
    expect(when.className).toMatch(/whitespace-nowrap/);
    expect(when.className).toMatch(/shrink-0/);
    expect(line.querySelector("[data-author-name]")?.className).toMatch(
      /truncate/,
    );
    expect(forEl.className).toMatch(/truncate/);
    // #1789 (Design): "for <person>" is its own line under the name row.
    expect(line.contains(forEl)).toBe(false);
    expect(line.parentElement?.contains(forEl)).toBe(true);
  });

  const art = (over: object) =>
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({
          ...fixtures.artifacts.find((a) => a.id === OWNED),
          ...over,
        }),
      ),
    );
  it.each([
    [{ visibility: "public", dataWriters: "viewers" }, 3],
    // Public is enough: dataWriters does not change who can comment.
    [{ visibility: "public", dataWriters: "editors" }, 3],
    [{ visibility: "team", dataWriters: "viewers" }, 2],
  ])("M3: the Who can comment choices for %j", async (over, n) => {
    art(over);
    mount(`${viewerPath(OWNED)}?panel=open&tab=share`);
    const g = await screen.findByRole("combobox", { name: "Who can comment" });
    expect(within(g).getAllByRole("option")).toHaveLength(n);
  });

  it("M5: only a minting write takes the mint lock; reads and other writes never do", async () => {
    // Fresh modules: an earlier test's in-memory token would skip the lock.
    vi.resetModules();
    const { withAnon } = await import("../src/api/comments");
    const { MINT_LOCK, loadAnonToken } = await import("../src/viewer/anonId");
    localStorage.clear();
    const request = vi.fn(
      (_n: string, _o: unknown, cb: () => Promise<unknown>) => cb(),
    );
    Object.defineProperty(navigator, "locks", {
      value: { request },
      configurable: true,
    });
    try {
      expect(loadAnonToken()).toBeNull();
      await withAnon(true, false, async () => "read");
      expect(request).not.toHaveBeenCalled();
      await withAnon(true, true, async () => "post");
      expect(request.mock.calls[0]?.[0]).toBe(MINT_LOCK);
      // Signed in: never.
      request.mockClear();
      await withAnon(false, true, async () => "post");
      expect(request).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(navigator, "locks");
    }
  });

  const cannot = () =>
    art({
      can: {
        edit: true,
        share: true,
        setVisibility: true,
        delete: true,
        transfer: false,
        move: false,
        dataWrite: true,
        comment: false,
      },
    });
  it("M6: a logged-in viewer who can't comment sees no login line, no composer, and no draft from the frame", async () => {
    cannot();
    mount(viewerPath(OWNED));
    const c = await col();
    await within(c).findByText("Can we tighten this headline?");
    expect(within(c).queryByText("Log in to comment.")).toBeNull();
    expect(within(c).queryByRole("textbox")).toBeNull();
    expect(within(c).queryByRole("button", { name: "Resolve" })).toBeNull();
    await act(async () => opts.at(-1)?.onCommentSelect(sel("nope")));
    expect(screen.queryByRole("textbox", { name: "Add a comment" })).toBeNull();
  });

  it("#1491: a viewer who can't comment puts the frame in view mode, and gets the plain empty state", async () => {
    cannot();
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", () =>
        HttpResponse.json({ threads: [], open: 0, truncated: false }),
      ),
    );
    mount(viewerPath(OWNED));
    await hello();
    await waitFor(() => expect(setMode).toHaveBeenLastCalledWith("view"));
    expect(setMode).not.toHaveBeenCalledWith("select");
    const c = await col();
    expect(await within(c).findByText("No comments yet.")).toBeInTheDocument();
    expect(within(c).queryByText(/Select text to add one/)).toBeNull();
  });
});

describe("comments: capped members", () => {
  const capped = (cap: string | null) =>
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          auth: {
            method: "dev",
            readOnly: cap !== null,
            cap,
            expiresAt: null,
          },
        }),
      ),
    );
  const refused = () =>
    server.use(
      http.post("*/api/v1/artifacts/:id/comments", () =>
        HttpResponse.json(
          { error: { code: "not_found", message: "Not found" } },
          { status: 404 },
        ),
      ),
    );
  const write = async () => {
    const c = await col();
    const box = within(c).getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    return c;
  };

  it("a capped member sees the threads but gets no composer, no Resolve, no draft and no login line", async () => {
    capped("guest");
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      await within(c).findByText("Can we tighten this headline?"),
    ).toBeInTheDocument();
    expect(within(c).queryByRole("textbox")).toBeNull();
    expect(within(c).queryByRole("button", { name: "Resolve" })).toBeNull();
    expect(within(c).queryByRole("button", { name: "Reopen" })).toBeNull();
    expect(within(c).queryByText("Log in to comment.")).toBeNull();
    await act(async () =>
      opts.at(-1)?.onCommentSelect({
        kind: "text",
        exact: "nope",
        prefix: "",
        suffix: "",
      }),
    );
    expect(screen.queryByRole("textbox", { name: "Add a comment" })).toBeNull();
  });

  it("an uncapped member in the same setup does get the composer", async () => {
    capped(null);
    mount(viewerPath(OWNED));
    const c = await col();
    expect(
      await within(c).findByRole("textbox", {
        name: "Comment on the whole page",
      }),
    ).toBeInTheDocument();
  });

  it("a refused write from a capped member still reads as read-only (fallback copy)", async () => {
    const { ApiClientError } = await import("../src/api/client");
    const { commentError } = await import("../src/api/comments");
    const e = new ApiClientError("not_found", "Not found", 404);
    expect(commentError(e, true)).toBe(
      "Your account can only view, so you can't comment.",
    );
    expect(commentError(e, false)).toBe("That comment is gone.");
  });

  it("a comment refused by the plan cap reads the plan copy, not the generic one", async () => {
    const { ApiClientError } = await import("../src/api/client");
    const { commentError } = await import("../src/api/comments");
    const { errorCopy } = await import("../src/api/errorCopy");
    const solo = new ApiClientError("plan_required", "Plan required", 403);
    const ro = new ApiClientError("plan_read_only", "Read-only", 403, {
      reason: "lapsed",
    });
    for (const owner of [true, false]) {
      for (const e of [solo, ro]) {
        const copy = commentError(e, false, { owner });
        expect(copy).toBe(errorCopy(e, "", { owner }));
        expect(copy).not.toBe("Couldn't post your comment. Try again.");
      }
    }
    expect(commentError(solo, false, { owner: false })).toMatch(/Solo/);
    expect(commentError(ro, false, { owner: true })).toMatch(/lapsed/);
  });

  it("an anonymous, guest or restricted viewer gets no billing detail on a plan refusal", async () => {
    const { ApiClientError } = await import("../src/api/client");
    const { commentError, answerError } = await import("../src/api/comments");
    const generic = "Your account can only view, so you can't comment.";
    const ro = new ApiClientError("plan_read_only", "Read-only", 403, {
      reason: "payment_failed",
    });
    const solo = new ApiClientError("plan_required", "Plan required", 403);
    for (const e of [ro, solo]) {
      expect(commentError(e, false)).toBe(generic);
      expect(commentError(e, true, { capped: true, cap: "plan" })).toBe(
        generic,
      );
      expect(commentError(e, true, { capped: true, cap: "guest" })).toBe(
        generic,
      );
      expect(answerError(e)).not.toMatch(/card|Solo|owner/i);
    }
  });

  it("a missing Me plus a plan refusal gives the generic capped copy", async () => {
    const { ApiClientError } = await import("../src/api/client");
    const { commentError, commentErrorCtx } = await import(
      "../src/api/comments"
    );
    const e = new ApiClientError("plan_required", "Plan required", 403);
    expect(commentError(e, false, commentErrorCtx(undefined))).toBe(
      "Your account can only view, so you can't comment.",
    );
  });

  it("billing_unavailable shows the billing copy, for a post and an answer, with or without Me", async () => {
    const { ApiClientError } = await import("../src/api/client");
    const { commentError, answerError, commentErrorCtx } = await import(
      "../src/api/comments"
    );
    const e = new ApiClientError("billing_unavailable", "down", 503);
    const copy = "Billing isn't reachable right now. Try again in a minute.";
    expect(commentError(e)).toBe(copy);
    expect(commentError(e, false, commentErrorCtx(undefined))).toBe(copy);
    expect(answerError(e, commentErrorCtx(undefined))).toBe(copy);
  });

  it("a member or admin under a plan lock (cap plan) keeps the plan copy", async () => {
    const { ApiClientError } = await import("../src/api/client");
    const { commentError } = await import("../src/api/comments");
    const { errorCopy } = await import("../src/api/errorCopy");
    const e = new ApiClientError("plan_read_only", "Read-only", 403, {
      reason: "lapsed",
    });
    const { commentErrorCtx } = await import("../src/api/comments");
    for (const role of ["member", "admin"]) {
      const me = {
        user: { role },
        auth: { cap: "plan" },
        instance: null,
      } as never;
      const ctx = commentErrorCtx(me);
      expect(ctx.capped).toBe(false);
      expect(commentError(e, true, ctx)).toBe(errorCopy(e, "", ctx));
      expect(commentError(e, true, ctx)).toMatch(/lapsed|read-only/i);
    }
  });

  it("a capped member's read-only 404 still wins over the plan copy path", async () => {
    const { ApiClientError } = await import("../src/api/client");
    const { commentError } = await import("../src/api/comments");
    const e = new ApiClientError("space_forbidden", "No", 403);
    expect(commentError(e, true, { owner: true })).toBe(
      "Your account can only view, so you can't comment.",
    );
  });

  it("an uncapped 404 still says the comment is gone", async () => {
    capped(null);
    refused();
    mount(viewerPath(OWNED));
    const c = await write();
    expect(
      await within(c).findByText("That comment is gone."),
    ).toBeInTheDocument();
  });
});

describe("comments: the quote stays highlighted while writing (#1834)", () => {
  const quote = (exact: string) => ({
    kind: "text" as const,
    exact,
    prefix: "",
    suffix: "",
  });
  /** The third argument of the last comments.set: the draft quote. */
  const sentQuote = () =>
    setComments.mock.calls.at(-1)?.[2] as { exact: string } | undefined;

  it("sends the quote while the composer is open, and drops it on cancel", async () => {
    mount(viewerPath(OWNED));
    const c = await col();
    await hello();
    await act(async () => opts.at(-1)?.onCommentSelect(quote("Landing")));
    await screen.findByRole("textbox", { name: "Add a comment" });
    expect(sentQuote()).toMatchObject({ exact: "Landing" });
    fireEvent.click(within(c).getByRole("button", { name: "Cancel" }));
    await wait(30);
    expect(sentQuote()).toBeUndefined();
  });

  it("keeps it until the posted thread arrives, then the thread paints itself", async () => {
    const posts = calls("POST");
    mount(viewerPath(OWNED));
    await col();
    await hello();
    await act(async () => opts.at(-1)?.onCommentSelect(quote("Landing")));
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    fireEvent.change(box, { target: { value: "Tighten this" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    // The draft is closed, but the quote is still sent: no frame without a
    // highlight while the list refetches.
    const afterPost = setComments.mock.calls
      .slice(-3)
      .map((call) => call[2] as { exact: string } | undefined)
      .filter(Boolean);
    expect(afterPost.length).toBeGreaterThan(0);
    // Once the list carries the new thread, the held quote goes.
    await waitFor(() => expect(sentQuote()).toBeUndefined());
    const lastThreads = setComments.mock.calls.at(-1)?.[0] as {
      id: string;
    }[];
    expect(lastThreads.some((t) => t.id)).toBe(true);
  });
  it("drops the held quote when the list never carries it (#1850)", async () => {
    // A server that normalises the quote, or a refetch that misses the thread:
    // the draft highlight must not stay on for good.
    const posts = calls("POST");
    server.use(
      http.get(`*${R.comments(OWNED)}`, () =>
        HttpResponse.json({ threads: [], open: 0, truncated: false }),
      ),
    );
    mount(viewerPath(OWNED));
    await col();
    await hello();
    await act(async () => opts.at(-1)?.onCommentSelect(quote("Landing")));
    const box = await screen.findByRole("textbox", { name: "Add a comment" });
    fireEvent.change(box, { target: { value: "Tighten this" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    // Painted at once as the posted thread (optimistic), though the list
    // never carries it...
    const painted = (c: unknown[]) =>
      c[2] !== undefined ||
      (c[0] as { anchor: { exact?: string } }[] | undefined)?.some(
        (t) => t.anchor.exact === "Landing",
      ) === true;
    expect(setComments.mock.calls.some(painted)).toBe(true);
    // ...and gone once the list answers without it and the hold expires.
    await wait(1700);
    expect(painted(setComments.mock.calls.at(-1) ?? [])).toBe(false);
  });
});

describe("comments: a server without comments", () => {
  const commentsCalls = () => {
    const all = calls("GET");
    return () => all.filter((c) => c.path.endsWith("/comments"));
  };

  it("an artifact with no `comments` field (a server older than the routes): no request, no button, no column, no Share toggle", async () => {
    const reqs = commentsCalls();
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () => {
        const { comments: _omit, ...rest } = fixtures.artifacts.find(
          (a) => a.id === OWNED,
        ) as Record<string, unknown>;
        return HttpResponse.json(rest);
      }),
    );
    mount(`${viewerPath(OWNED)}?panel=open&tab=share`);
    await screen.findByRole("dialog", { name: /Share/ });
    await wait(100);
    expect(reqs()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /^Comments/ })).toBeNull();
    expect(
      screen.queryByRole("complementary", { name: "Side panel" }),
    ).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "Who can comment" }),
    ).toBeNull();
    expect(setMode).not.toHaveBeenCalledWith("select");
  });

  it("a 404 on the list means unavailable: asked once, then no button, column, badge or error", async () => {
    const reqs = commentsCalls();
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", () =>
        HttpResponse.json(
          { error: { code: "not_found", message: "Not found" } },
          { status: 404 },
        ),
      ),
    );
    mount(viewerPath(OWNED));
    await screen.findByRole("button", { name: "More actions" });
    await waitFor(() => expect(reqs().length).toBeGreaterThan(0));
    await wait(150);
    expect(reqs()).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /^Comments/ })).toBeNull();
    expect(
      screen.queryByRole("complementary", { name: "Side panel" }),
    ).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Couldn't load comments.")).toBeNull();
  });
});

describe("comments: unavailable is not forever", () => {
  const list = (threads: object[]) =>
    HttpResponse.json({ threads, open: threads.length, truncated: false });

  it("comments_off, then the owner turns comments on, then the list loads: the button and column come back without a remount", async () => {
    let off = true;
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", () =>
        off
          ? HttpResponse.json(
              { error: { code: "comments_off", message: "off" } },
              { status: 403 },
            )
          : list([oneThread]),
      ),
    );
    mount(viewerPath(OWNED));
    await screen.findByRole("button", { name: "More actions" });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^Comments/ })).toBeNull(),
    );
    // Owner turns comments on: the list answers, and a comments event arrives.
    off = false;
    await waitFor(() => expect(events.connections(OWNED)).toBe(1));
    await act(async () => {
      events.emitComments(OWNED, 1);
    });
    const btn = await screen.findByRole("button", { name: "Comments, 1 open" });
    expect(btn.textContent).toBe("1");
    expect(await col()).toBeInTheDocument();
  });

  it("#3095: comments turned on while the first read is out (it answers comments_off): the list still comes back", async () => {
    let off = true;
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let reads = 0;
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", async () => {
        reads++;
        const stale = off; // the answer as of when the read reached the server
        if (reads === 1) await held;
        return stale
          ? HttpResponse.json(
              { error: { code: "comments_off", message: "off" } },
              { status: 403 },
            )
          : list([oneThread]);
      }),
    );
    mount(viewerPath(OWNED));
    await screen.findByRole("button", { name: "More actions" });
    await waitFor(() => expect(reads).toBe(1));
    await waitFor(() => expect(events.connections(OWNED)).toBe(1));
    // The owner turns comments on while that first read is still out.
    off = false;
    await act(async () => {
      events.emitComments(OWNED, 1);
    });
    release();
    expect(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    ).toBeInTheDocument();
    expect(reads).toBe(2);
  });

  it("the summary refetching with comments: true (after false) re-enables the list", async () => {
    server.use(
      http.get("*/api/v1/artifacts/:id/comments", () => list([oneThread])),
    );
    const a = fixtures.artifacts.find((x) => x.id === OWNED);
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({ ...a, comments: false }),
      ),
    );
    mount(viewerPath(OWNED));
    await screen.findByRole("button", { name: "More actions" });
    expect(screen.queryByRole("button", { name: /^Comments/ })).toBeNull();
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({ ...a, comments: true }),
      ),
    );
    await act(async () => {
      await lastClient.invalidateQueries({ queryKey: ["artifact", OWNED] });
    });
    expect(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    ).toBeInTheDocument();
  });

  const noComments = () =>
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () => {
        const { comments: _omit, ...rest } = fixtures.artifacts.find(
          (a) => a.id === OWNED,
        ) as Record<string, unknown>;
        return HttpResponse.json(rest);
      }),
    );

  it("L-r6-2: with no comments on a server, ?tab=comments falls back to Info", async () => {
    noComments();
    mount(`${viewerPath(OWNED)}?panel=open&tab=comments`);
    const tab = await screen.findByRole("tab", { name: "Info" });
    expect(tab).toHaveAttribute("data-state", "active");
    expect(screen.queryByRole("tab", { name: /^Comments/ })).toBeNull();
  });

  it("L-r6-2: a logged-out visitor with ?panel=open and no comments gets no side panel", async () => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json(
          { error: { code: "unauthorized", message: "no" } },
          { status: 401 },
        ),
      ),
      http.get(`*${R.artifact(PUBLIC)}`, () => {
        const { comments: _omit, ...rest } = fixtures.artifacts.find(
          (a) => a.id === PUBLIC,
        ) as Record<string, unknown>;
        return HttpResponse.json({ ...rest, visibility: "public" });
      }),
    );
    mount(`${viewerPath(PUBLIC)}?panel=open`);
    await waitFor(() =>
      expect(document.querySelector("iframe")).not.toBeNull(),
    );
    await wait(150);
    expect(
      screen.queryByRole("complementary", { name: "Side panel" }),
    ).toBeNull();
    expect(document.querySelector("aside[aria-label='Side panel']")).toBeNull();
  });
});

describe("initials", () => {
  it("keeps emoji and CJK characters whole", async () => {
    const { initials } = await import("../src/viewer/comments/CommentsBody");
    expect(initials("😀 Robot")).toBe("😀R");
    expect(initials("😀")).toBe("😀");
    expect(initials("山田 太郎")).toBe("山太");
    expect(initials("Sam Rivera")).toBe("SR");
    expect(initials("cursor")).toBe("CU");
  });
});

describe("comment on selection (#1732)", () => {
  const select = (has: boolean) =>
    act(async () => opts.at(-1)?.onCommentSelection(has, 100));
  // The shell's bar is the fixed one; at 600px and up the header button has the same name.
  const bar = () =>
    screen
      .queryAllByRole("button", { name: "Comment on selection" })
      .find((b) => b.parentElement?.className.includes("fixed")) ?? null;

  it("touch: a full-width bar appears with the selection, announces once, and hides when it clears", async () => {
    viewport(400, true);
    mount(viewerPath(OWNED));
    await hello();
    await screen.findByRole("button", { name: /^Comments/ });
    expect(bar()).toBeNull();
    await select(true);
    expect(bar()).toBeInTheDocument();
    expect(bar()?.parentElement?.className).toContain("fixed");
    expect(bar()?.parentElement?.className).toContain("safe-area-inset-bottom");
    expect(
      screen.getByText("Comment on selection available"),
    ).toBeInTheDocument();
    await select(false);
    expect(bar()).toBeNull();
    expect(screen.queryByText("Comment on selection available")).toBeNull();
  });

  it("touch: one tap sends the command, hides the bar, and the quote opens the composer", async () => {
    viewport(400, true);
    mount(viewerPath(OWNED));
    await hello();
    await screen.findByRole("button", { name: /^Comments/ });
    await select(true);
    fireEvent.click(bar() as HTMLElement);
    expect(commentOnSelection).toHaveBeenCalledTimes(1);
    expect(bar()).toBeNull();
    // The frame answers with its usual comment.select.
    await act(async () =>
      opts.at(-1)?.onCommentSelect({
        kind: "text",
        exact: "the quote",
        prefix: "",
        suffix: "",
      }),
    );
    const sheet = await findSheet();
    expect(within(sheet).getByText("the quote")).toBeInTheDocument();
    expect(
      within(sheet).getByRole("textbox", { name: "Add a comment" }),
    ).toBeInTheDocument();
  });

  it("fine pointer: no bar", async () => {
    viewport(1280, false);
    mount(viewerPath(OWNED));
    await hello();
    await screen.findByRole("button", { name: /^Comments/ });
    await select(true);
    expect(bar()).toBeNull();
  });

  it("header button: accent icon button 'Comment on selection' below 600px, no badge, reverts", async () => {
    viewport(400, true);
    mount(viewerPath(OWNED));
    await hello();
    const btn = await screen.findByRole("button", { name: "Comments, 1 open" });
    await select(true);
    const phone = screen.getAllByRole("button", {
      name: "Comment on selection",
    })[0] as HTMLElement;
    expect(phone).not.toHaveTextContent("1");
    fireEvent.click(phone);
    expect(commentOnSelection).toHaveBeenCalledTimes(1);
    await select(true);
    await select(false);
    expect(
      await screen.findByRole("button", { name: "Comments, 1 open" }),
    ).toBe(btn);
  });

  it("header button at 800px is named 'Comment on selection', also with a fine pointer", async () => {
    viewport(800, false);
    mount(viewerPath(OWNED));
    await hello();
    await screen.findByRole("button", { name: "Comments, 1 open" });
    await select(true);
    const b = screen.getByRole("button", { name: "Comment on selection" });
    expect(b).toHaveAttribute("aria-label", "Comment on selection");
    expect(b).not.toHaveTextContent("1");
  });

  it("no bar over the open side panel (review of #1757)", async () => {
    viewport(800, true);
    mount(`${viewerPath(OWNED)}?panel=open&tab=versions`);
    await hello();
    await screen.findByRole("button", { name: /^Comment/ });
    await select(true);
    expect(bar()).toBeNull();
  });

  it("the header still opens the list when the frame has nothing to quote (review of #1757)", async () => {
    viewport(1280, false);
    mount(viewerPath(OWNED));
    await hello();
    await screen.findByRole("button", { name: "Comments, 1 open" });
    // Page code claims a selection; the frame then has nothing to send.
    await select(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Comment on selection" }),
    );
    expect(commentOnSelection).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByRole("complementary", { name: "Side panel" }),
    ).toBeInTheDocument();
  });

  it("announces the bar at most once in a while, however often the page flips it (review of #1757)", async () => {
    viewport(400, true);
    mount(viewerPath(OWNED));
    await hello();
    await screen.findByRole("button", { name: /^Comments/ });
    await select(true);
    expect(
      screen.getByText("Comment on selection available"),
    ).toBeInTheDocument();
    await select(false);
    await select(true);
    expect(bar()).toBeInTheDocument();
    expect(screen.queryByText("Comment on selection available")).toBeNull();
  });

  it("view-only readers get no bar and no button change", async () => {
    viewport(400, true);
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json(
          { error: { code: "unauthorized", message: "no" } },
          { status: 401 },
        ),
      ),
      http.get(`*${R.artifact(PUBLIC)}`, () =>
        HttpResponse.json({
          ...fixtures.artifacts.find((a) => a.id === PUBLIC),
          can: {
            edit: false,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: false,
            comment: false,
          },
          visibility: "public",
        }),
      ),
      http.get(`*${R.comments(PUBLIC)}`, () =>
        HttpResponse.json({ threads: [oneThread], open: 1, truncated: false }),
      ),
    );
    mount(viewerPath(PUBLIC));
    await screen.findByRole("button", { name: /^Comments/ });
    await hello();
    await select(true);
    expect(bar()).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Comment on selection" }),
    ).toBeNull();
  });
});

describe("clicking away from an unsent selection (Google Docs)", () => {
  const select = (exact: string) =>
    act(async () =>
      opts.at(-1)?.onCommentSelect({
        kind: "text",
        exact,
        prefix: "",
        suffix: "",
      }),
    );
  const draftBox = () =>
    screen.findByRole("textbox", { name: "Add a comment" });
  const down = (el: Element) =>
    act(() => {
      el.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });

  beforeEach(() => clearSelection.mockClear());

  it("the frame's pointerdown drops an empty draft and its highlight", async () => {
    mount(viewerPath(OWNED));
    await col();
    await select("quote-away");
    await draftBox();
    await act(async () => opts.at(-1)?.onCommentAway());
    await waitFor(() => expect(screen.queryByText("quote-away")).toBeNull());
    await waitFor(() => expect(setComments.mock.lastCall?.[2]).toBeUndefined());
  });

  it("a pointerdown in the shell drops it and clears the frame's selection", async () => {
    mount(viewerPath(OWNED));
    await col();
    await select("quote-shell");
    await draftBox();
    await down(document.body);
    await waitFor(() => expect(screen.queryByText("quote-shell")).toBeNull());
    expect(clearSelection).toHaveBeenCalled();
  });

  it("a typed draft stays on a click away; only the live selection clears", async () => {
    mount(viewerPath(OWNED));
    await col();
    await select("quote-typed");
    fireEvent.change(await draftBox(), { target: { value: "half a thought" } });
    await down(document.body);
    await act(async () => opts.at(-1)?.onCommentAway());
    expect(screen.getByText("quote-typed")).toBeInTheDocument();
    expect(screen.getByDisplayValue("half a thought")).toBeInTheDocument();
    expect(clearSelection).toHaveBeenCalled();
  });

  it("a pointerdown inside the comments column changes nothing", async () => {
    mount(viewerPath(OWNED));
    const aside = await col();
    await select("quote-inside");
    const box = await draftBox();
    await down(box);
    await down(aside);
    expect(screen.getByText("quote-inside")).toBeInTheDocument();
    expect(clearSelection).not.toHaveBeenCalled();
  });

  it("a click away with the list closed never drops typed text", async () => {
    mount(viewerPath(OWNED));
    await col();
    await select("quote-closed");
    fireEvent.change(await draftBox(), { target: { value: "mine" } });
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Side panel" }),
      ).toBeNull(),
    );
    await act(async () => opts.at(-1)?.onCommentAway());
    await down(document.body);
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    expect(await screen.findByDisplayValue("mine")).toBeInTheDocument();
  });

  it("a new selection with the list closed keeps the typed draft and shows it", async () => {
    mount(viewerPath(OWNED));
    await col();
    await select("quote-typed-held");
    fireEvent.change(await draftBox(), { target: { value: "mine" } });
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Side panel" }),
      ).toBeNull(),
    );
    await select("quote-new");
    expect(await screen.findByDisplayValue("mine")).toBeInTheDocument();
    expect(screen.getByText("quote-typed-held")).toBeInTheDocument();
    expect(screen.queryByText("quote-new")).toBeNull();
  });

  it("selecting different text starts a new draft", async () => {
    mount(viewerPath(OWNED));
    await col();
    await select("first-quote");
    await down(document.body);
    await waitFor(() => expect(screen.queryByText("first-quote")).toBeNull());
    await select("second-quote");
    expect(await screen.findByText("second-quote")).toBeInTheDocument();
  });

  it("closing the list drops an empty draft", async () => {
    mount(viewerPath(OWNED));
    await col();
    await select("quote-close");
    await draftBox();
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Side panel" }),
      ).toBeNull(),
    );
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    await screen.findByRole("complementary", { name: "Side panel" });
    expect(screen.queryByText("quote-close")).toBeNull();
  });

  it("closing the list keeps a draft the reader typed in", async () => {
    mount(viewerPath(OWNED));
    await col();
    await select("quote-keep");
    fireEvent.change(await draftBox(), { target: { value: "typed" } });
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Side panel" }),
      ).toBeNull(),
    );
    fireEvent.click(await screen.findByRole("button", { name: /^Comments/ }));
    expect(await screen.findByText("quote-keep")).toBeInTheDocument();
    expect(await screen.findByDisplayValue("typed")).toBeInTheDocument();
  });
});
