// #2860: Mute where the noise is: a page's ⋯ menu in the viewer, and the asking
// agent on a For you ask card. #2921: your own agent in a thread's agents list,
// and a connection's ⋯ menu in Settings. A mute stops push only.
import {
  type CommentThread,
  type Me,
  R,
  type ThreadAgent,
  viewerPath,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { ThreadParticipants } from "../src/viewer/comments/threadParticipants";
import {
  calls,
  events,
  installHarness,
  lastClient,
  mount,
  server,
} from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

vi.mock("../src/viewer/bridge", () => ({
  createBridge: () => ({
    dispose: vi.fn(),
    requestThumbnail: vi.fn(),
    setTheme: vi.fn(),
    setArtifact: vi.fn(),
  }),
}));

installHarness();

// The title bar measures itself; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const OWNED = (
  fixtures.artifacts.find((a) => a.title === "Landing page") as {
    id: string;
  }
).id;
const forYou = (...first: Parameters<typeof server.use>) =>
  server.use(...first, ...createHandlers({ events, forYou: "mixed" }));

const openMenu = async () => {
  fireEvent.keyDown(
    await screen.findByRole(
      "button",
      { name: "More actions" },
      { timeout: FIRST_LOAD_MS },
    ),
    { key: "Enter" },
  );
  return screen.findByRole("menu");
};

describe("Mute in the viewer's page menu", () => {
  it("mutes the page, says so with Undo, and the item turns into Muted · Unmute", async () => {
    const posts = calls("POST");
    forYou();
    mount(viewerPath(OWNED));
    const menu = await openMenu();
    fireEvent.click(
      await within(menu).findByRole("menuitem", { name: "Mute" }),
    );
    await waitFor(() =>
      expect(posts.find((c) => c.path === R.meInboxMutes)?.body).toEqual({
        kind: "page",
        id: OWNED,
      }),
    );
    expect(
      await screen.findByText(
        /Muted "Landing page"\. Its asks still show in For you\./,
      ),
    ).toBeInTheDocument();
    const again = await openMenu();
    expect(
      await within(again).findByRole("menuitem", { name: "Muted · Unmute" }),
    ).toBeInTheDocument();
  });

  it("Unmute removes the mute", async () => {
    const dels = calls("DELETE");
    forYou();
    mount(viewerPath(OWNED));
    let menu = await openMenu();
    fireEvent.click(
      await within(menu).findByRole("menuitem", { name: "Mute" }),
    );
    await screen.findByText(/Muted "Landing page"/);
    menu = await openMenu();
    fireEvent.click(
      await within(menu).findByRole("menuitem", { name: "Muted · Unmute" }),
    );
    await waitFor(() =>
      expect(dels.some((c) => c.path === R.meInboxMute("page", OWNED))).toBe(
        true,
      ),
    );
    expect(
      await screen.findByText("Unmuted Landing page."),
    ).toBeInTheDocument();
  });

  it("a refused mute says why in plain words", async () => {
    forYou(
      http.post(`*${R.meInboxMutes}`, () =>
        HttpResponse.json(
          { error: { code: "mutes_full", message: "x" } },
          { status: 400 },
        ),
      ),
    );
    mount(viewerPath(OWNED));
    const menu = await openMenu();
    fireEvent.click(
      await within(menu).findByRole("menuitem", { name: "Mute" }),
    );
    expect(
      await screen.findByText(/You've muted as many as we allow \(200\)\./),
    ).toBeInTheDocument();
  });

  it("is absent on a server without For you", async () => {
    mount(viewerPath(OWNED));
    const menu = await openMenu();
    await within(menu).findByRole("menuitem", { name: "Copy link" });
    expect(within(menu).queryByRole("menuitem", { name: "Mute" })).toBeNull();
  });
});

describe("Mute the asking agent on a For you ask card", () => {
  it("offers Mute <agent> and posts kind agent with its key", async () => {
    const posts = calls("POST");
    forYou();
    mount("/");
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: /^For you/ },
        { timeout: FIRST_LOAD_MS },
      ),
    );
    const panel = await screen.findByRole("dialog", { name: "For you" });
    fireEvent.click(
      await within(panel).findByRole("button", {
        name: "Ship the landing with the waitlist?",
      }),
    );
    fireEvent.click(
      await within(panel).findByRole("button", { name: "Mute OA Manager" }),
    );
    await waitFor(() =>
      expect(posts.find((c) => c.path === R.meInboxMutes)?.body).toEqual({
        kind: "agent",
        id: "agent:manager",
      }),
    );
    expect(
      await within(panel).findByRole("button", { name: "Muted · Unmute" }),
    ).toBeInTheDocument();
  });
});

