// #4201: Viewers without comments.read see no Comments button/count/panel/marks
// and fire zero GET /comments, GET /chat, or GET /ask-slots requests, while
// Commenters, Editors, and eligible public-page visitors keep full Comments UI.
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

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
  it("Guest Viewer sees no Comments button, count, panel, or marks and fires zero comment/chat/ask requests", async () => {
    let commentsCalls = 0;
    let chatCalls = 0;
    let askSlotsCalls = 0;

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role: "guest" },
          auth: { ...fixtures.me.auth, readOnly: true },
        }),
      ),
      http.get(`*/api/v1/artifacts/${LANDING}`, () =>
        HttpResponse.json({
          ...baseLanding,
          visibility: "team",
          access: "viewer",
          shareRole: "viewer",
          comments: true,
          chat: true,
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
            chat: false,
          },
        }),
      ),
      http.get(`*/api/v1/artifacts/${LANDING}/comments`, () => {
        commentsCalls += 1;
        return new HttpResponse(null, { status: 404 });
      }),
      http.get(`*/api/v1/artifacts/${LANDING}/chat`, () => {
        chatCalls += 1;
        return new HttpResponse(null, { status: 404 });
      }),
      http.get(`*/api/v1/artifacts/${LANDING}/ask-slots`, () => {
        askSlotsCalls += 1;
        return new HttpResponse(null, { status: 404 });
      }),
    );

    mount(`/a/${LANDING}?panel=open&tab=comments`);

    // Wait for the artifact shell to load (title rendered in toolbar).
    await screen.findByRole(
      "heading",
      { name: baseLanding.title },
      { timeout: FIRST_LOAD_MS },
    );
    // Wait for the bridge effect to run.
    await waitFor(() => expect(bridgeCalls.modes.length).toBeGreaterThan(0));

    // No Comments button or count in toolbar.
    expect(screen.queryByRole("button", { name: /^Comments/ })).toBeNull();
    // No Comments column or Comments tab in the side panel.
    expect(
      screen.queryByRole("complementary", { name: "Comments" }),
    ).toBeNull();
    expect(screen.queryByRole("tab", { name: /^Comments/ })).toBeNull();
    // Bridge received "off" mode and zero setComments highlight/pin pushes.
    expect(bridgeCalls.modes.every((m) => m === "off")).toBe(true);
    expect(bridgeCalls.setComments).toBe(0);
    // Zero comment/chat/ask-slots network requests fired.
    expect(commentsCalls).toBe(0);
    expect(chatCalls).toBe(0);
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
          chat: true,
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
            chat: false,
          },
        }),
      ),
      http.get(`*/api/v1/artifacts/${LANDING}/comments`, () => {
        commentsCalls += 1;
        return new HttpResponse(null, { status: 404 });
      }),
    );

    mount(`/a/${LANDING}`);
    await screen.findByRole(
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
          auth: { ...fixtures.me.auth, readOnly: true },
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
            chat: false,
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
      { name: "Comments" },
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
            chat: true,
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
      { name: "Comments" },
      { timeout: FIRST_LOAD_MS },
    );
    await within(col).findByText("Can we tighten this headline?", undefined, {
      timeout: FIRST_LOAD_MS,
    });
  });
});
