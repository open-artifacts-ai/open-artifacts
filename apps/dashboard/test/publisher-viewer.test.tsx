// #2610 part 1, the agreed contract (item 2): guests and signed-out viewers
// get no agent anywhere (no lastAgent, and agent: null on every version). The
// title bar, its sheet and the Versions panel then show the person only.
import { R, viewerPath } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, within } from "@testing-library/react";
import { getResponse, HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { events, installHarness, mount, server } from "./harness";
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

const DRAFT = (
  fixtures.artifacts.find((a) => a.title === "Shared draft") as { id: string }
).id; // Bob's agent published it

/** As the server answers a guest: the role, and no agent anywhere. */
const asGuestWithoutAgent = (canEdit = false) => {
  const base = createHandlers({ events });
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        user: { ...fixtures.me.user, role: "guest" },
      }),
    ),
    http.get(`*${R.artifact(DRAFT)}`, async ({ request }) => {
      const res = await getResponse(base, request);
      if (!res?.ok) return res;
      const a = (await res.json()) as {
        can?: Record<string, boolean>;
        myRole?: string;
      };
      return HttpResponse.json({
        ...a,
        myRole: canEdit ? "editor" : "viewer",
        can: { ...a.can, edit: canEdit },
        lastAgent: null,
      });
    }),
    http.get("*/api/v1/artifacts/:id/versions", async ({ request }) => {
      const res = await getResponse(base, request);
      if (!res?.ok) return res;
      const list = (await res.json()) as object[];
      return HttpResponse.json(list.map((v) => ({ ...v, agent: null })));
    }),
  );
};

describe("a guest, with the agent absent from the response", () => {
  it("the title bar and desktop card name the person only, with no access part or Versions", async () => {
    asGuestWithoutAgent();
    mount(viewerPath(DRAFT));
    const picture = await screen.findByRole(
      "button",
      { name: /^Published by Bob Builder, / },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-publisher]")).not.toHaveTextContent(
      "Claude Code",
    );
    fireEvent.click(picture);
    const heading = await screen.findByText("Bob Builder", {
      selector: "[data-published-by]",
    });
    const card = heading.closest("[data-publisher-sheet]") as HTMLElement;
    expect(card).toHaveAttribute("data-publisher-mode", "desktop");
    expect(card).not.toHaveTextContent(/agent|Claude Code/);
    expect(card).not.toHaveTextContent("Only people you add");
    expect(card).toHaveTextContent(/Published version 1 · /);
    expect(card).toHaveTextContent(/First published by Bob Builder · /);
    // A guest can't open Versions: no way in from the card.
    expect(
      screen.queryByRole("button", { name: "See all versions" }),
    ).toBeNull();
  });

  it("a self-hosted guest editor can open Versions from the publisher card (#5619)", async () => {
    asGuestWithoutAgent(true);
    mount(viewerPath(DRAFT));
    const picture = await screen.findByRole(
      "button",
      { name: /^Published by Bob Builder, / },
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(picture);
    const heading = await screen.findByText("Bob Builder", {
      selector: "[data-published-by]",
    });
    const card = heading.closest("[data-publisher-sheet]") as HTMLElement;
    expect(
      within(card).getByRole("button", { name: "See all versions" }),
    ).toBeInTheDocument();
  });

  it("the Versions panel's rows name the person only", async () => {
    asGuestWithoutAgent();
    mount(`${viewerPath(DRAFT)}?panel=open&tab=versions`);
    const list = await screen.findByRole(
      "list",
      { name: "Versions" },
      { timeout: FIRST_LOAD_MS },
    );
    const row = within(list).getAllByRole("button")[0] as HTMLElement;
    expect(row).toHaveTextContent("Bob Builder");
    expect(row).not.toHaveTextContent("Claude Code");
    expect(row.querySelector('[data-avatar="agent"]')).toBeNull();
  });
});

