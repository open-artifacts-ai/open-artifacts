import {
  DEFAULT_RUNTIME_FLAGS,
  R,
  VIEWER_TOP_NAV_V2_FLAG,
  viewerPath,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const FIRST_ARTIFACT = fixtures.artifacts.find(
  (a) => a.title === "Landing page",
);
if (!FIRST_ARTIFACT) throw new Error("Missing Landing page artifact fixture");
const OWNED = FIRST_ARTIFACT.id;
const TITLE = FIRST_ARTIFACT.title;

function mockFlags(on: boolean, shareV2 = false) {
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          "folders.enabled": true,
          "share.panel_v2": shareV2,
          [VIEWER_TOP_NAV_V2_FLAG]: on,
        },
      }),
    ),
  );
}

function mockAskThread() {
  const askThread = {
    id: "thr-ask-4439",
    anchor: { kind: "note" as const },
    version: 1,
    status: "open" as const,
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-12-10T01:00:00.000Z",
    comments: [
      {
        id: "cmt-ask-4439",
        body: "Ready to ship?",
        author: {
          kind: "agent" as const,
          id: "ag",
          name: "Builder",
          me: false,
        },
        createdAt: "2026-12-10T01:00:00.000Z",
        editedAt: null,
        typed: false,
        can: { edit: false, delete: false },
        ask: {
          question: "Ready to ship?",
          options: [
            { id: "a", label: "Yes" },
            { id: "b", label: "Hold" },
          ],
          to: [
            {
              kind: "user" as const,
              id: fixtures.me.user.id,
              name: fixtures.me.displayName ?? "Leo",
              me: true,
            },
          ],
          closed: false,
        },
      },
    ],
  };
  server.use(
    http.get(`*${R.comments(OWNED)}`, () =>
      HttpResponse.json({ threads: [askThread], open: 1, truncated: false }),
    ),
  );
}

function desktopViewport() {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches: q === "(min-width: 960px)",
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

async function waitForSelector(selector: string): Promise<HTMLElement> {
  return waitFor(
    () => {
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) throw new Error(`Missing ${selector}`);
      return el;
    },
    { timeout: FIRST_LOAD_MS },
  );
}

