// #4505: under viewer.top_nav_v2 the 390px bar keeps every core control:
// Comments (with its count) directly in the bar, the rest in the bar or in •••.
import {
  ARTIFACT_ATTACHMENTS_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  INLINE_EDIT_FLAG,
  R,
  VIEWER_TOP_NAV_V2_FLAG,
  viewerPath,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeQueryClient } from "../src/api/queryClient";
import { TopNavV2 } from "../src/viewer/TopNavV2";
import { installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const FOUND = fixtures.artifacts.find((a) => a.title === "Landing page");
if (!FOUND) throw new Error("Missing Landing page artifact fixture");
const LANDING = FOUND;

function mockFlags(attachments: boolean, inlineEdit = true) {
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        flags: {
          ...DEFAULT_RUNTIME_FLAGS,
          [VIEWER_TOP_NAV_V2_FLAG]: true,
          [ARTIFACT_ATTACHMENTS_FLAG]: attachments,
          [INLINE_EDIT_FLAG]: inlineEdit,
        },
      }),
    ),
  );
}

function mockAsks(n: number) {
  const thread = (i: number) => ({
    id: `thr-ask-4505-${i}`,
    anchor: { kind: "note" as const },
    version: 1,
    status: "open" as const,
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-12-10T01:00:00.000Z",
    comments: [
      {
        id: `cmt-ask-4505-${i}`,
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
  });
  server.use(
    http.get(`*${R.comments(LANDING.id)}`, () =>
      HttpResponse.json({
        threads: Array.from({ length: n }, (_, i) => thread(i)),
        open: n,
        truncated: false,
      }),
    ),
  );
}

function phoneViewport() {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches: q === "(max-width: 600px)" || q === "(max-width: 599.98px)",
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

async function mobileBar(): Promise<HTMLElement> {
  return waitFor(
    () => {
      const el = document.querySelector<HTMLElement>("[data-topnav-mobile]");
      if (!el) throw new Error("Missing mobile bar");
      return el;
    },
    { timeout: FIRST_LOAD_MS },
  );
}

async function openMenu(bar: HTMLElement) {
  fireEvent.keyDown(
    await within(bar).findByRole("button", { name: "More actions" }),
    { key: "Enter" },
  );
  return screen.findByRole("menu");
}

describe("TopNavV2 at 390px (#4505)", () => {
  beforeEach(() => phoneViewport());
  afterEach(() => vi.restoreAllMocks());

  it("opens Comments halfway, keeps a drag separate from a tap and expands a focused draft (#4862)", async () => {
    mockFlags(true);
    mount(viewerPath(LANDING.id));
    const opener = await within(await mobileBar()).findByRole("button", {
      name: /^Comments/,
    });
    opener.focus();
    fireEvent.click(opener);
    const panel = await screen.findByRole("complementary", {
      name: "Side panel",
    });
    expect(panel).toHaveAttribute("data-sheet-height", "half");
    const handle = within(panel).getByRole("button", {
      name: "Expand comments",
    });
    const drag = (distance: number) => {
      fireEvent.pointerDown(handle, { clientY: 400, pointerId: 1 });
      fireEvent.pointerMove(handle, { clientY: 400 + distance, pointerId: 1 });
      fireEvent.pointerUp(handle, { clientY: 400 + distance, pointerId: 1 });
      fireEvent.click(handle, { detail: 1 });
    };
    drag(-31);
    expect(panel).toHaveAttribute("data-sheet-height", "full");
    expect(handle).toHaveAttribute("aria-expanded", "true");
    drag(31);
    drag(80);
    expect(panel).toHaveAttribute("data-sheet-height", "half");
    fireEvent.pointerDown(handle, { clientY: 400 });
    fireEvent.pointerMove(handle, { clientY: 240 });
    fireEvent.pointerCancel(handle);
    fireEvent.pointerUp(handle, { clientY: 240 });
    expect(panel).toHaveAttribute("data-sheet-height", "half");
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(panel).toHaveAttribute("data-sheet-height", "full");
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(panel).toHaveAttribute("data-sheet-height", "half");
    const note = within(panel).getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.focus(note);
    expect(panel).toHaveAttribute("data-sheet-height", "full");
    fireEvent.change(note, { target: { value: "Keep this draft" } });
    fireEvent.keyDown(note, { key: "Escape" });
    expect(panel).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(panel).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("only starts the sheet on Comments and preserves it when inspecting another tab (#4862)", async () => {
    mockFlags(true);
    mount(viewerPath(LANDING.id));
    fireEvent.click(
      await within(await mobileBar()).findByRole("button", { name: /^Files/ }),
    );
    const panel = await screen.findByRole("complementary", {
      name: "Side panel",
    });
    expect(panel).not.toHaveAttribute("data-sheet-height");
    const comments = within(panel).getByRole("tab", { name: /Comments/ });
    fireEvent.mouseDown(comments, { button: 0 });
    const handle = await within(panel).findByRole("button", {
      name: "Expand comments",
    });
    fireEvent.click(handle);
    const note = within(panel).getByRole("textbox", {
      name: "Comment on the whole page",
    });
    fireEvent.change(note, { target: { value: "Keep this draft" } });
    fireEvent.mouseDown(within(panel).getByRole("tab", { name: "Info" }), {
      button: 0,
    });
    await waitFor(() =>
      expect(comments).toHaveAttribute("aria-selected", "false"),
    );
    expect(note).not.toBeVisible();
    expect(panel).toHaveAttribute("data-sheet-height", "full");
    fireEvent.mouseDown(comments, { button: 0 });
    await waitFor(() => expect(note).toBeVisible());
    expect(note).toHaveValue("Keep this draft");
    const backdrop = document.querySelector("[data-sheet-backdrop]");
    expect(backdrop).not.toBeNull();
    fireEvent.click(backdrop as Element);
    await waitFor(() => expect(panel).not.toBeInTheDocument());
  });

  it("0 asks: Comments is a direct button, no ask pill", async () => {
    mockFlags(false);
    mount(viewerPath(LANDING.id));
    const bar = await mobileBar();
    await within(bar).findByRole("button", { name: /^Comments/ });
    expect(bar.querySelector("[data-asks-for-you]")).toBeNull();
    expect(within(bar).getByRole("button", { name: "Share" })).toBeTruthy();
    const versionChip = within(bar).getByRole("button", {
      name: `v${LANDING.currentVersion}, the latest version`,
    });
    expect(versionChip).toHaveAttribute("data-versions-chip", "");
    expect(versionChip).toHaveTextContent(`v${LANDING.currentVersion}`);
  });

  it("N asks: the ask pill and Comments both stay in the bar", async () => {
    mockFlags(false);
    mockAsks(3);
    mount(viewerPath(LANDING.id));
    const bar = await mobileBar();
    await within(bar).findByRole(
      "button",
      { name: "3 asks for you" },
      { timeout: FIRST_LOAD_MS },
    );
    const comments = within(bar).getByRole("button", { name: /^Comments/ });
    expect(comments.textContent).toContain("3");
    expect(bar.querySelectorAll("[data-asks-for-you]")).toHaveLength(1);
  });

  it("Edit on: the menu offers Edit and Full screen; Comments is not duplicated", async () => {
    mockFlags(false);
    mount(viewerPath(LANDING.id));
    const bar = await mobileBar();
    await within(bar).findByRole("button", { name: /^Comments/ });
    const menu = await openMenu(bar);
    expect(
      within(menu).getByRole("menuitem", { name: "Version history" }),
    ).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Edit" })).toBeTruthy();
    expect(
      within(menu).getByRole("menuitem", { name: "Full screen" }),
    ).toBeTruthy();
    expect(
      within(menu).queryByRole("menuitem", { name: /Comments/ }),
    ).toBeNull();
    expect(
      within(menu).queryByRole("menuitem", { name: "Attachments" }),
    ).toBeNull();
  });

  it("Edit off (inline edit flag off): the menu has no Edit but keeps Full screen", async () => {
    mockFlags(false, false);
    mount(viewerPath(LANDING.id));
    const bar = await mobileBar();
    await within(bar).findByRole("button", { name: /^Comments/ });
    const menu = await openMenu(bar);
    expect(within(menu).queryByRole("menuitem", { name: "Edit" })).toBeNull();
    expect(
      within(menu).getByRole("menuitem", { name: "Full screen" }),
    ).toBeTruthy();
  });

  it("Attachments on: Files opens its tab directly and Share keeps the shelf", async () => {
    mockFlags(true);
    mount(viewerPath(LANDING.id));
    const bar = await mobileBar();
    await within(bar).findByRole("button", { name: /^Comments/ });
    fireEvent.click(within(bar).getByRole("button", { name: /^Files/ }));
    const panel = await screen.findByRole("complementary", {
      name: "Side panel",
    });
    expect(within(panel).getByRole("tab", { name: /Files/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Share" }));
    const share = await screen.findByRole("dialog", { name: "Share artifact" });
    expect(within(share).queryByRole("tablist")).toBeNull();
    expect(
      within(share).getByRole("button", { name: "Copy link" }),
    ).toBeInTheDocument();
    expect(within(panel).getByRole("tab", { name: /Files/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  // viewer.top_nav_v2 fails closed for signed-out viewers in the app (useFlag),
  // so TopNavV2 is rendered directly with authed={false}.
  it("signed out: ••• keeps Full screen, Print and Copy link; no auth-only items; Log in shows", async () => {
    const root = createRootRoute({
      component: () => (
        <TopNavV2
          artifact={LANDING}
          version={LANDING.currentVersion}
          explicitVersion={false}
          authed={false}
          onShare={() => {}}
          onPrint={() => {}}
          versionsOpen={false}
          onVersions={() => {}}
          comments={{ open: 2, expanded: false, onClick: () => {} }}
        />
      ),
    });
    const router = createRouter({
      routeTree: root,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const bar = await mobileBar();
    expect(within(bar).getByRole("link", { name: "Log in" })).toBeTruthy();
    expect(
      within(bar).getByRole("button", { name: "Comments, 2 open" }),
    ).toBeTruthy();
    expect(within(bar).queryByRole("button", { name: "Share" })).toBeNull();
    const menu = await openMenu(bar);
    for (const name of [
      "Full screen",
      "Print / Save as PDF",
      "Copy link",
      "Copy full-screen link",
    ]) {
      expect(within(menu).getByRole("menuitem", { name })).toBeTruthy();
    }
    for (const name of ["Edit", "Attachments", "Make a copy", "Delete"]) {
      expect(within(menu).queryByRole("menuitem", { name })).toBeNull();
    }
  });
});
