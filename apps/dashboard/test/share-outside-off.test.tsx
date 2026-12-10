// #4272: a share refused with outside_sharing_off says the switch lives in
// Settings → Instance. The owner, who can turn it on, gets a link there; anyone
// else reads plain text with no link they couldn't use.
import { DEFAULT_RUNTIME_FLAGS, type Me, R, viewerPath } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { getResponse, type HttpHandler, HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { ApiClientError } from "../src/api/client";
import {
  canManageOutsideSharing,
  INSTANCE_SETTINGS,
  outsideSharingOff,
} from "../src/api/errorCopy";
import { findVisibleToast, installHarness, mount, server } from "./harness";

vi.mock("../src/viewer/bridge", () => ({
  createBridge: () => ({
    dispose: vi.fn(),
    requestThumbnail: vi.fn(),
    setTheme: vi.fn(),
    setArtifact: vi.fn(),
  }),
}));

installHarness();

Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.scrollIntoView ??= () => {};

const OWNER_COPY =
  "Sharing with people outside is off. Turn it on in Settings → Instance.";
const MEMBER_COPY =
  "Sharing with people outside is off. An owner can turn it on in Settings → Instance.";
const LINK = "Open instance settings";

const refused = () =>
  HttpResponse.json(
    {
      error: {
        code: "outside_sharing_off",
        // An older server's wording: the dashboard's own copy replaces it.
        message:
          "Sharing with people outside is off. An owner can turn it on in Settings, Sharing.",
      },
    },
    { status: 403 },
  );

const me = fixtures.me as Me;
const as = (role: Me["user"]["role"], cap: unknown = null): Me =>
  ({
    ...me,
    user: { ...me.user, role },
    ...(me.auth || cap ? { auth: { ...me.auth, cap } } : {}),
  }) as Me;
/** The mock's own /me (flags and all) as a member. */
const asMember = (handlers: HttpHandler[]) =>
  server.use(
    http.get(`*${R.me}`, async ({ request }) => {
      const res = await getResponse(handlers, request);
      const m = (await res?.json()) as Me;
      return HttpResponse.json({ ...m, user: { ...m.user, role: "member" } });
    }),
  );

describe("outsideSharingOff", () => {
  const off = new ApiClientError("outside_sharing_off", "server text", 403);

  it("gives the owner the Settings → Instance copy and link", () => {
    expect(outsideSharingOff(off, as("owner"))).toEqual({
      text: OWNER_COPY,
      link: { label: LINK, to: INSTANCE_SETTINGS },
    });
    expect(INSTANCE_SETTINGS).toBe("/settings/instance");
  });

  it("gives admins, members and a capped owner plain text, no link", () => {
    for (const m of [as("admin"), as("member"), as("owner", "plan"), null])
      expect(outsideSharingOff(off, m)).toEqual({
        text: MEMBER_COPY,
        link: null,
      });
  });

  it("leaves other errors alone", () => {
    expect(
      outsideSharingOff(new ApiClientError("forbidden", "x", 403), as("owner")),
    ).toBeNull();
    expect(outsideSharingOff(new Error("x"), as("owner"))).toBeNull();
  });

  it("matches Settings → Instance's own rule for who edits the switch", () => {
    expect(canManageOutsideSharing(as("owner"))).toBe(true);
    expect(canManageOutsideSharing(as("owner", "plan"))).toBe(false);
    const readOnly = as("owner");
    expect(
      canManageOutsideSharing({
        ...readOnly,
        auth: { ...readOnly.auth, readOnly: true },
      } as Me),
    ).toBe(false);
    expect(canManageOutsideSharing(as("admin"))).toBe(false);
    expect(canManageOutsideSharing(undefined)).toBe(false);
  });
});

describe("artifact Share panel", () => {
  const OWNED = (
    fixtures.artifacts.find((a) => a.title === "Landing page") as {
      id: string;
    }
  ).id;
  const open = () => {
    server.use(
      http.get("*/api/v1/artifacts/:id/shares", () => HttpResponse.json([])),
      http.put("*/api/v1/artifacts/:id/shares", refused),
    );
    return mount(`${viewerPath(OWNED)}?panel=open&tab=share`);
  };
  const invite = async () => {
    await screen.findByRole("combobox", { name: "Invite role" });
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "sam@outside.example" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
  };

  it("owner: the toast names Settings → Instance and its action opens it", async () => {
    const router = open();
    await invite();
    const copy = await findVisibleToast(OWNER_COPY);
    const t = copy.closest("[data-sonner-toast]") as HTMLElement;
    expect(within(t).getByText("Couldn't share")).toBeVisible();
    expect(screen.queryByText(/Settings, Sharing/)).toBeNull();
    fireEvent.click(within(t).getByRole("button", { name: LINK }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/settings/instance"),
    );
  });

  it("member: plain text, no action", async () => {
    asMember(createHandlers());
    open();
    await invite();
    const copy = await findVisibleToast(MEMBER_COPY);
    const t = copy.closest("[data-sonner-toast]") as HTMLElement;
    expect(within(t).queryByRole("button", { name: LINK })).toBeNull();
    expect(within(t).queryByRole("link")).toBeNull();
  });
});

describe("folder Share dialog", () => {
  const enableFolders = () => {
    const handlers = createHandlers({
      flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
    });
    server.use(...handlers);
    return handlers;
  };
  const submit = async (name: string) => {
    const dlg = await screen.findByRole("dialog", { name: `Share "${name}"` });
    fireEvent.change(within(dlg).getByLabelText("Email address"), {
      target: { value: "sam@outside.example" },
    });
    fireEvent.click(within(dlg).getByRole("button", { name: "Share" }));
    return within(dlg).findByRole("alert");
  };
  const share = async () => {
    const router = mount("/f/FldDesignSpecs02");
    await screen.findByRole("heading", { level: 1, name: "Design Specs" });
    fireEvent.pointerDown(screen.getByRole("button", { name: "Folder menu" }), {
      button: 0,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Share…" }));
    return { router, alert: await submit("Design Specs") };
  };
  /** The Library's folder chip, whose dialog FolderDndProvider owns. */
  const shareFromLibrary = async () => {
    const handlers = createHandlers({
      flags: {
        ...DEFAULT_RUNTIME_FLAGS,
        "folders.enabled": true,
        "library.dnd_context_menu": true,
      },
    });
    server.use(...handlers);
    server.use(http.put(`*${R.folderShares("FldQ4Launch00001")}`, refused));
    const router = mount("/");
    await screen.findByRole("heading", { level: 1, name: "Library" });
    const chip = await waitFor(() => {
      const el = document.querySelector(
        '[data-folder-chip="FldQ4Launch00001"]',
      );
      if (!el) throw new Error("Waiting for Q4 Launch chip");
      return el as HTMLElement;
    });
    fireEvent.contextMenu(chip, { clientX: 220, clientY: 160 });
    const menu = await screen.findByRole("menu", {
      name: "Actions for Q4 Launch",
    });
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Share…/ }));
    return { router, alert: await submit("Q4 Launch") };
  };
  const dialog = (name: string) =>
    screen.queryByRole("dialog", { name: `Share "${name}"` });

  it("owner: the error links to Settings → Instance", async () => {
    enableFolders();
    server.use(http.put(`*${R.folderShares("FldDesignSpecs02")}`, refused));
    const { router, alert } = await share();
    expect(alert).toHaveTextContent(`${OWNER_COPY} ${LINK}`);
    const link = within(alert).getByRole("link", { name: LINK });
    expect(link).toHaveAttribute("href", "/settings/instance");
    fireEvent.click(link);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/settings/instance"),
    );
    expect(dialog("Design Specs")).toBeNull();
  });

  it("owner, from the Library: the link closes the dialog and opens Settings → Instance; a new-tab click leaves it", async () => {
    const { router, alert } = await shareFromLibrary();
    const link = within(alert).getByRole("link", { name: LINK });
    // Keep jsdom from attempting the native new-tab navigation.
    const stopNative = (e: Event) => e.preventDefault();
    document.addEventListener("click", stopNative);
    try {
      fireEvent.click(link, { ctrlKey: true });
      fireEvent.click(link, { metaKey: true });
    } finally {
      document.removeEventListener("click", stopNative);
    }
    expect(dialog("Q4 Launch")).not.toBeNull();
    expect(router.state.location.pathname).toBe("/");

    fireEvent.click(link);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/settings/instance"),
    );
    expect(dialog("Q4 Launch")).toBeNull();
  });

  it("member: plain text, no link", async () => {
    asMember(enableFolders());
    server.use(http.put(`*${R.folderShares("FldDesignSpecs02")}`, refused));
    const { alert } = await share();
    expect(alert).toHaveTextContent(MEMBER_COPY);
    expect(within(alert).queryByRole("link")).toBeNull();
  });
});
