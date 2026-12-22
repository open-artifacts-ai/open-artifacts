// #5650: keep WhoIsNotified dropdown usable on mobile web and compact composer,
// and prevent unpaired Live Docs suggestion replies from waking @Assistant.
import {
  type ArtifactAgent,
  type CommentThread,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_FLAG,
} from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import {
  CommentsBody,
  CompactComments,
} from "../src/viewer/comments/CommentsBody";
import { WhoIsNotified } from "../src/viewer/comments/notifyMenu";
import { SuggestionCard } from "../src/viewer/comments/SuggestionCards";
import { CommentsProvider } from "../src/viewer/comments/useComments";
import { visualCollisionPadding } from "../src/viewer/comments/viewport";
import { installHarness, server } from "./harness";

installHarness();

const ART_ID = "art_5650";

const HOSTED_PAGE_AGENT = {
  key: HOSTED_AI_AGENT_KEY,
  name: "Assistant",
  for: "Leo Urbina",
  me: true,
  hosted: true as const,
  linked: true,
};

const HOSTED_AGENT: ArtifactAgent = {
  key: HOSTED_AI_AGENT_KEY,
  name: "Assistant",
  online: true,
  state: "online",
  hosted: true,
  product: "Hosted · DeepSeek v4.1 Flash",
  model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  lastActiveAt: null,
  machine: null,
  folder: null,
  startedAt: null,
  owner: null,
  askState: "listening",
};

function makeQueryClient() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  qc.setQueryData(qk.me, {
    user: {
      id: "u_leo",
      email: "leo@example.com",
      name: "Leo Urbina",
      role: "owner",
    },
    displayName: "Leo Urbina",
    handle: "leo",
    suggestedName: null,
    needsDisplayName: false,
    commentEmail: true,
    nameHiddenAs: null,
    flags: { [HOSTED_AI_FLAG]: true, "viewer.top_nav_v2": true },
    inbox: { needsYou: 0, unreadUpdates: 0, openDecisions: 0 },
    auth: {
      method: "access",
      readOnly: false,
      cap: null,
      expiresAt: null,
    },
    instance: { hosted: true },
    canConnect: true,
    busOn: false,
  });
  qc.setQueryData(qk.artifact(ART_ID), {
    id: ART_ID,
    title: "Mobile comments doc",
    pageAgent: HOSTED_PAGE_AGENT,
  });
  return qc;
}

function makeCommentsApi(
  threads: CommentThread[] = [],
  overrides: Record<string, unknown> = {},
) {
  return {
    artifactId: ART_ID,
    version: 1,
    older: false,
    contentHash: "h1",
    pinFormat: null,
    canComment: true,
    canMention: true,
    canShare: true,
    guest: false,
    outsider: false,
    capped: false,
    presence: false,
    viewerId: "u_leo",
    guestName: "",
    setGuestName: vi.fn(),
    threads,
    ordered: threads,
    orphans: [],
    decisions: [],
    positions: new Map(),
    loading: false,
    error: null,
    refetch: vi.fn(),
    active: null,
    select: vi.fn(),
    revealed: { id: null, commentId: null, tick: 0 },
    revealDone: { current: 0 },
    reveal: vi.fn(),
    showResolved: false,
    setShowResolved: vi.fn(),
    view: "comments",
    setView: vi.fn(),
    openDecision: null,
    setOpenDecision: vi.fn(),
    draft: null,
    draftSeed: null,
    draftText: { current: "" },
    setDraftText: vi.fn(),
    setDraftDirty: vi.fn(),
    cancelDraft: vi.fn(),
    reopenDraft: vi.fn(),
    pinBeside: null,
    live: {
      arrived: [],
      kept: new Set(),
      tint: new Set(),
      announce: { text: "", n: 0 },
    },
    reactionCards: false,
    shown: true,
    ...overrides,
  };
}

