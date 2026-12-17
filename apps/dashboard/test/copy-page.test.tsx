// #3461: Make a copy of a page, like Google Docs, for anyone who can see it.
import { type ArtifactSummary, R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  calls,
  findVisibleToast,
  installHarness,
  mount,
  mountHosted,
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

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const arts = fixtures.artifacts as ArtifactSummary[];
const byTitle = (t: string) =>
  arts.find((a) => a.title === t) as ArtifactSummary;

const GUIDE = byTitle("Onboarding guide"); // Bob's page; Ada is viewer
const DRAFT = byTitle("Shared draft"); // Bob's page; Ada is editor
const LANDING = byTitle("Landing page"); // Ada's page; Ada is owner (2 versions)
const REPORT = byTitle("Q4 report"); // public page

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

const openCopyDialog = async () => {
  const menu = await openMenu();
  fireEvent.click(
    await within(menu).findByRole("menuitem", { name: "Make a copy" }),
  );
  return screen.findByRole("dialog", { name: "Make a copy" });
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Make a copy (#3461)", () => {
  it("places Make a copy right after Copy full-screen link for viewer, editor, and owner", async () => {
    for (const page of [GUIDE, DRAFT, LANDING]) {
      mountHosted(viewerPath(page.id));
      const menu = await openMenu();
      const labels = within(menu)
        .getAllByRole("menuitem")
        .map((el) => el.textContent?.trim());
      const fsIdx = labels.indexOf("Copy full-screen link");
      expect(fsIdx).toBeGreaterThanOrEqual(0);
      expect(labels[fsIdx + 1]).toBe("Make a copy");
      cleanup();
    }
  });

  it("hides Make a copy for signed-out visitors on a public page", async () => {
    mountHosted(viewerPath(REPORT.id), true, undefined, [
      http.get(`*${R.me}`, () =>
        HttpResponse.json(
          { error: { code: "unauthorized", message: "Login required" } },
          { status: 401 },
        ),
      ),
    ]);
    expect(
      await screen.findByRole(
        "link",
        { name: "Log in" },
        { timeout: FIRST_LOAD_MS },
      ),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
  });

  it("hides Make a copy for capped guests", async () => {
    mountHosted(viewerPath(GUIDE.id), true, (m) => ({
      ...m,
      user: { ...m.user, role: "guest" },
      auth: { method: "code", readOnly: true, cap: "guest", expiresAt: null },
    }));
    const guestMenu = await openMenu();
    await within(guestMenu).findByRole("menuitem", {
      name: "Copy full-screen link",
    });
    expect(
      within(guestMenu).queryByRole("menuitem", { name: "Make a copy" }),
    ).toBeNull();
  });

  it("hides Make a copy for restricted members", async () => {
    mountHosted(viewerPath(GUIDE.id), true, (m) => ({
      ...m,
      auth: {
        method: "google",
        readOnly: true,
        cap: "restricted",
        expiresAt: null,
      },
    }));
    const restrictedMenu = await openMenu();
    await within(restrictedMenu).findByRole("menuitem", {
      name: "Copy full-screen link",
    });
    expect(
      within(restrictedMenu).queryByRole("menuitem", { name: "Make a copy" }),
    ).toBeNull();
  });

  it("viewer dialog prefills Copy of <title>, defaults Space to Personal (hiding view-only spaces), hides Share checkbox", async () => {
    mountHosted(viewerPath(GUIDE.id));
    const dialog = await openCopyDialog();

    const nameInput = within(dialog).getByLabelText("Name") as HTMLInputElement;
    expect(nameInput.value).toBe("Copy of Onboarding guide");

    // Space picker defaults to Personal and only lists publishable spaces (Engineering, not view-only Exec)
    const spaceTrigger = within(dialog).getByRole("combobox", {
      name: "Folder",
    });
    expect(spaceTrigger).toHaveTextContent("Personal");
    fireEvent.click(spaceTrigger);
    const listbox = await screen.findByRole("listbox");
    const shared = within(listbox).getByRole("group", {
      name: "Shared folders",
    });
    expect(within(shared).getByText("Shared folders")).toBeVisible();
    expect(within(shared).getByRole("option")).toHaveTextContent("Engineering");
    const opts = within(listbox)
      .getAllByRole("option")
      .map((o) => o.textContent?.trim());
    expect(opts).toContain("Personal");
    expect(opts).toContain("Engineering");
    expect(opts).not.toContain("Exec");
    fireEvent.keyDown(listbox, { key: "Escape" });

    // Copy comments off by default; Share checkbox hidden for viewer
    const copyComments = within(dialog).getByRole("checkbox", {
      name: "Copy comments",
    });
    expect(copyComments).not.toBeChecked();
    expect(
      within(dialog).queryByRole("checkbox", {
        name: "Share it with the same people",
      }),
    ).toBeNull();
  });

  it("hides Space picker without spaces feature and hides Copy comments when comments are off", async () => {
    server.use(
      http.get(`*${R.artifact(GUIDE.id)}`, () =>
        HttpResponse.json({ ...GUIDE, comments: false }),
      ),
    );
    mount(viewerPath(GUIDE.id));
    const dialog = await openCopyDialog();

    expect(
      within(dialog).queryByRole("combobox", { name: "Folder" }),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("checkbox", { name: "Copy comments" }),
    ).toBeNull();
  });

  it("shows Share it with the same people (off by default) for owner and sends copyShares when ticked", async () => {
    const posts = calls("POST");
    const fakeTab = {
      closed: false,
      opener: window,
      location: { replace: vi.fn() },
      close: vi.fn(),
    };
    const openSpy = vi
      .spyOn(window, "open")
      .mockReturnValue(fakeTab as unknown as Window);

    mountHosted(viewerPath(LANDING.id), true, (me) => ({ ...me, spaces: [] }));
    const dialog = await openCopyDialog();
    expect(
      within(dialog).queryByRole("combobox", { name: "Folder" }),
    ).toBeNull();
    const shareBox = within(dialog).getByRole("checkbox", {
      name: "Share it with the same people",
    });
    expect(shareBox).not.toBeChecked();
    fireEvent.click(shareBox);
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Make a copy" }),
    );

    await waitFor(() =>
      expect(posts.some((c) => c.path === R.copyArtifact(LANDING.id))).toBe(
        true,
      ),
    );
    const req = posts.find((c) => c.path === R.copyArtifact(LANDING.id));
    expect(req?.body).not.toHaveProperty("spaceId");
    expect(req?.body).toMatchObject({
      title: "Copy of Landing page",
      version: 2,
      copyComments: false,
      copyShares: true,
    });
    expect(openSpy).toHaveBeenCalledWith("about:blank", "_blank");
    await waitFor(() =>
      expect(fakeTab.location.replace).toHaveBeenCalledWith(
        expect.stringMatching(/^\/a\/[^?]+\?copied=1$/),
      ),
    );
    expect(fakeTab.opener).toBeNull();
  });

  it("sends customized title, version when viewing an older version, and copyComments when ticked", async () => {
    const posts = calls("POST");
    const fakeTab = {
      closed: false,
      opener: window,
      location: { replace: vi.fn() },
      close: vi.fn(),
    };
    vi.spyOn(window, "open").mockReturnValue(fakeTab as unknown as Window);

    mountHosted(viewerPath(LANDING.id, 1));
    const dialog = await openCopyDialog();

    const nameInput = within(dialog).getByLabelText("Name");
    fireEvent.change(nameInput, { target: { value: "Landing v1 snapshot" } });
    fireEvent.click(
      within(dialog).getByRole("checkbox", { name: "Copy comments" }),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Make a copy" }),
    );

    await waitFor(() =>
      expect(posts.some((c) => c.path === R.copyArtifact(LANDING.id))).toBe(
        true,
      ),
    );
    const req = posts.find((c) => c.path === R.copyArtifact(LANDING.id));
    expect(req?.body).toMatchObject({
      title: "Landing v1 snapshot",
      version: 1,
      copyComments: true,
      copyShares: false,
    });
    await waitFor(() =>
      expect(fakeTab.location.replace).toHaveBeenCalledWith(
        expect.stringMatching(/^\/a\/[^?]+\?copied=1$/),
      ),
    );
  });

  it("falls back to same-tab navigation with Copy made toast when popup is blocked", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);

    const router = mountHosted(viewerPath(GUIDE.id));
    const dialog = await openCopyDialog();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Make a copy" }),
    );

    await waitFor(() =>
      expect(router.state.location.pathname).not.toBe(viewerPath(GUIDE.id)),
    );
    expect(router.state.location.pathname).toMatch(/^\/a\/[^/]+$/);
    expect(await findVisibleToast("Copy made")).toBeVisible();
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("copied="),
    );
  });

  it("closes blank tab and shows inline error alert when copy request fails", async () => {
    const fakeTab = {
      closed: false,
      opener: window,
      location: { replace: vi.fn() },
      close: vi.fn(),
    };
    vi.spyOn(window, "open").mockReturnValue(fakeTab as unknown as Window);

    mountHosted(viewerPath(GUIDE.id), true, undefined, [
      http.post(`*${R.copyArtifact(GUIDE.id)}`, () =>
        HttpResponse.json(
          { error: { code: "forbidden", message: "Copy not allowed" } },
          { status: 403 },
        ),
      ),
    ]);
    const dialog = await openCopyDialog();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Make a copy" }),
    );

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Copy not allowed",
    );
    expect(fakeTab.close).toHaveBeenCalledTimes(1);
    expect(fakeTab.location.replace).not.toHaveBeenCalled();
  });

  it("landing on /a/:id?copied=1 shows Copy made toast once and strips the query param", async () => {
    const router = mountHosted(`${viewerPath(LANDING.id)}?copied=1`);
    expect(await findVisibleToast("Copy made")).toBeVisible();
    await waitFor(() =>
      expect(router.state.location.searchStr).not.toContain("copied="),
    );
  });
});