describe("a member, where the server sends the agent", () => {
  it("desktop opens the v4 card (no access part, with First published by and See all versions)", async () => {
    mount(viewerPath(DRAFT));
    const picture = await screen.findByRole(
      "button",
      { name: /^Published by Claude Code, Bob's agent, / },
      { timeout: FIRST_LOAD_MS },
    );
    fireEvent.click(picture);
    const card = (
      await screen.findByRole("button", { name: "See all versions" })
    ).closest("[data-publisher-sheet]") as HTMLElement;
    expect(card).toHaveAttribute("data-publisher-mode", "desktop");
    expect(card.querySelector("[data-published-by]")).toHaveTextContent(
      "Claude Code",
    );
    expect(card).toHaveTextContent("Bob Builder's agent");
    expect(card).toHaveTextContent(/Published version 1 · /);
    expect(card).toHaveTextContent(/First published by Bob Builder · /);
    expect(card).not.toHaveTextContent("Only people you add");
  });

  it("a linked agent shows its own animal picture and product on the desktop card", async () => {
    const base = createHandlers({ events });
    server.use(
      http.get("*/api/v1/artifacts/:id/versions", async ({ request }) => {
        const res = await getResponse(base, request);
        if (!res?.ok) return res;
        const list = (await res.json()) as object[];
        return HttpResponse.json(
          list.map((v) => ({
            ...v,
            agent: {
              name: "OA Design",
              version: null,
              linked: true,
              product: "Claude Code",
              animal: { id: "fox", color: 1 },
            },
          })),
        );
      }),
    );
    mount(viewerPath(DRAFT));
    const picture = await screen.findByRole(
      "button",
      { name: /^Published by OA Design, Bob's agent, / },
      { timeout: FIRST_LOAD_MS },
    );
    expect(
      document.querySelector(
        '[data-publisher] [data-avatar="agent"][data-linked="true"][data-animal="fox"]',
      ),
    ).not.toBeNull();
    fireEvent.click(picture);
    const heading = await screen.findByText("OA Design", {
      selector: "[data-published-by]",
    });
    const card = heading.closest("[data-publisher-sheet]") as HTMLElement;
    expect(card).toHaveTextContent("Bob Builder's agent · Claude Code");
    expect(
      card.querySelector(
        '[data-avatar="agent"][data-linked="true"][data-animal="fox"]',
      ),
    ).not.toBeNull();
  });

  it("phone keeps the combined access-plus-publisher sheet", async () => {
    const orig = window.matchMedia;
    window.matchMedia = vi.fn((q: string) => ({
      matches: q === "(max-width: 600px)" || q === "(width < 960px)",
      media: q,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    try {
      mount(viewerPath(DRAFT));
      const picture = await screen.findByRole(
        "button",
        { name: /^Published by Claude Code, Bob's agent, / },
        { timeout: FIRST_LOAD_MS },
      );
      fireEvent.click(picture);
      const heading = await screen.findByText("Published by Claude Code", {
        selector: "[data-published-by]",
      });
      const sheet = heading.closest("[data-publisher-sheet]") as HTMLElement;
      expect(sheet).toHaveAttribute("data-publisher-mode", "phone");
      expect(sheet).toHaveTextContent("Only people you add can open it.");
      expect(sheet).toHaveTextContent(/Bob Builder's agent · .* · version 1/);
      expect(
        within(sheet).getByRole("button", { name: "See all versions" }),
      ).toBeInTheDocument();
    } finally {
      window.matchMedia = orig;
    }
  });

  it("own linked agent shows its session/role name + 'your agent' in TitleBar, desktop card, and Versions panel (#3527)", async () => {
    const owned = (
      fixtures.artifacts.find((a) => a.title === "Landing page") as {
        id: string;
      }
    ).id;
    const base = createHandlers({ events });
    server.use(
      http.get("*/api/v1/artifacts/:id/versions", async ({ request }) => {
        const res = await getResponse(base, request);
        if (!res?.ok) return res;
        const list = (await res.json()) as object[];
        return HttpResponse.json(
          list.map((v) => ({
            ...v,
            createdBy: {
              id: fixtures.me.user.id,
              email: fixtures.me.user.email,
              name: fixtures.me.user.name,
            },
            agent: {
              name: "Kerberos",
              version: "2.1.0",
              linked: true,
              product: "Claude Code",
              animal: { id: "fox", color: 3 },
            },
          })),
        );
      }),
    );
    mount(`${viewerPath(owned)}?panel=open&tab=versions`);
    const picture = await screen.findByRole(
      "button",
      { name: /^Published by Kerberos, your agent, / },
      { timeout: FIRST_LOAD_MS },
    );
    const bar = document.querySelector("[data-publisher]") as HTMLElement;
    expect(bar).toHaveTextContent("Kerberos");
    expect(bar).toHaveTextContent("your agent");
    expect(
      bar.querySelector(
        '[data-avatar="agent"][data-linked="true"][data-animal="fox"]',
      ),
    ).not.toBeNull();

    // Desktop card: heading is "Kerberos", sub is "Your agent · Claude Code".
    fireEvent.click(picture);
    const heading = await screen.findByText("Kerberos", {
      selector: "[data-published-by]",
    });
    const card = heading.closest("[data-publisher-sheet]") as HTMLElement;
    expect(card).toHaveTextContent("Your agent · Claude Code");

    // Versions panel row shows "Kerberos" with its animal tile.
    const versionsList = await screen.findByRole("list", { name: "Versions" });
    const row = within(versionsList).getAllByRole("button")[0] as HTMLElement;
    expect(row).toHaveTextContent("Kerberos");
    expect(
      row.querySelector(
        '[data-avatar="agent"][data-linked="true"][data-animal="fox"]',
      ),
    ).not.toBeNull();
  });
});
