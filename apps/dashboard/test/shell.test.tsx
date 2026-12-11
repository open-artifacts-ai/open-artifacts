import type { SuggestionItem } from "@oa/doc-schema";
import {
  DEFAULT_RUNTIME_FLAGS,
  type Me,
  R,
  SLIDES_MANIFEST_PATH,
  viewerPath,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import type { DocSuggestionActions } from "../src/viewer/doc/DocSuggestionsContext";
import { loadArtifactFrame } from "../src/viewer/frame";
import type { SlideState } from "../src/viewer/slides";
import { installClock, settle } from "./clock";
import { calls, installHarness, lastClient, mount, server } from "./harness";

let docStubState: {
  initialSuggestions: SuggestionItem[];
  onSuggestionsChange?: (next: SuggestionItem[]) => void;
} = { initialSuggestions: [] };

vi.mock("../src/viewer/doc/DocEditor", async (orig) => {
  const actual = await orig<typeof import("../src/viewer/doc/DocEditor")>();
  return {
    ...actual,
    DocEditor: (props: {
      onSuggestionsChange?: (next: SuggestionItem[]) => void;
      suggestionActionsRef?: { current: DocSuggestionActions | null };
    }) => {
      const { onSuggestionsChange, suggestionActionsRef } = props;
      useEffect(() => {
        docStubState.onSuggestionsChange = onSuggestionsChange;
        let current = [...docStubState.initialSuggestions];
        onSuggestionsChange?.(current);
        if (suggestionActionsRef) {
          suggestionActionsRef.current = {
            accept: (id, authorId) => {
              const found = current.find(
                (s) =>
                  s.suggestionId === id &&
                  (authorId === undefined || s.authorId === authorId),
              );
              if (!found) return false;
              current = current.filter((s) => s !== found);
              onSuggestionsChange?.(current);
              return true;
            },
            reject: (id, authorId) => {
              const found = current.find(
                (s) =>
                  s.suggestionId === id &&
                  (authorId === undefined || s.authorId === authorId),
              );
              if (!found) return false;
              current = current.filter((s) => s !== found);
              onSuggestionsChange?.(current);
              return true;
            },
            undo: (id, authorId) => {
              const found = docStubState.initialSuggestions.find(
                (s) =>
                  s.suggestionId === id &&
                  (authorId === undefined || s.authorId === authorId),
              );
              if (!found) return false;
              if (!current.includes(found)) {
                current = [...current, found];
                onSuggestionsChange?.(current);
              }
              return true;
            },
            focus: () => true,
          };
        }
      }, [onSuggestionsChange, suggestionActionsRef]);
      return <div data-testid="doc-editor-stub" />;
    },
  };
});

const dispose = vi.fn();
const createBridge = vi.fn(() => ({
  dispose,
  requestThumbnail: vi.fn(),
  setTheme: vi.fn(),
  setArtifact: vi.fn(),
}));
vi.mock("../src/viewer/bridge", () => ({
  createBridge: (...a: unknown[]) =>
    (createBridge as (...x: unknown[]) => unknown)(...a),
}));

installHarness();
installClock();
beforeEach(() => {
  createBridge.mockClear();
  dispose.mockClear();
  docStubState = { initialSuggestions: [] };
});

const id = (title: string) =>
  (fixtures.artifacts.find((a) => a.title === title) as { id: string }).id;
const OWNED = id("Landing page"); // access owner, 2 versions
const VIEWER = id("Onboarding guide"); // access viewer
const EDITOR = id("Shared draft"); // access editor
const PUBLIC = id("Q4 report");

const frame = () =>
  waitFor(() => {
    const f = document.querySelector("iframe");
    if (!f) throw new Error("no iframe");
    return f;
  });
const anonymous = () =>
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json(
        { error: { code: "unauthorized", message: "no" } },
        { status: 401 },
      ),
    ),
  );