describe("Viewer 2-Bar Top Nav (#4439) and Single-Placement Ask Pill (#4066)", () => {
  beforeEach(() => desktopViewport());
  afterEach(() => vi.restoreAllMocks());

  it("fails closed when viewer.top_nav_v2 is false: renders legacy TitleBar and Crumbs", async () => {
    mockFlags(false);
    mount(viewerPath(OWNED));
    await screen.findByRole(
      "heading",
      { name: TITLE },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelector("[data-topnav-bar1]")).toBeNull();
    expect(document.querySelector("[data-topnav-bar2]")).toBeNull();
    expect(document.querySelector(".oa-vt")).not.toBeNull();
  });

  it("renders Split A 2-bar layout when viewer.top_nav_v2 is true (Bar 1 nav/mode, Bar 2 identity/collab)", async () => {
    mockFlags(true);
    server.use(
      http.get(`*${R.artifact(OWNED)}`, () =>
        HttpResponse.json({
          ...FIRST_ARTIFACT,
          folder: { id: "f-leaf", name: "Q4 Specs", parentId: "f-root" },
          folderBreadcrumb: [
            { id: "f-root", name: "Engineering", parentId: null },
          ],
        }),
      ),
    );
    mount(viewerPath(OWNED));

    const bar1 = await waitForSelector("[data-topnav-bar1]");
    const bar2 = await waitForSelector("[data-topnav-bar2]");

    // Bar 1: nested folder breadcrumbs left (no duplicate title), navigation only.
    expect(within(bar1).getByText("Open Artifacts")).toBeInTheDocument();
    expect(within(bar1).getByText("Library")).toBeInTheDocument();
    expect(within(bar1).getByText("Engineering")).toBeInTheDocument();
    expect(within(bar1).getByText("Q4 Specs")).toBeInTheDocument();
    expect(within(bar1).queryByText(TITLE)).toBeNull();
    expect(bar1.querySelector("[data-versions-chip]")).toBeNull();
    expect(
      within(bar2).getByRole("link", { name: "Open full screen" }),
    ).toBeInTheDocument();

    // Bar 2: title + version chip in right actions + Share + Comments + More.
    expect(
      within(bar2).getByRole("heading", { name: TITLE }),
    ).toBeInTheDocument();
    expect(
      within(bar2).getByRole("button", { name: "Share" }),
    ).toBeInTheDocument();
    expect(
      within(bar2).getByRole("button", { name: "More actions" }),
    ).toBeInTheDocument();
    const versionChip = bar2.querySelector(
      "[data-topnav-actions] [data-versions-chip]",
    );
    expect(versionChip).not.toBeNull();
    expect(versionChip).toHaveTextContent(`v${FIRST_ARTIFACT.currentVersion}`);
  });

  it.each([true, false])(
    "compact Share (v2=%s) resolves only an exact active @handle to email",
    async (v2) => {
      mockFlags(true, v2);
      server.use(
        http.get(`*${R.members}`, () =>
          HttpResponse.json(
            fixtures.members.map((m) => ({
              ...m,
              handle: m.role === "member" ? "bob-builder" : null,
            })),
          ),
        ),
      );
      mount(viewerPath(OWNED));
      fireEvent.click(
        await screen.findByRole(
          "button",
          { name: "Share" },
          { timeout: FIRST_LOAD_MS },
        ),
      );
      const input = await screen.findByRole("textbox", {
        name: "Email or @handle",
      });
      const invite = screen.getByRole("button", { name: "Invite" });
      fireEvent.change(input, { target: { value: "@bob" } });
      fireEvent.click(invite);
      expect(await screen.findByText(/exact @handle/)).toBeVisible();
      fireEvent.change(input, { target: { value: "@Bob-Builder" } });
      fireEvent.click(invite);
      expect(
        await screen.findByText(/Shared with bob@example.com/),
      ).toBeVisible();
    },
  );

  it("the v9 ask shortcut stays in Bar 2 and selects Asks even from Resolved", async () => {
    mockFlags(true);
    mockAskThread();
    mount(viewerPath(OWNED));

    const bar2 = await waitForSelector("[data-topnav-bar2]");

    // Initially Comments shelf is closed -> single pill appears in Bar 2.
    const barPill = await within(bar2).findByRole(
      "button",
      { name: "1 ask for you" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelectorAll("[data-asks-for-you]")).toHaveLength(1);

    fireEvent.click(barPill);
    const col = await screen.findByRole("complementary", {
      name: "Side panel",
    });
    const filter = await within(col).findByRole("button", { name: "Asks (1)" });
    expect(within(col).getAllByRole("tablist")).toHaveLength(1);
    expect(within(col).queryByRole("tab", { name: "Decisions" })).toBeNull();
    expect(filter).toHaveAttribute("aria-pressed", "true");
    expect(barPill).toBeVisible();
    fireEvent.click(within(col).getByRole("button", { name: /^Resolved/ }));
    expect(filter).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(barPill);
    await waitFor(() => expect(filter).toHaveAttribute("aria-pressed", "true"));
    expect(document.querySelectorAll("[data-asks-for-you]")).toHaveLength(1);

    fireEvent.click(within(bar2).getByRole("button", { name: /^Comments/ }));
    await within(bar2).findByRole("button", { name: "1 ask for you" });
    expect(document.querySelectorAll("[data-asks-for-you]")).toHaveLength(1);
  });

  it("guest sees zero Library breadcrumbs when viewer.top_nav_v2 is true", async () => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role: "guest" },
          flags: {
            ...DEFAULT_RUNTIME_FLAGS,
            [VIEWER_TOP_NAV_V2_FLAG]: true,
          },
        }),
      ),
    );
    mount(viewerPath(OWNED));
    const bar1 = await waitForSelector("[data-topnav-bar1]");
    expect(within(bar1).queryByText("Library")).toBeNull();
  });
});
