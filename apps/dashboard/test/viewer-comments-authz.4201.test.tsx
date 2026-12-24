// #4201: Viewers without comments.read see no Comments button/count/panel/marks
// and fire zero GET /comments or GET /ask-slots requests, while
// Commenters, Editors, and eligible public-page visitors keep full Comments UI.
import type { ArtifactSummary } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canReadComments,
  useCommentsController,
} from "../src/viewer/comments/useComments";
import { installHarness, lastClient, mount, server, wrapper } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

const docMockState = {
  emitSuggestions: false,
  lastSuggestingEnabled: null as boolean | null,
};

vi.mock("../src/viewer/doc/DocEditor", () => ({
  DocEditor: (props: {
    suggestingEnabled?: boolean;
    onSuggestionsChange?: (
      next: {
        suggestionId: string;
        authorId: string;
        authorName: string;
        kind: "insert" | "delete" | "replace";
        insertedText: string;
        deletedText: string;
        createdAt: string;
        from: number;
        to: number;
      }[],
    ) => void;
  }) => {
    docMockState.lastSuggestingEnabled = props.suggestingEnabled ?? null;
    useEffect(() => {
      if (!docMockState.emitSuggestions) return;
      props.onSuggestionsChange?.([
        {
          suggestionId: "sug-1",
          authorId: "u-editor",
          authorName: "Editor",
          kind: "replace",
          insertedText: "new text",
          deletedText: "old text",
          createdAt: "2026-12-09T00:00:00.000Z",
          from: 1,
          to: 5,
        },
      ]);
    }, [props.onSuggestionsChange]);
    return (
      <div
        data-testid="mock-doc-editor"
        data-suggesting-enabled={String(Boolean(props.suggestingEnabled))}
      />
    );
  },
}));

const bridgeCalls = {
  modes: [] as string[],
  setComments: 0,
};

vi.mock("../src/viewer/bridge", async () => {
  const { loadArtifactFrame } = await import("../src/viewer/frame");
  return {
    createBridge: (o: {
      iframe: HTMLIFrameElement;
      url: string;
      onHello: () => void;
    }) => {
      loadArtifactFrame(o.iframe, o.url);
      queueMicrotask(() => o.onHello());
      return {
        dispose: () => {},
        requestThumbnail: () => {},
        setTheme: () => {},
        setArtifact: () => {},
        scrollTo: () => {},
        setCommentsMode: (m: string) => {
          bridgeCalls.modes.push(m);
        },
        setComments: () => {
          bridgeCalls.setComments += 1;
        },
        focusComment: () => {},
        commentOnSelection: () => {},
        clearSelection: () => {},
      };
    },
  };
});

installHarness();

const LANDING = "Cd5fGhJkLm6nPqRs"; // seeded with comments
const foundLanding = fixtures.artifacts.find((a) => a.id === LANDING);
if (!foundLanding) throw new Error("missing landing fixture");
const baseLanding = foundLanding;

beforeEach(() => {
  bridgeCalls.modes.length = 0;
  bridgeCalls.setComments = 0;
  docMockState.emitSuggestions = false;
  docMockState.lastSuggestingEnabled = null;
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches: q === "(min-width: 960px)",
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
});
afterEach(() => vi.restoreAllMocks());

