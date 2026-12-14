// #4589: under viewer.top_nav_v2 the phone bar's title renames on tap, as the
// desktop bar's does. Only the bar that shows carries the rename control.
import {
  DEFAULT_RUNTIME_FLAGS,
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
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeQueryClient } from "../src/api/queryClient";
import { TopNavV2 } from "../src/viewer/TopNavV2";
import { installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

const FOUND = fixtures.artifacts.find((a) => a.title === "Landing page");
if (!FOUND) throw new Error("Missing Landing page artifact fixture");
const LANDING = FOUND;

function navV2() {
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...fixtures.me,
        flags: { ...DEFAULT_RUNTIME_FLAGS, [VIEWER_TOP_NAV_V2_FLAG]: true },
      }),
    ),
  );
}

function viewport(phone: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches:
          phone &&
          (q === "(max-width: 600px)" || q === "(max-width: 599.98px)"),
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

const bar = (sel: string) =>
  waitFor(
    () => {
      const el = document.querySelector<HTMLElement>(sel);
      if (!el?.querySelector("[data-rename-title], h1")) throw new Error(sel);
      return el;
    },
    { timeout: FIRST_LOAD_MS },
  );

describe("TopNavV2 title rename (#4589)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("phone: tapping the title opens rename in the phone bar and saves on Enter", async () => {
    viewport(true);
    navV2();
    const patches: unknown[] = [];
    server.use(
      http.patch(`*/api/v1/artifacts/${LANDING.id}`, async ({ request }) => {
        patches.push(await request.json());
        return HttpResponse.json({ ...LANDING, title: "Launch page" });
      }),
    );
    mount(viewerPath(LANDING.id));
    const mobile = await bar("[data-topnav-mobile]");
    const title = await within(mobile).findByRole(
      "button",
      { name: "Landing page" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(title.hasAttribute("data-rename-title")).toBe(true);
    // Only the shown bar renames: one control, one h1 in the phone bar.
    expect(document.querySelectorAll("[data-rename-title]")).toHaveLength(1);
    expect(mobile.querySelectorAll("h1")).toHaveLength(1);

    fireEvent.click(title);
    const input = within(mobile).getByRole("textbox", { name: "Title" });
    expect(document.activeElement).toBe(input);
    expect(document.querySelectorAll('input[aria-label="Title"]')).toHaveLength(
      1,
    );
    fireEvent.change(input, { target: { value: "Launch page" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(patches).toEqual([{ title: "Launch page" }]));
    await waitFor(() =>
      expect(document.activeElement?.hasAttribute("data-rename-title")).toBe(
        true,
      ),
    );
    expect(mobile.contains(document.activeElement)).toBe(true);
  });

  it("phone: Escape cancels without saving", async () => {
    viewport(true);
    navV2();
    const patches: unknown[] = [];
    server.use(
      http.patch(`*/api/v1/artifacts/${LANDING.id}`, async ({ request }) => {
        patches.push(await request.json());
        return HttpResponse.json(LANDING);
      }),
    );
    mount(viewerPath(LANDING.id));
    const mobile = await bar("[data-topnav-mobile]");
    fireEvent.click(
      await within(mobile).findByRole(
        "button",
        { name: "Landing page" },
        { timeout: FIRST_LOAD_MS },
      ),
    );
    const input = within(mobile).getByRole("textbox", { name: "Title" });
    fireEvent.change(input, { target: { value: "Nope" } });
    fireEvent.keyDown(input, { key: "Escape" });
    await within(mobile).findByRole("button", { name: "Landing page" });
    expect(patches).toEqual([]);
  });

  it("desktop: the rename control stays in Bar 2, the phone bar keeps a plain title", async () => {
    viewport(false);
    navV2();
    mount(viewerPath(LANDING.id));
    const bar2 = await bar("[data-topnav-bar2]");
    await within(bar2).findByRole(
      "button",
      { name: "Landing page" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(document.querySelectorAll("[data-rename-title]")).toHaveLength(1);
    const mobile = document.querySelector<HTMLElement>("[data-topnav-mobile]");
    expect(mobile?.querySelector("[data-rename-title]")).toBeNull();
    expect(mobile?.querySelector("h1")?.textContent).toBe("Landing page");
  });

  it("phone: a fresh doc opens with the phone bar's title focused and selected", async () => {
    viewport(true);
    const root = createRootRoute({
      component: () => (
        <TopNavV2
          artifact={LANDING}
          version={LANDING.currentVersion}
          explicitVersion={false}
          authed
          freshTitle
          onShare={() => {}}
          onPrint={() => {}}
          versionsOpen={false}
          onVersions={() => {}}
          comments={{ open: 0, expanded: false, onClick: () => {} }}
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
    const mobile = await bar("[data-topnav-mobile]");
    const input = await within(mobile).findByRole(
      "textbox",
      { name: "Title" },
      { timeout: FIRST_LOAD_MS },
    );
    await waitFor(() => expect(document.activeElement).toBe(input));
    const el = input as HTMLInputElement;
    expect([el.selectionStart, el.selectionEnd]).toEqual([
      0,
      "Landing page".length,
    ]);
  });
});