describe("#2921 Mute a connection in Settings", () => {
  const NAME = "Example MCP client";
  const GRANT = fixtures.oauthClients[0]?.grantId ?? "";
  const openRowMenu = async () => {
    fireEvent.pointerDown(
      await screen.findByRole(
        "button",
        { name: `More for ${NAME}` },
        { timeout: FIRST_LOAD_MS },
      ),
      { button: 0, pointerType: "mouse" },
    );
    return screen.findByRole("menu");
  };

  it("mutes by grant, says so with Undo, then offers Muted · Unmute by g:<grantId>", async () => {
    const posts = calls("POST");
    const dels = calls("DELETE");
    forYou();
    mount("/settings/connections");
    let menu = await openRowMenu();
    fireEvent.click(
      await within(menu).findByRole("menuitem", { name: "Mute" }),
    );
    await waitFor(() =>
      expect(posts.find((c) => c.path === R.meInboxMutes)?.body).toEqual({
        kind: "agent",
        grantId: GRANT,
      }),
    );
    expect(
      await screen.findByText(
        `Muted ${NAME}. Its asks to you still show in For you.`,
      ),
    ).toBeInTheDocument();
    menu = await openRowMenu();
    fireEvent.click(
      await within(menu).findByRole("menuitem", { name: "Muted · Unmute" }),
    );
    await waitFor(() =>
      expect(
        dels.some((c) => c.path === R.meInboxMute("agent", `g:${GRANT}`)),
      ).toBe(true),
    );
  });

  it("is absent on a server without For you", async () => {
    mount("/settings/connections");
    const menu = await openRowMenu();
    await within(menu).findByRole("menuitem", { name: "Revoke…" });
    expect(within(menu).queryByRole("menuitem", { name: "Mute" })).toBeNull();
  });
});

describe("#2921 Mute your own agent in a thread's agents list", () => {
  const agent = (name: string, canMute: boolean): ThreadAgent => ({
    key: `agent:${name.toLowerCase()}`,
    name,
    canRemove: true,
    ...(canMute ? { canMute: true as const } : {}),
  });
  const thread = (agents: ThreadAgent[]) =>
    ({
      id: "t1",
      comments: [{ id: "c1", author: { kind: "user", name: "Leo" } }],
      agents,
    }) as unknown as CommentThread;
  /** The app's client, once /me says the server has For you. */
  const withForYou = async () => {
    forYou();
    mount("/");
    await waitFor(
      () => expect(lastClient.getQueryData<Me>(qk.me)?.inbox).toBeDefined(),
      { timeout: FIRST_LOAD_MS },
    );
    return lastClient;
  };

  it("offers Mute on canMute agents only, and posts the thread and key", async () => {
    const posts = calls("POST");
    const client = await withForYou();
    const { container } = render(
      <QueryClientProvider client={client}>
        <ThreadParticipants
          t={thread([agent("Claude", true), agent("Codex", false)])}
          api={{ artifactId: OWNED, guest: false, canComment: true } as never}
        />
      </QueryClientProvider>,
    );
    fireEvent.focus(
      container.querySelector("[data-participants-trigger]") as HTMLElement,
    );
    const mute = await within(container).findByRole("button", {
      name: "Mute Claude in browser notifications",
    });
    expect(
      container.querySelector('[data-agent-mute="agent:codex"]'),
    ).toBeNull();
    fireEvent.click(mute);
    await waitFor(() =>
      expect(posts.find((c) => c.path === R.meInboxMutes)?.body).toEqual({
        kind: "agent",
        artifactId: OWNED,
        threadId: "t1",
        agentKey: "agent:claude",
      }),
    );
    expect(
      await screen.findByText(
        "Muted Claude. Its asks to you still show in For you.",
      ),
    ).toBeInTheDocument();
    // The answer's id is what the button now unmutes.
    expect(
      await within(container).findByRole("button", {
        name: "Unmute Claude in browser notifications",
      }),
    ).toBeInTheDocument();
  });
});