describe("viewer comments UI gating (#4201)", () => {
  it("Guest Viewer sees no Comments button, count, panel, or marks and fires zero comment/ask requests", async () => {
    let commentsCalls = 0;
    let askSlotsCalls = 0;

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role: "guest" },
          auth: { method: "dev", readOnly: true, cap: null, expiresAt: null },
        }),
      ),
      http.get(`*/api/v1/artifacts/${LANDING}`, () =>
        HttpResponse.json({
          ...baseLanding,
          visibility: "team",
          access: "viewer",
          shareRole: "viewer",
          comments: true,
          can: {
            edit: false,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: false,
            readComments: false,
            comment: false,
          },
        }),
      ),
      http.get(`*/api/v1/artifacts/${LANDING}/comments`, () => {
        commentsCalls += 1;
        return new HttpResponse(null, { status: 404 });
      }),
      http.get(`*/api/v1/artifacts/${LANDING}/ask-slots`, () => {
        askSlotsCalls += 1;
        return new HttpResponse(null, { status: 404 });
      }),
    );

    mount(`/a/${LANDING}?panel=open&tab=comments`);

    // Wait for the artifact shell to load (title rendered in toolbar).
    await screen.findAllByRole(
      "heading",
      { name: baseLanding.title },
      { timeout: FIRST_LOAD_MS },
    );
    // Wait for the bridge effect to run.
    await waitFor(() => expect(bridgeCalls.modes.length).toBeGreaterThan(0));

    // No Comments button or count in toolbar.
    expect(screen.queryByRole("button", { name: /^Comments/ })).toBeNull();
    // Under TopNavV2, ?panel=open&tab=comments falls back to the Info tab with no Comments tab.
    const panel = screen.queryByRole("complementary", { name: "Side panel" });
    if (panel) {
      expect(
        within(panel).queryByRole("tab", { name: /^Comments/ }),
      ).toBeNull();
      expect(within(panel).getByRole("tab", { name: "Info" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    }
    expect(screen.queryByRole("tab", { name: /^Comments/ })).toBeNull();
    // Bridge received "off" mode and zero setComments highlight/pin pushes.
    expect(bridgeCalls.modes.every((m) => m === "off")).toBe(true);
    expect(bridgeCalls.setComments).toBe(0);
    // Zero comment/ask-slots network requests fired.
    expect(commentsCalls).toBe(0);
    expect(askSlotsCalls).toBe(0);
  });

  it("Member explicitly shared as Viewer sees no Comments UI and fires zero GET /comments calls", async () => {
    let commentsCalls = 0;

    server.use(
      http.get(`*/api/v1/artifacts/${LANDING}`, () =>
        HttpResponse.json({
          ...baseLanding,
          visibility: "private",
          access: "viewer",
          shareRole: "viewer",
          comments: true,
          can: {
            edit: false,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: false,
            readComments: false,
            comment: false,
          },
        }),
      ),
      http.get(`*/api/v1/artifacts/${LANDING}/comments`, () => {
        commentsCalls += 1;
        return new HttpResponse(null, { status: 404 });
      }),
    );

    mount(`/a/${LANDING}`);
    await screen.findAllByRole(
      "heading",
      { name: baseLanding.title },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() => expect(bridgeCalls.modes.length).toBeGreaterThan(0));

    expect(screen.queryByRole("button", { name: /^Comments/ })).toBeNull();
    expect(bridgeCalls.modes.every((m) => m === "off")).toBe(true);
    expect(bridgeCalls.setComments).toBe(0);
    expect(commentsCalls).toBe(0);
  });

  it("Guest Commenter still sees Comments button, count, and threads", async () => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role: "guest" },
          auth: { method: "dev", readOnly: true, cap: null, expiresAt: null },
        }),
      ),
      http.get(`*/api/v1/artifacts/${LANDING}`, () =>
        HttpResponse.json({
          ...baseLanding,
          visibility: "private",
          access: "viewer",
          shareRole: "commenter",
          comments: true,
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

    mount(`/a/${LANDING}`);
    const btn = await screen.findByRole(
      "button",
      { name: /^Comments/ },
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(btn);
    const col = await screen.findByRole(
      "complementary",
      { name: "Side panel" },
      { timeout: FIRST_LOAD_MS },
    );
    await within(col).findByText("Can we tighten this headline?", undefined, {
      timeout: FIRST_LOAD_MS,
    });
  });

  it("Editor still sees Comments button, count, and threads", async () => {
    server.use(
      http.get(`*/api/v1/artifacts/${LANDING}`, () =>
        HttpResponse.json({
          ...baseLanding,
          visibility: "private",
          access: "editor",
          shareRole: "editor",
          comments: true,
          can: {
            edit: true,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: true,
            readComments: true,
            comment: true,
          },
        }),
      ),
    );

    mount(`/a/${LANDING}`);
    const btn = await screen.findByRole(
      "button",
      { name: /^Comments/ },
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(btn);
    const col = await screen.findByRole(
      "complementary",
      { name: "Side panel" },
      { timeout: FIRST_LOAD_MS },
    );
    await within(col).findByText("Can we tighten this headline?", undefined, {
      timeout: FIRST_LOAD_MS,
    });
  });

  it("older server without can.readComments fails closed for pure Viewer and stays open for Commenter/Editor/public (#4201)", async () => {
    const pureViewerOlder = {
      ...baseLanding,
      visibility: "private" as const,
      access: "viewer" as const,
      shareRole: "viewer" as const,
      comments: true,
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
    };
    expect(canReadComments(pureViewerOlder)).toBe(false);
    expect(
      canReadComments({
        ...pureViewerOlder,
        can: { ...pureViewerOlder.can, comment: true },
      }),
    ).toBe(true);
    expect(
      canReadComments({
        ...pureViewerOlder,
        can: { ...pureViewerOlder.can, edit: true },
      }),
    ).toBe(true);
    expect(
      canReadComments({
        ...pureViewerOlder,
        visibility: "public",
        comments: true,
      }),
    ).toBe(true);
    expect(
      canReadComments({
        ...pureViewerOlder,
        visibility: "public",
        comments: false,
      }),
    ).toBe(false);
    // Payloads omitting `can` (older servers / pre-spaces): owner/manager/editor
    // keep access matching policy.ts, while Viewers still fail closed.
    const { can: _omitCan, ...withoutCan } = pureViewerOlder;
    expect(canReadComments({ ...withoutCan, access: "viewer" })).toBe(false);
    expect(
      canReadComments({
        ...withoutCan,
        access: "viewer",
        visibility: "team",
      }),
    ).toBe(false);
    expect(canReadComments({ ...withoutCan, access: "owner" })).toBe(true);
    expect(canReadComments({ ...withoutCan, access: "manager" })).toBe(true);
    expect(canReadComments({ ...withoutCan, access: "editor" })).toBe(true);
    // Explicit server can.readComments: false always wins over fallback fields.
    expect(
      canReadComments({
        ...pureViewerOlder,
        access: "owner",
        visibility: "public",
        comments: true,
        can: { ...pureViewerOlder.can, readComments: false, edit: true },
      }),
    ).toBe(false);

    let commentsCalls = 0;
    server.use(
      http.get(`*/api/v1/artifacts/${LANDING}`, () =>
        HttpResponse.json(pureViewerOlder),
      ),
      http.get(`*/api/v1/artifacts/${LANDING}/comments`, () => {
        commentsCalls += 1;
        return new HttpResponse(null, { status: 404 });
      }),
    );

    mount(`/a/${LANDING}`);
    await screen.findAllByRole(
      "heading",
      { name: baseLanding.title },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() => expect(bridgeCalls.modes.length).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: /^Comments/ })).toBeNull();
    expect(commentsCalls).toBe(0);
  });

  it("suppresses doc Suggestions toolbar count, panel, and suggesting mode when can.readComments is false (#4201)", async () => {
    docMockState.emitSuggestions = true;

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: { ...fixtures.me.flags, "docs.suggesting": true },
        }),
      ),
      http.get(`*/api/v1/artifacts/${LANDING}`, () =>
        HttpResponse.json({
          ...baseLanding,
          format: "doc",
          visibility: "private",
          access: "viewer",
          shareRole: "viewer",
          comments: true,
          can: {
            edit: false,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: false,
            readComments: false,
            comment: false,
          },
        }),
      ),
    );

    mount(`/a/${LANDING}?panel=open&tab=comments`);
    await screen.findAllByRole(
      "heading",
      { name: baseLanding.title },
      { timeout: FIRST_LOAD_MS },
    );
    const editor = await screen.findByTestId("mock-doc-editor", undefined, {
      timeout: FIRST_LOAD_MS,
    });
    expect(editor.getAttribute("data-suggesting-enabled")).toBe("false");
    expect(screen.queryByRole("button", { name: /^Comments/ })).toBeNull();
    // Under TopNavV2, ?panel=open&tab=comments falls back to the Info tab with no Comments tab.
    const panel = screen.queryByRole("complementary", { name: "Side panel" });
    if (panel) {
      expect(
        within(panel).queryByRole("tab", { name: /^Comments/ }),
      ).toBeNull();
      expect(within(panel).getByRole("tab", { name: "Info" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    }
    expect(screen.queryByRole("tab", { name: /^Comments/ })).toBeNull();
  });

  it("live downgrade from Commenter to Viewer clears stale cached threads/counts and hides Comments UI immediately (#4201)", async () => {
    let downgraded = false;

    server.use(
      http.get(`*/api/v1/artifacts/${LANDING}`, () =>
        HttpResponse.json({
          ...baseLanding,
          visibility: "private",
          access: "viewer",
          shareRole: downgraded ? "viewer" : "commenter",
          comments: true,
          can: {
            edit: false,
            share: false,
            setVisibility: false,
            delete: false,
            transfer: false,
            move: false,
            dataWrite: false,
            readComments: !downgraded,
            comment: !downgraded,
          },
        }),
      ),
    );

    mount(`/a/${LANDING}`);
    const btn = await screen.findByRole(
      "button",
      { name: /^Comments/ },
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(btn);
    const col = await screen.findByRole(
      "complementary",
      { name: "Side panel" },
      { timeout: FIRST_LOAD_MS },
    );
    await within(col).findByText("Can we tighten this headline?", undefined, {
      timeout: FIRST_LOAD_MS,
    });

    // Live downgrade: refetch artifact summary while threads remain in TanStack Query cache.
    downgraded = true;
    await lastClient.invalidateQueries({ queryKey: ["artifact", LANDING] });

    await waitFor(
      () => {
        expect(screen.queryByRole("button", { name: /^Comments/ })).toBeNull();
        expect(screen.queryByRole("tab", { name: /^Comments/ })).toBeNull();
        expect(screen.queryByText("Can we tighten this headline?")).toBeNull();
      },
      { timeout: FIRST_LOAD_MS },
    );
    // Bridge was switched back to "off".
    expect(bridgeCalls.modes.at(-1)).toBe("off");

    // Direct controller check: even with cached thread query data present in
    // TanStack Query, flipping can.readComments to false returns empty threads & zero counts.
    const commenterCan = {
      edit: false,
      share: false,
      setVisibility: false,
      delete: false,
      transfer: false,
      move: false,
      dataWrite: false,
      readComments: true,
      comment: true,
    };
    const commenterArtifact: ArtifactSummary = {
      ...baseLanding,
      visibility: "private",
      access: "viewer",
      shareRole: "commenter",
      comments: true,
      can: commenterCan,
    };
    const viewerArtifact: ArtifactSummary = {
      ...commenterArtifact,
      shareRole: "viewer",
      can: {
        ...commenterCan,
        readComments: false,
        comment: false,
      },
    };
    const { result, rerender } = renderHook(
      ({ artifact }) =>
        useCommentsController({
          artifact,
          version: artifact.currentVersion,
          pinned: false,
          authed: true,
          getBridge: () => null,
          openSurface: () => {},
        }),
      {
        initialProps: { artifact: commenterArtifact },
        wrapper,
      },
    );
    await waitFor(
      () => expect(result.current.threads.length).toBeGreaterThan(0),
      { timeout: FIRST_LOAD_MS },
    );
    expect(result.current.open).toBeGreaterThan(0);

    rerender({ artifact: viewerArtifact });
    expect(result.current.enabled).toBe(false);
    expect(result.current.threads).toEqual([]);
    expect(result.current.open).toBe(0);
    expect(result.current.listedOpen).toBe(0);
    expect(result.current.decisions).toEqual([]);
  });
});