function setupCommentEndpoints() {
  const createdThreads: Record<string, unknown>[] = [];
  const createdReplies: Record<string, unknown>[] = [];
  const removedAgents: string[] = [];
  server.use(
    http.get(`*/api/v1/artifacts/${ART_ID}`, () =>
      HttpResponse.json({
        id: ART_ID,
        title: "Mobile comments doc",
        pageAgent: HOSTED_PAGE_AGENT,
      }),
    ),
    http.get(`*/api/v1/artifacts/${ART_ID}/agents`, () =>
      HttpResponse.json([HOSTED_AGENT]),
    ),
    http.post(`*/api/v1/artifacts/${ART_ID}/comments`, async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      createdThreads.push(body);
      return HttpResponse.json(
        {
          id: `th_${createdThreads.length}`,
          anchor: body.anchor ?? { kind: "note" },
          version: 1,
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          createdAt: "2026-12-22T16:00:00.000Z",
          comments: [
            {
              id: `c_${createdThreads.length}`,
              body: String(body.body ?? ""),
              author: {
                kind: "user",
                id: "u_leo",
                name: "Leo Urbina",
                me: true,
              },
              createdAt: "2026-12-22T16:00:00.000Z",
              editedAt: null,
              typed: true,
              can: { edit: true, delete: true },
            },
          ],
          agents: [],
        },
        { status: 201 },
      );
    }),
    http.post(
      `*/api/v1/artifacts/${ART_ID}/comments/:thread/replies`,
      async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        createdReplies.push(body);
        return HttpResponse.json(
          {
            id: `r_${createdReplies.length}`,
            body: String(body.body ?? ""),
            author: { kind: "user", id: "u_leo", name: "Leo Urbina", me: true },
            createdAt: "2026-12-22T16:01:00.000Z",
            editedAt: null,
            typed: true,
            can: { edit: true, delete: true },
          },
          { status: 201 },
        );
      },
    ),
    http.delete(
      `*/api/v1/artifacts/${ART_ID}/comments/:thread/agents/:agent`,
      ({ params }) => {
        removedAgents.push(String(params.agent));
        return HttpResponse.json({ ok: true });
      },
    ),
  );
  return { createdThreads, createdReplies, removedAgents };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("mobile & compact WhoIsNotified (#5650)", () => {
  it("keeps compact NoteComposer open on portal blur and iOS Safari null-relatedTarget blur before typing, and sends notifyPageAgent: false", async () => {
    const { createdThreads } = setupCommentEndpoints();
    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <CommentsProvider value={makeCommentsApi() as never}>
          <CompactComments value={true}>
            <CommentsBody flat={true} />
          </CompactComments>
        </CommentsProvider>
      </QueryClientProvider>,
    );

    const textbox = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    const composer = textbox.closest("[data-oa-composer]") as HTMLElement;
    expect(composer).toHaveAttribute("data-collapsed", "");

    // Expand compact composer with empty text.
    fireEvent.focus(textbox);
    expect(composer).not.toHaveAttribute("data-collapsed");

    const trigger = composer.querySelector(
      "[data-notify-trigger]",
    ) as HTMLElement;
    expect(trigger).not.toBeNull();
    expect(trigger).toHaveAccessibleName("Who is notified");

    // Touch tap opens the portaled menu.
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "touch" });
    const menu = await screen.findByRole("menu");
    expect(menu).toHaveAttribute("data-notify-menu", "");

    // Simulate focus moving into the body-portaled menu while text === "".
    fireEvent.blur(textbox, { relatedTarget: menu });
    expect(composer).not.toHaveAttribute("data-collapsed");
    expect(screen.getByRole("menu")).toBe(menu);

    // Simulate iOS Safari touch blur with relatedTarget === null while text === "".
    fireEvent.blur(textbox, { relatedTarget: null });
    expect(composer).not.toHaveAttribute("data-collapsed");
    expect(screen.getByRole("menu")).toBe(menu);

    // Untick @Assistant before typing.
    const item = within(menu).getByRole("menuitemcheckbox", {
      name: /Assistant/,
    });
    expect(item).toHaveAttribute("aria-checked", "true");
    fireEvent.click(item);
    expect(item).toHaveAttribute("aria-checked", "false");
    expect(trigger).toHaveAccessibleName("No one is notified");

    // Dismiss menu, type text, and submit.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.focus(textbox);
    fireEvent.change(textbox, { target: { value: "Quiet human note" } });
    expect(trigger).toHaveAccessibleName("No one is notified");

    fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(createdThreads).toHaveLength(1));
    expect(createdThreads[0]).toMatchObject({
      body: "Quiet human note",
      notifyPageAgent: false,
    });
  });

  it("unticks @Assistant AFTER typing on touch with null-relatedTarget blur and sends notifyPageAgent: false", async () => {
    const { createdThreads } = setupCommentEndpoints();
    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <CommentsProvider value={makeCommentsApi() as never}>
          <CompactComments value={true}>
            <CommentsBody flat={true} />
          </CompactComments>
        </CommentsProvider>
      </QueryClientProvider>,
    );

    const textbox = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    const composer = textbox.closest("[data-oa-composer]") as HTMLElement;
    fireEvent.focus(textbox);
    fireEvent.change(textbox, {
      target: { value: "Typed first then unticked" },
    });

    const trigger = composer.querySelector(
      "[data-notify-trigger]",
    ) as HTMLElement;
    expect(trigger).toHaveAccessibleName("Who is notified");

    fireEvent.pointerDown(trigger, { button: 0, pointerType: "touch" });
    const menu = await screen.findByRole("menu");
    fireEvent.blur(textbox, { relatedTarget: null });
    expect(screen.getByRole("menu")).toBe(menu);

    fireEvent.click(
      within(menu).getByRole("menuitemcheckbox", { name: /Assistant/ }),
    );
    expect(trigger).toHaveAccessibleName("No one is notified");

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(createdThreads).toHaveLength(1));
    expect(createdThreads[0]).toMatchObject({
      body: "Typed first then unticked",
      notifyPageAgent: false,
    });
  });

  it("keeps compact NoteComposer collapsible once the notify menu closes without typing", async () => {
    setupCommentEndpoints();
    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <CommentsProvider value={makeCommentsApi() as never}>
          <CompactComments value={true}>
            <CommentsBody flat={true} />
          </CompactComments>
        </CommentsProvider>
      </QueryClientProvider>,
    );

    const textbox = screen.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    const composer = textbox.closest("[data-oa-composer]") as HTMLElement;
    fireEvent.focus(textbox);
    const trigger = composer.querySelector(
      "[data-notify-trigger]",
    ) as HTMLElement;
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
    await screen.findByRole("menu");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.blur(textbox, { relatedTarget: document.body });
    expect(composer).toHaveAttribute("data-collapsed", "");
  });

  it("keeps @Assistant unticked before and after typing in NewThread and does not cancel draft on Escape while notify menu is open", async () => {
    const { createdThreads } = setupCommentEndpoints();
    const cancelDraft = vi.fn();
    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <CommentsProvider
          value={
            makeCommentsApi([], {
              draft: {
                anchor: { exact: "Selected text", prefix: "", suffix: "" },
              },
              cancelDraft,
            }) as never
          }
        >
          <CompactComments value={true}>
            <CommentsBody flat={true} />
          </CompactComments>
        </CommentsProvider>
      </QueryClientProvider>,
    );

    const textbox = screen.getByRole("textbox", { name: "Add a comment" });
    const composer = textbox.closest("[data-oa-composer]") as HTMLElement;
    const trigger = composer.querySelector(
      "[data-notify-trigger]",
    ) as HTMLElement;
    expect(trigger).toHaveAccessibleName("Who is notified");

    // Touch tap before typing + iOS null blur.
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "touch" });
    const menu = await screen.findByRole("menu");
    fireEvent.blur(textbox, { relatedTarget: null });
    expect(screen.getByRole("menu")).toBe(menu);

    const item = within(menu).getByRole("menuitemcheckbox", {
      name: /Assistant/,
    });
    fireEvent.click(item);
    expect(trigger).toHaveAccessibleName("No one is notified");

    // Escape closes only the notify menu, never cancelling the NewThread draft.
    fireEvent.keyDown(textbox, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(cancelDraft).not.toHaveBeenCalled();

    fireEvent.change(textbox, { target: { value: "Selection note" } });
    fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(createdThreads).toHaveLength(1));
    expect(createdThreads[0]).toMatchObject({
      body: "Selection note",
      notifyPageAgent: false,
    });
  });

  it("unticks @Assistant before typing in ReplyBox on touch and submits notify: []", async () => {
    const { createdReplies } = setupCommentEndpoints();
    const thread: CommentThread = {
      id: "th_existing",
      version: 1,
      status: "open",
      anchor: { kind: "note" },
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-12-22T15:00:00.000Z",
      comments: [
        {
          id: "c_root",
          body: "Initial note",
          author: { kind: "user", id: "u_leo", name: "Leo Urbina", me: true },
          createdAt: "2026-12-22T15:00:00.000Z",
          editedAt: null,
          typed: true,
          can: { edit: true, delete: true },
        },
      ],
      agents: [
        {
          key: HOSTED_AI_AGENT_KEY,
          name: "Assistant",
          hosted: true,
          linked: true,
          canRemove: false,
        },
      ],
    };
    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <CommentsProvider
          value={makeCommentsApi([thread], { active: thread.id }) as never}
        >
          <CompactComments value={true}>
            <CommentsBody flat={true} />
          </CompactComments>
        </CommentsProvider>
      </QueryClientProvider>,
    );

    const textbox = screen.getByRole("textbox", { name: "Reply" });
    const composer = textbox.closest("[data-oa-composer]") as HTMLElement;
    const trigger = composer.querySelector(
      "[data-notify-trigger]",
    ) as HTMLElement;
    expect(trigger).toHaveAccessibleName("Who is notified");

    // Touch tap before typing + iOS null blur.
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "touch" });
    const menu = await screen.findByRole("menu");
    fireEvent.blur(textbox, { relatedTarget: null });
    expect(screen.getByRole("menu")).toBe(menu);

    const item = within(menu).getByRole("menuitemcheckbox", {
      name: /Assistant/,
    });
    expect(item).toHaveAttribute("aria-checked", "true");
    fireEvent.click(item);
    expect(trigger).toHaveAccessibleName("No one is notified");

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.change(textbox, { target: { value: "Quiet reply" } });
    fireEvent.click(within(composer).getByRole("button", { name: "Reply" }));
    await waitFor(() => expect(createdReplies).toHaveLength(1));
    expect(createdReplies[0]).toMatchObject({
      body: "Quiet reply",
      notify: [],
    });
  });

  it("keeps focus on the active textarea when WhoIsNotified opens via touch (preventing iOS keyboard collapse)", async () => {
    render(
      <div>
        <textarea aria-label="Draft" />
        <WhoIsNotified
          recipients={[
            {
              key: HOSTED_AI_AGENT_KEY,
              name: "Assistant",
              sub: "page agent",
              kind: "agent",
              a: {
                kind: "agent",
                name: "Assistant",
                hosted: true,
                linked: true,
                me: false,
              },
              canTick: true,
            },
          ]}
          excluded={new Set()}
          onToggle={vi.fn()}
        />
      </div>,
    );

    const field = screen.getByRole("textbox", { name: "Draft" });
    field.focus();
    expect(document.activeElement).toBe(field);

    const trigger = document.querySelector(
      "[data-notify-trigger]",
    ) as HTMLElement;
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "touch" });
    await screen.findByRole("menu");
    expect(document.activeElement).toBe(field);
  });

  it("computes visualCollisionPadding without double-counting keyboard lift or visual-viewport pan", () => {
    const originalInnerHeight = window.innerHeight;
    const originalVisualViewport = window.visualViewport;
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 844,
    });
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: {
        width: 390,
        height: 360,
        offsetLeft: 0,
        offsetTop: 120,
        scale: 1,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    try {
      // Floating UI already bounds collisions to window.visualViewport, so
      // visualCollisionPadding keeps uniform edge padding instead of adding
      // sheetLift() or offsetTop a second time.
      expect(visualCollisionPadding(8)).toEqual({
        top: 8,
        right: 8,
        bottom: 8,
        left: 8,
      });
    } finally {
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
      Object.defineProperty(window, "visualViewport", {
        configurable: true,
        value: originalVisualViewport,
      });
    }
  });

  it("positions WhoIsNotified inside a 400px WebKit visualViewport with positive available height for high, low, and panned triggers", async () => {
    const originalInnerHeight = window.innerHeight;
    const originalInnerWidth = window.innerWidth;
    const originalVisualViewport = window.visualViewport;
    const originalCss = globalThis.CSS;
    const originalGetBcr = HTMLElement.prototype.getBoundingClientRect;
    const originalOffsetWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetWidth",
    );
    const originalOffsetHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetHeight",
    );

    const makeRect = (x: number, y: number, width: number, height: number) =>
      ({
        x,
        y,
        left: x,
        top: y,
        right: x + width,
        bottom: y + height,
        width,
        height,
        toJSON: () => ({}),
      }) as DOMRect;

    const menuHeight = 103;
    const menuWidth = 300;
    let triggerY = 80.69;

    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 844,
    });
    Object.defineProperty(document.documentElement, "clientWidth", {
      configurable: true,
      value: 390,
    });
    Object.defineProperty(document.documentElement, "clientHeight", {
      configurable: true,
      value: 844,
    });
    // Simulate WebKit feature detection used by @floating-ui/utils/dom isWebKit().
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      value: {
        ...(originalCss ?? {}),
        supports: (prop: string, val?: string) =>
          prop === "-webkit-backdrop-filter" ||
          (typeof originalCss?.supports === "function"
            ? originalCss.supports(prop, val ?? "")
            : false),
      },
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.hasAttribute("data-notify-trigger")) {
          return makeRect(16, triggerY, 44, 24);
        }
        if (
          this.hasAttribute("data-radix-popper-content-wrapper") ||
          this.hasAttribute("data-notify-menu")
        ) {
          return makeRect(0, 0, menuWidth, menuHeight);
        }
        return originalGetBcr.call(this);
      },
    );
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        if (
          this.hasAttribute?.("data-radix-popper-content-wrapper") ||
          this.hasAttribute?.("data-notify-menu")
        ) {
          return menuWidth;
        }
        return originalOffsetWidth?.get?.call(this) ?? 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get() {
        if (
          this.hasAttribute?.("data-radix-popper-content-wrapper") ||
          this.hasAttribute?.("data-notify-menu")
        ) {
          return menuHeight;
        }
        return originalOffsetHeight?.get?.call(this) ?? 0;
      },
    });

    const recipients = [
      {
        key: HOSTED_AI_AGENT_KEY,
        name: "Assistant",
        sub: "page agent",
        kind: "agent" as const,
        a: {
          kind: "agent" as const,
          name: "Assistant",
          hosted: true as const,
          linked: true,
          me: false,
        },
        canTick: true,
      },
    ];

    const measurePlacement = async (opts: {
      triggerTop: number;
      vvHeight: number;
      vvOffsetTop: number;
    }) => {
      triggerY = opts.triggerTop;
      Object.defineProperty(window, "visualViewport", {
        configurable: true,
        value: {
          width: 390,
          height: opts.vvHeight,
          offsetLeft: 0,
          offsetTop: opts.vvOffsetTop,
          scale: 1,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      });
      const view = render(
        <WhoIsNotified
          recipients={recipients}
          excluded={new Set()}
          onToggle={vi.fn()}
        />,
      );
      const trigger = view.container.querySelector(
        "[data-notify-trigger]",
      ) as HTMLElement;
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "touch" });
      const menu = await screen.findByRole("menu");
      const wrapper = menu.closest(
        "[data-radix-popper-content-wrapper]",
      ) as HTMLElement;

      let availableHeight = Number.NaN;
      let y = Number.NaN;
      let side = "";
      await waitFor(() => {
        availableHeight = Number.parseFloat(
          wrapper.style.getPropertyValue("--radix-popper-available-height"),
        );
        const match = /translate(?:3d)?\([^,]+,\s*([-\d.]+)px/.exec(
          wrapper.style.transform,
        );
        y = match ? Number.parseFloat(match[1]) : Number.NaN;
        side = menu.getAttribute("data-side") ?? "";
        expect(Number.isFinite(availableHeight)).toBe(true);
        expect(Number.isFinite(y)).toBe(true);
      });
      view.unmount();
      return { availableHeight, y, side };
    };

    try {
      // 1) High trigger (WebKit legacy NewThread regression case: y = 80.69 in 400px viewport).
      const high = await measurePlacement({
        triggerTop: 80.69,
        vvHeight: 400,
        vvOffsetTop: 0,
      });
      expect(high.side).toBe("bottom");
      expect(high.availableHeight).toBeGreaterThan(250);
      expect(high.y).toBeGreaterThanOrEqual(8);
      expect(high.y + menuHeight).toBeLessThanOrEqual(400 - 8);

      // 2) Low trigger near the bottom of the 400px viewport (above keyboard): flips to top.
      const low = await measurePlacement({
        triggerTop: 350,
        vvHeight: 400,
        vvOffsetTop: 0,
      });
      expect(low.side).toBe("top");
      expect(low.availableHeight).toBeGreaterThan(300);
      expect(low.y).toBeGreaterThanOrEqual(8);
      expect(low.y + menuHeight).toBeLessThanOrEqual(400 - 8);

      // 3) Panned iOS visual viewport (vv.height = 360, vv.offsetTop = 120 -> visible [120, 480]).
      // Place trigger inside the panned visual viewport so both Chromium (layout-relative
      // client rects) and WebKit (visual-viewport-relative client rects) keep positive
      // available height and stay inside [128, 472].
      const panned = await measurePlacement({
        triggerTop: 180,
        vvHeight: 360,
        vvOffsetTop: 120,
      });
      expect(panned.side).toBe("bottom");
      expect(panned.availableHeight).toBeGreaterThan(140);
      expect(panned.y).toBeGreaterThanOrEqual(120 + 8);
      expect(panned.y + menuHeight).toBeLessThanOrEqual(480 - 8);
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
      Object.defineProperty(window, "visualViewport", {
        configurable: true,
        value: originalVisualViewport,
      });
      Object.defineProperty(globalThis, "CSS", {
        configurable: true,
        value: originalCss,
      });
      if (originalOffsetWidth) {
        Object.defineProperty(
          HTMLElement.prototype,
          "offsetWidth",
          originalOffsetWidth,
        );
      }
      if (originalOffsetHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          "offsetHeight",
          originalOffsetHeight,
        );
      }
    }
  });

  it("SuggestionCard unpaired reply sends notifyPageAgent: false so replying to a Live Docs suggestion never silently wakes @Assistant", async () => {
    const { createdThreads } = setupCommentEndpoints();
    const qc = makeQueryClient();
    render(
      <QueryClientProvider client={qc}>
        <ul>
          <SuggestionCard
            suggestion={{
              suggestionId: "sug_1",
              authorId: "u_other",
              authorName: "Ada Lovelace",
              authorKind: "user",
              createdAt: "2026-12-22T15:00:00.000Z",
              kind: "replace",
              from: 1,
              to: 10,
              deletedText: "old text",
              insertedText: "new text",
            }}
            pairedThreads={[]}
            api={makeCommentsApi() as never}
            docSuggestions={{
              suggestions: [],
              resolvedSuggestions: [],
              canEdit: true,
              canComment: true,
              viewerId: "u_leo",
              activeSuggestionKey: null,
              selectSuggestion: vi.fn(),
              accept: vi.fn(() => true),
              reject: vi.fn(() => true),
              undo: vi.fn(() => true),
            }}
          />
        </ul>
      </QueryClientProvider>,
    );

    const input = screen.getByPlaceholderText("Reply...");
    fireEvent.change(input, { target: { value: "Looks good to me" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await waitFor(() => expect(createdThreads).toHaveLength(1));
    expect(createdThreads[0]).toMatchObject({
      anchor: { kind: "note", suggestionId: "sug_1" },
      body: "Looks good to me",
      notifyPageAgent: false,
    });
  });
});