describe("viewer shell", () => {
  it("renders the iframe with exact sandbox attributes", async () => {
    mount(viewerPath(OWNED));
    const f = await frame();
    const sb = f.getAttribute("sandbox");
    expect(sb).toBe(
      "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads",
    );
    expect(sb).not.toContain("allow-same-origin");
    expect(sb).not.toContain("allow-top-navigation");
    expect(f.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(f.getAttribute("allow")).toBe("clipboard-write");
    expect(f.getAttribute("title")).toBe("Landing page");
  });

  it("owner sees Share and Delete", async () => {
    mount(viewerPath(OWNED));
    await frame();
    expect(screen.getByRole("button", { name: "Share" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("button", { name: "More actions" }), {
      key: "Enter",
    });
    expect(
      await screen.findByRole("menuitem", { name: "Delete" }),
    ).toBeInTheDocument();
  });

  it("viewer sees neither and cannot edit the title", async () => {
    mount(viewerPath(VIEWER));
    await frame();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    expect(document.querySelector("[data-rename-title]")).toBeNull();
    fireEvent.keyDown(screen.getByRole("button", { name: "More actions" }), {
      key: "Enter",
    });
    await screen.findByRole("menuitem", { name: "Copy link" });
    expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
  });

  it("anonymous visitor of a public artifact gets minimal chrome and Log in", async () => {
    anonymous();
    mount(viewerPath(PUBLIC));
    await frame();
    expect(screen.getByRole("link", { name: "Log in" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    // Full screen (#290) stays for anonymous visitors, on phones too.
    expect(screen.getByRole("link", { name: "Full screen" })).toHaveAttribute(
      "href",
      `${viewerPath(PUBLIC)}/full`,
    );
  });

  // #2634: a signed-out viewer reads /auth/providers once, and never
  // R.onboarding; nothing in the shell loops refetching them.
  it("a signed-out viewer: at most one /auth/providers, no onboarding", async () => {
    const gets = calls("GET");
    anonymous();
    mount(viewerPath(PUBLIC));
    await frame();
    await screen.findByRole("link", { name: "Log in" });
    await settle(500);
    expect(
      gets.filter((c) => c.path === "/auth/providers").length,
    ).toBeLessThanOrEqual(1);
    expect(gets.filter((c) => c.path === "/api/v1/onboarding")).toHaveLength(0);
  });

  it("anonymous visitor: owner and authors with no name and no email render fine", async () => {
    anonymous();
    const nobody = { id: "u_x", name: null, email: null };
    const art = fixtures.artifacts.find((a) => a.id === PUBLIC);
    const vers = (fixtures.versions[PUBLIC] ?? []).map((v) => ({
      ...v,
      createdBy: nobody,
    }));
    server.use(
      http.get(`*/api/v1/artifacts/${PUBLIC}`, () =>
        HttpResponse.json({ ...art, owner: nobody }),
      ),
      http.get(`*/api/v1/artifacts/${PUBLIC}/versions`, () =>
        HttpResponse.json(vers),
      ),
    );
    mount(viewerPath(PUBLIC));
    await frame();
    expect(screen.getByRole("link", { name: "Log in" })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/@/);
  });

  it("changing version remounts the iframe and disposes the old bridge", async () => {
    const router = mount(viewerPath(OWNED));
    const first = await frame();
    await waitFor(() => expect(createBridge).toHaveBeenCalledTimes(1));
    await act(() => router.navigate({ to: viewerPath(OWNED, 1) as string }));
    await waitFor(() => expect(createBridge).toHaveBeenCalledTimes(2));
    expect(dispose).toHaveBeenCalledTimes(1);
    const second = await frame();
    expect(second).not.toBe(first);
    expect(first.isConnected).toBe(false);
  });

  it("version picker navigates to /a/$id/v/$v", async () => {
    const router = mount(viewerPath(OWNED));
    await frame();
    fireEvent.click(screen.getByRole("button", { name: /^Version:/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^v1, / }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(viewerPath(OWNED, 1)),
    );
  });

  it("renders NotFound for a 404", async () => {
    mount("/a/Zz9zZz9zZz9zZz9z");
    expect(await screen.findByText("Page not found")).toBeInTheDocument();
  });

  describe("title edit", () => {
    const edit = async () => {
      mount(viewerPath(EDITOR));
      await frame();
      fireEvent.click(
        document.querySelector("[data-rename-title]") as HTMLElement,
      );
      return screen.getByLabelText("Title") as HTMLInputElement;
    };

    it("trims and saves via PATCH on Enter", async () => {
      let body: unknown;
      server.use(
        http.patch("*/api/v1/artifacts/:id", async ({ request }) => {
          body = await request.json();
          return HttpResponse.json({
            ...fixtures.artifacts.find((a) => a.id === EDITOR),
            title: "New name",
          });
        }),
      );
      const input = await edit();
      fireEvent.change(input, { target: { value: "  New name  " } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(body).toEqual({ title: "New name" }));
    });

    it("rejects empty titles", async () => {
      let patched = false;
      server.use(
        http.patch("*/api/v1/artifacts/:id", () => {
          patched = true;
          return HttpResponse.json({});
        }),
      );
      const input = await edit();
      fireEvent.change(input, { target: { value: "   " } });
      fireEvent.blur(input);
      await waitFor(() =>
        expect(
          document.querySelector("[data-rename-title]"),
        ).toBeInTheDocument(),
      );
      expect(patched).toBe(false);
    });

    it("Esc cancels without saving", async () => {
      let patched = false;
      server.use(
        http.patch("*/api/v1/artifacts/:id", () => {
          patched = true;
          return HttpResponse.json({});
        }),
      );
      const input = await edit();
      fireEvent.change(input, { target: { value: "Nope" } });
      fireEvent.keyDown(input, { key: "Escape" });
      await waitFor(() =>
        expect(document.querySelector("[data-rename-title]")).toHaveTextContent(
          "Shared draft",
        ),
      );
      expect(patched).toBe(false);
    });
  });

  it("refetches the artifact when the bridge reports lost access (4403)", async () => {
    let gets = 0;
    server.use(
      http.get("*/api/v1/artifacts/:id", () => {
        gets++;
        return HttpResponse.json(
          fixtures.artifacts.find((a) => a.id === OWNED),
        );
      }),
    );
    mount(viewerPath(OWNED));
    await frame();
    await waitFor(() => expect(createBridge).toHaveBeenCalled());
    const before = gets;
    const opts = createBridge.mock.calls[0] as unknown as [
      { onAccessLost: () => void },
    ];
    act(() => {
      opts[0].onAccessLost();
    });
    await waitFor(() => expect(gets).toBeGreaterThan(before));
  });

  it("exits presentation, stops intercepting keys, closes presenter channel, and disables slide frame when slides.enabled flips off mid-session", async () => {
    const deck = {
      ...fixtures.artifacts.find((a) => a.id === OWNED),
      format: "slides",
    };
    const versions = (fixtures.versions[OWNED] ?? []).map((v) => ({
      ...v,
      format: "slides",
    }));
    const slide = vi.fn();
    const disableSlides = vi.fn();
    let capturedOnSlideState: ((state: SlideState) => void) | undefined;
    createBridge.mockImplementationOnce(((opts: {
      iframe: HTMLIFrameElement;
      url: string;
      onSlideState?: (state: SlideState) => void;
    }) => {
      loadArtifactFrame(opts.iframe, opts.url);
      capturedOnSlideState = opts.onSlideState;
      return {
        dispose,
        requestThumbnail: vi.fn(),
        setTheme: vi.fn(),
        setArtifact: vi.fn(),
        slide,
        disableSlides,
      };
    }) as never);

    const channels: { name: string; closed: boolean }[] = [];
    const RealBC = globalThis.BroadcastChannel;
    class TrackingChannel extends RealBC {
      constructor(name: string) {
        super(name);
        if (name.startsWith("oa-slides:"))
          channels.push({ name, closed: false });
      }
      override close() {
        const entry = channels.find((c) => c.name === this.name);
        if (entry) entry.closed = true;
        super.close();
      }
    }
    vi.stubGlobal("BroadcastChannel", TrackingChannel);
    const popup = { focus: vi.fn(), opener: window as Window | null };
    const openSpy = vi
      .spyOn(window, "open")
      .mockReturnValue(popup as unknown as Window);

    let fsEl: Element | null = null;
    const exitFullscreen = vi.fn(async () => {
      fsEl = null;
    });
    const origFsDesc = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "fullscreenElement",
    );
    const origExitDesc = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "exitFullscreen",
    );
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => fsEl,
    });
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      value: exitFullscreen,
    });

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: { ...DEFAULT_RUNTIME_FLAGS, "slides.enabled": true },
        }),
      ),
      http.get(`*/api/v1/artifacts/${OWNED}`, () => HttpResponse.json(deck)),
      http.get(`*/api/v1/artifacts/${OWNED}/versions`, () =>
        HttpResponse.json(versions),
      ),
      http.get(
        `*/api/v1/artifacts/${OWNED}/versions/:v/files/${SLIDES_MANIFEST_PATH}`,
        () =>
          HttpResponse.json({
            schemaVersion: 1,
            assets: [],
            slides: [
              { id: "s1", title: "One", text: "First", alt: [] },
              { id: "s2", title: "Two", text: "Second", alt: [] },
            ],
          }),
      ),
    );

    try {
      mount(viewerPath(OWNED));
      const f = await frame();
      await waitFor(() => expect(createBridge).toHaveBeenCalledTimes(1));
      fireEvent.load(f);
      await waitFor(() =>
        expect(slide).toHaveBeenCalledWith("state", undefined),
      );
      act(() =>
        capturedOnSlideState?.({ index: 0, count: 2, step: 0, steps: 0 }),
      );

      const viewer = document.querySelector<HTMLElement>(".oa-viewer");
      expect(viewer).not.toBeNull();
      if (!viewer) return;
      viewer.requestFullscreen = vi.fn(async () => {
        fsEl = viewer;
      });

      const presentBtn = await screen.findByRole("button", { name: "Present" });
      fireEvent.click(presentBtn);
      await waitFor(() =>
        expect(viewer).toHaveAttribute("data-presenting", ""),
      );
      expect(fsEl).toBe(viewer);

      fireEvent.click(screen.getByRole("button", { name: "Presenter view" }));
      await waitFor(() => expect(channels).toHaveLength(1));
      expect(channels[0]?.closed).toBe(false);

      // While presenting with slides.enabled=true, slide keys are intercepted.
      slide.mockClear();
      const activeKey = new KeyboardEvent("keydown", {
        key: "ArrowRight",
        cancelable: true,
      });
      document.dispatchEvent(activeKey);
      expect(activeKey.defaultPrevented).toBe(true);
      expect(slide).toHaveBeenCalledWith("next", undefined);

      // Flip slides.enabled from true -> false mid-session.
      slide.mockClear();
      act(() => {
        lastClient.setQueryData<Me>(qk.me, (prev) =>
          prev
            ? {
                ...prev,
                flags: { ...prev.flags, "slides.enabled": false },
              }
            : prev,
        );
      });

      await waitFor(() =>
        expect(viewer).not.toHaveAttribute("data-presenting"),
      );
      expect(
        screen.queryByRole("button", { name: "Exit presentation" }),
      ).toBeNull();
      expect(exitFullscreen).toHaveBeenCalledOnce();
      expect(channels[0]?.closed).toBe(true);
      expect(disableSlides).toHaveBeenCalledOnce();

      // Slide keys are no longer intercepted or prevented.
      for (const key of [
        "ArrowRight",
        "ArrowLeft",
        " ",
        "PageDown",
        "Escape",
      ]) {
        const ev = new KeyboardEvent("keydown", { key, cancelable: true });
        document.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(false);
      }
      expect(slide).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      if (origFsDesc)
        Object.defineProperty(document, "fullscreenElement", origFsDesc);
      else Reflect.deleteProperty(document, "fullscreenElement");
      if (origExitDesc)
        Object.defineProperty(document, "exitFullscreen", origExitDesc);
      else Reflect.deleteProperty(document, "exitFullscreen");
    }
  });

  it("exits fullscreen if a pending requestFullscreen resolves after slides.enabled flips off", async () => {
    const deck = {
      ...fixtures.artifacts.find((a) => a.id === OWNED),
      format: "slides",
    };
    const versions = (fixtures.versions[OWNED] ?? []).map((v) => ({
      ...v,
      format: "slides",
    }));
    const slide = vi.fn();
    let capturedOnSlideState: ((state: SlideState) => void) | undefined;
    createBridge.mockImplementationOnce(((opts: {
      iframe: HTMLIFrameElement;
      url: string;
      onSlideState?: (state: SlideState) => void;
    }) => {
      loadArtifactFrame(opts.iframe, opts.url);
      capturedOnSlideState = opts.onSlideState;
      return {
        dispose,
        requestThumbnail: vi.fn(),
        setTheme: vi.fn(),
        setArtifact: vi.fn(),
        slide,
        disableSlides: vi.fn(),
      };
    }) as never);

    let fsEl: Element | null = null;
    const exitFullscreen = vi.fn(async () => {
      fsEl = null;
    });
    const origFsDesc = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "fullscreenElement",
    );
    const origExitDesc = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "exitFullscreen",
    );
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => fsEl,
    });
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      value: exitFullscreen,
    });

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: { ...DEFAULT_RUNTIME_FLAGS, "slides.enabled": true },
        }),
      ),
      http.get(`*/api/v1/artifacts/${OWNED}`, () => HttpResponse.json(deck)),
      http.get(`*/api/v1/artifacts/${OWNED}/versions`, () =>
        HttpResponse.json(versions),
      ),
      http.get(
        `*/api/v1/artifacts/${OWNED}/versions/:v/files/${SLIDES_MANIFEST_PATH}`,
        () =>
          HttpResponse.json({
            schemaVersion: 1,
            assets: [],
            slides: [
              { id: "s1", title: "One", text: "First", alt: [] },
              { id: "s2", title: "Two", text: "Second", alt: [] },
            ],
          }),
      ),
    );

    try {
      mount(viewerPath(OWNED));
      const f = await frame();
      await waitFor(() => expect(createBridge).toHaveBeenCalledTimes(1));
      fireEvent.load(f);
      act(() =>
        capturedOnSlideState?.({ index: 0, count: 2, step: 0, steps: 0 }),
      );

      const viewer = document.querySelector<HTMLElement>(".oa-viewer");
      expect(viewer).not.toBeNull();
      if (!viewer) return;

      let resolveFs: (() => void) | undefined;
      viewer.requestFullscreen = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveFs = () => {
              fsEl = viewer;
              resolve();
            };
          }),
      );

      fireEvent.click(await screen.findByRole("button", { name: "Present" }));
      await waitFor(() =>
        expect(viewer).toHaveAttribute("data-presenting", ""),
      );
      expect(fsEl).toBeNull();
      expect(resolveFs).toBeDefined();

      // Flip slides.enabled off while requestFullscreen() is still pending.
      act(() => {
        lastClient.setQueryData<Me>(qk.me, (prev) =>
          prev
            ? {
                ...prev,
                flags: { ...prev.flags, "slides.enabled": false },
              }
            : prev,
        );
      });
      await waitFor(() =>
        expect(viewer).not.toHaveAttribute("data-presenting"),
      );
      expect(exitFullscreen).not.toHaveBeenCalled();

      // Now the deferred requestFullscreen() resolves late.
      await act(async () => {
        resolveFs?.();
        await Promise.resolve();
      });

      await waitFor(() => expect(exitFullscreen).toHaveBeenCalledOnce());
      expect(fsEl).toBeNull();
    } finally {
      if (origFsDesc)
        Object.defineProperty(document, "fullscreenElement", origFsDesc);
      else Reflect.deleteProperty(document, "fullscreenElement");
      if (origExitDesc)
        Object.defineProperty(document, "exitFullscreen", origExitDesc);
      else Reflect.deleteProperty(document, "exitFullscreen");
    }
  });

  it("keeps the suggestion-backed Comments tab reachable at panel width when comments and chat are disabled", async () => {
    const base = fixtures.artifacts.find((a) => a.id === OWNED);
    if (!base) throw new Error("missing fixture");
    const docArtifact = {
      ...base,
      format: "doc" as const,
      comments: false,
      chat: false,
      capabilities: {
        ...base.capabilities,
        comments: false,
      },
    };
    const suggestion: SuggestionItem = {
      suggestionId: "s-panel-1",
      authorId: "commenter-1",
      authorName: "Sam",
      authorKind: "user",
      createdAt: "2026-12-09T04:00:00.000Z",
      kind: "replace",
      deletedText: "Thursday",
      insertedText: "Friday",
      from: 1,
      to: 9,
    };
    docStubState = { initialSuggestions: [suggestion] };

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: {
            ...DEFAULT_RUNTIME_FLAGS,
            "docs.suggesting_and_ask_bar": true,
          },
        }),
      ),
      http.get(`*/api/v1/artifacts/${OWNED}`, () =>
        HttpResponse.json(docArtifact),
      ),
    );

    // Default jsdom matchMedia returns false for both WIDE_QUERY and PHONE_QUERY -> panel surface.
    mount(viewerPath(OWNED));
    await screen.findByTestId("doc-editor-stub");

    // Toolbar exposes the suggestion-backed Comments button (not mislabeled as Chat).
    const commentsBtn = await screen.findByRole("button", {
      name: /^Comments, 1 open$/,
    });
    fireEvent.click(commentsBtn);

    // SidePanel stays on the Comments tab instead of redirecting to Versions.
    const panelCommentsTab = await screen.findByRole("tab", {
      name: "Comments, 1 open",
    });
    expect(panelCommentsTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "Accept" })).toBeInTheDocument();

    // Accept moves the only suggestion into Resolved: Comments tab MUST still stay open
    // (no redirect to Versions) so Show resolved and Undo remain reachable.
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(
      await screen.findByRole("button", { name: "Show resolved (1)" }),
    ).toBeInTheDocument();
    const panelTabList = screen.getByRole("complementary", {
      name: "Side panel",
    });
    const activePanelTab = panelTabList.querySelector(
      '[role="tab"][data-slot="tabs-trigger"][aria-selected="true"]',
    );
    expect(activePanelTab?.textContent).toContain("Comments");
    expect(screen.getByRole("tab", { name: "Versions" })).toHaveAttribute(
      "aria-selected",
      "false",
    );

    // Show resolved reveals the accepted card, and Undo restores the open suggestion.
    fireEvent.click(screen.getByRole("button", { name: "Show resolved (1)" }));
    expect(screen.getByText("Accepted")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(
      await screen.findByRole("button", { name: "Accept" }),
    ).toBeInTheDocument();
  });

  it("keeps the Comments tab selectable alongside Chat at panel width when comments are disabled and doc suggestions exist", async () => {
    const base = fixtures.artifacts.find((a) => a.id === OWNED);
    if (!base) throw new Error("missing fixture");
    const docArtifact = {
      ...base,
      format: "doc" as const,
      comments: false,
      chat: true,
      capabilities: {
        ...base.capabilities,
        comments: false,
      },
    };
    const suggestion: SuggestionItem = {
      suggestionId: "s-panel-chat-1",
      authorId: "commenter-1",
      authorName: "Sam",
      authorKind: "user",
      createdAt: "2026-12-09T04:00:00.000Z",
      kind: "replace",
      deletedText: "Thursday",
      insertedText: "Friday",
      from: 1,
      to: 9,
    };
    docStubState = { initialSuggestions: [suggestion] };

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: {
            ...DEFAULT_RUNTIME_FLAGS,
            "docs.suggesting_and_ask_bar": true,
          },
        }),
      ),
      http.get(`*/api/v1/artifacts/${OWNED}`, () =>
        HttpResponse.json(docArtifact),
      ),
      http.get(`*${R.chat(OWNED)}`, () =>
        HttpResponse.json({
          agent: null,
          answering: false,
          unread: null,
          messages: [],
        }),
      ),
    );

    // Default jsdom matchMedia returns false for WIDE_QUERY and PHONE_QUERY -> panel surface.
    mount(viewerPath(OWNED));
    await screen.findByTestId("doc-editor-stub");

    // Toolbar exposes the suggestion-backed Comments button (not Chat-only).
    const commentsBtn = await screen.findByRole("button", {
      name: /^Comments, 1 open$/,
    });
    fireEvent.click(commentsBtn);

    // SidePanel opens directly on Comments (not forced to Chat), with Chat selectable beside it and no Decisions tab.
    const panelCommentsTab = await screen.findByRole("tab", {
      name: "Comments, 1 open",
    });
    const panelChatTab = screen.getByRole("tab", { name: "Chat" });
    expect(panelCommentsTab).toHaveAttribute("aria-selected", "true");
    expect(panelChatTab).toHaveAttribute("aria-selected", "false");
    expect(screen.queryByRole("tab", { name: /Decisions/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Accept" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument();

    // Switching to Chat and back to Comments works cleanly while the suggestion is active.
    fireEvent.mouseDown(panelChatTab, { button: 0 });
    expect(
      await screen.findByText("No agent is answering."),
    ).toBeInTheDocument();
    expect(panelChatTab).toHaveAttribute("aria-selected", "true");
    fireEvent.mouseDown(panelCommentsTab, { button: 0 });
    expect(
      await screen.findByRole("button", { name: "Accept" }),
    ).toBeInTheDocument();
    expect(panelCommentsTab).toHaveAttribute("aria-selected", "true");

    // Accepting moves the only suggestion into Resolved: Comments tab stays visible and selected
    // alongside Chat so Show resolved and Undo remain reachable.
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(
      await screen.findByRole("button", { name: "Show resolved (1)" }),
    ).toBeInTheDocument();
    const sidePanel = screen.getByRole("complementary", { name: "Side panel" });
    const panelTabList = sidePanel.querySelector<HTMLElement>(
      '[data-slot="tabs-list"]',
    );
    expect(panelTabList).not.toBeNull();
    if (!panelTabList) throw new Error("missing side panel tabs list");
    const resolvedCommentsTab = within(panelTabList).getByRole("tab", {
      name: "Comments",
    });
    expect(resolvedCommentsTab).toHaveAttribute("aria-selected", "true");
    expect(
      within(panelTabList).getByRole("tab", { name: "Chat" }),
    ).toHaveAttribute("aria-selected", "false");

    // Switching to Chat and back to Comments still preserves access to Show resolved and Undo.
    fireEvent.mouseDown(
      within(panelTabList).getByRole("tab", { name: "Chat" }),
      { button: 0 },
    );
    expect(
      await screen.findByText("No agent is answering."),
    ).toBeInTheDocument();
    fireEvent.mouseDown(
      within(panelTabList).getByRole("tab", { name: "Comments" }),
      { button: 0 },
    );
    const showResolvedBtn = await screen.findByRole("button", {
      name: "Show resolved (1)",
    });
    fireEvent.click(showResolvedBtn);
    expect(screen.getByText("Accepted")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(
      await screen.findByRole("button", { name: "Accept" }),
    ).toBeInTheDocument();
  });

  it("keeps CommentsTabs selectable alongside Chat at column width when comments are disabled and doc suggestions exist", async () => {
    const base = fixtures.artifacts.find((a) => a.id === OWNED);
    if (!base) throw new Error("missing fixture");
    const docArtifact = {
      ...base,
      format: "doc" as const,
      comments: false,
      chat: true,
      capabilities: {
        ...base.capabilities,
        comments: false,
      },
    };
    const suggestion: SuggestionItem = {
      suggestionId: "s-col-chat-1",
      authorId: "commenter-1",
      authorName: "Sam",
      authorKind: "user",
      createdAt: "2026-12-09T04:00:00.000Z",
      kind: "replace",
      deletedText: "old",
      insertedText: "new",
      from: 1,
      to: 4,
    };
    docStubState = { initialSuggestions: [suggestion] };

    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn((query: string) => ({
      matches: query === "(min-width: 960px)",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));

    try {
      server.use(
        http.get("*/api/v1/me", () =>
          HttpResponse.json({
            ...fixtures.me,
            flags: {
              ...DEFAULT_RUNTIME_FLAGS,
              "docs.suggesting_and_ask_bar": true,
            },
          }),
        ),
        http.get(`*/api/v1/artifacts/${OWNED}`, () =>
          HttpResponse.json(docArtifact),
        ),
        http.get(`*${R.chat(OWNED)}`, () =>
          HttpResponse.json({
            agent: null,
            answering: false,
            unread: null,
            messages: [],
          }),
        ),
      );

      mount(viewerPath(OWNED));
      await screen.findByTestId("doc-editor-stub");

      const commentsBtn = await screen.findByRole("button", {
        name: /^Comments, 1 open$/,
      });
      fireEvent.click(commentsBtn);

      const column = await screen.findByRole("complementary", {
        name: "Comments",
      });
      const tabsEl = column.querySelector<HTMLElement>("[data-comments-tabs]");
      expect(tabsEl).not.toBeNull();
      if (!tabsEl) throw new Error("missing CommentsTabs");

      const colCommentsTab = within(tabsEl).getByRole("tab", {
        name: /Comments/,
      });
      const colChatTab = within(tabsEl).getByRole("tab", { name: "Chat" });
      expect(colCommentsTab).toHaveAttribute("aria-selected", "true");
      expect(colChatTab).toHaveAttribute("aria-selected", "false");
      expect(
        within(tabsEl).queryByRole("tab", { name: /Decisions/ }),
      ).toBeNull();
      expect(
        within(column).getByRole("button", { name: "Accept" }),
      ).toBeInTheDocument();

      // Switch to Chat and back via CommentsTabs.
      fireEvent.click(colChatTab);
      expect(
        await within(column).findByText("No agent is answering."),
      ).toBeInTheDocument();
      expect(within(tabsEl).getByRole("tab", { name: "Chat" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      fireEvent.click(within(tabsEl).getByRole("tab", { name: /Comments/ }));
      expect(
        await within(column).findByRole("button", { name: "Accept" }),
      ).toBeInTheDocument();

      // Accept -> resolved suggestion keeps Comments tab visible and Undo reachable.
      fireEvent.click(within(column).getByRole("button", { name: "Accept" }));
      fireEvent.click(
        await within(column).findByRole("button", {
          name: "Show resolved (1)",
        }),
      );
      expect(within(column).getByText("Accepted")).toBeInTheDocument();
      expect(
        within(tabsEl).getByRole("tab", { name: /Comments/ }),
      ).toHaveAttribute("aria-selected", "true");
      fireEvent.click(within(column).getByRole("button", { name: "Undo" }));
      expect(
        await within(column).findByRole("button", { name: "Accept" }),
      ).toBeInTheDocument();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});
