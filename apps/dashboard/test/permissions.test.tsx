import { R } from "@oa/shared";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { accessLabel, canPublishTo } from "../src/auth/permissions";
import {
  arts,
  findVisibleToast,
  installHarness,
  mount,
  mountHosted,
  server,
} from "./harness";

vi.mock("../src/viewer/bridge", () => ({
  createBridge: () => ({
    dispose: vi.fn(),
    requestThumbnail: vi.fn(),
    setTheme: vi.fn(),
    setArtifact: vi.fn(),
  }),
}));

installHarness();

// Radix Tooltip measures its content; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const none = {
  edit: false,
  share: false,
  setVisibility: false,
  delete: false,
  transfer: false,
  move: false,
  dataWrite: true,
};
const managerCan = {
  ...none,
  edit: true,
  share: true,
  setVisibility: true,
  delete: true,
  move: true,
};
const handler = (a: object) =>
  http.get(`*${R.artifact(arts[0].id)}`, () =>
    HttpResponse.json({ ...arts[0], ...a }),
  );
const serve = (a: object) => server.use(handler(a));

const findDesktopHeading = async (name: string) => {
  const bar2 = await waitFor(() => {
    const el = document.querySelector(
      "[data-topnav-bar2]",
    ) as HTMLElement | null;
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  return within(bar2).findByRole("heading", { name });
};

it("viewer sees no edit affordance but keeps data writes", async () => {
  serve({
    access: "viewer",
    can: none,
    capabilities: { db: true, viewer: false, storage: false },
  });
  mount(`/a/${arts[0].id}`);
  await findDesktopHeading(arts[0].title);
  for (const name of ["Rename", "Restore", "Delete", "Move"])
    expect(screen.queryByRole("button", { name })).toBeNull();
  expect(document.querySelector("[data-rename-title]")).toBeNull();
  // Under TopNavV2, a signed-in non-guest viewer sees only the copy-link Share popover.
  const share = screen.getByRole("button", { name: "Share" });
  expect(share).toBeEnabled();
  fireEvent.click(share);
  const dialog = await screen.findByRole("dialog", { name: "Share artifact" });
  expect(
    within(dialog).getByRole("button", { name: "Copy link" }),
  ).toBeEnabled();
  expect(
    within(dialog).queryByRole("button", { name: /^Manage access,/ }),
  ).toBeNull();
  expect(within(dialog).queryByText("Add people")).toBeNull();
  expect(within(dialog).queryByLabelText("Email")).toBeNull();
});

const guestCan = { ...none, dataWrite: false };
const live = { db: true, viewer: false, storage: false };

it("hosted guest on a live-data artifact sees the chip, a tooltip on focus, no buttons", async () => {
  mountHosted(`/a/${arts[0].id}`, true, undefined, [
    handler({ access: "viewer", can: guestCan, capabilities: live }),
  ]);
  const cue = await waitFor(() => {
    const el = document.querySelector(
      "[data-view-only-cue]",
    ) as HTMLElement | null;
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(cue).toBeVisible();
  expect(cue.tagName).toBe("BUTTON");
  act(() => cue.focus());
  expect(
    (
      await screen.findAllByText(
        "You can view this, but you can't change its data.",
      )
    )[0],
  ).toBeInTheDocument();
  // Touch/click toggles tooltip open as well.
  fireEvent.blur(cue);
  fireEvent.click(cue);
  expect(
    (
      await screen.findAllByText(
        "You can view this, but you can't change its data.",
      )
    )[0],
  ).toBeInTheDocument();
  for (const name of ["Rename", "Delete"])
    expect(screen.queryByRole("button", { name })).toBeNull();
  // Under TopNavV2, non-guest viewers see only the copy-link Share popover.
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
  const dialog = await screen.findByRole("dialog", { name: "Share artifact" });
  expect(
    within(dialog).getByRole("button", { name: "Copy link" }),
  ).toBeEnabled();
  expect(within(dialog).queryByText("Add people")).toBeNull();
});

it("employee + db: a hosted employee viewer (dataWrite true) gets no chip", async () => {
  mountHosted(`/a/${arts[0].id}`, true, undefined, [
    handler({ access: "viewer", can: none, capabilities: live }),
  ]);
  await findDesktopHeading(arts[0].title);
  expect(document.querySelector("[data-view-only-cue]")).toBeNull();
  expect(screen.queryByText("View only")).toBeNull();
});

it("contractor + db: a restricted member on a live-data artifact gets the chip", async () => {
  mountHosted(
    `/a/${arts[0].id}`,
    true,
    (m) => ({
      ...m,
      auth: {
        method: "google",
        readOnly: true,
        cap: "restricted",
        expiresAt: null,
      },
    }),
    [handler({ access: "viewer", can: guestCan, capabilities: live })],
  );
  await findDesktopHeading(arts[0].title);
  expect(document.querySelector("[data-view-only-cue]")).not.toBeNull();
  for (const name of ["Rename", "Delete"])
    expect(screen.queryByRole("button", { name })).toBeNull();
  // Non-guest restricted member gets copy-only Share showing their role and data note.
  const share = screen.getByRole("button", { name: "Share" });
  fireEvent.click(share);
  const dialog = await screen.findByRole("dialog", { name: "Share artifact" });
  expect(within(dialog).getByText("Your access · Viewer")).toBeVisible();
  expect(
    within(dialog).getByText(
      "You can view this, but you can't change its data.",
    ),
  ).toBeVisible();
  expect(within(dialog).queryByText("Add people")).toBeNull();
});

it("hosted guest on an artifact without live data gets no chip", async () => {
  mountHosted(`/a/${arts[0].id}`, true, undefined, [
    handler({
      access: "viewer",
      can: guestCan,
      capabilities: { db: false, viewer: false, storage: false },
    }),
  ]);
  await findDesktopHeading(arts[0].title);
  expect(document.querySelector("[data-view-only-cue]")).toBeNull();
  expect(screen.queryByText("View only")).toBeNull();
});

// Review item 28: the cue follows can.dataWrite on every install, so a
// viewer of an editors-only artifact sees the data note instead of failing writes.
it("self-hosted viewer of an editors-only live artifact sees one label, Viewer (#2932)", async () => {
  serve({
    access: "viewer",
    can: undefined,
    space: undefined,
    capabilities: live,
    dataWriters: "editors",
  });
  mount(`/a/${arts[0].id}`);
  await findDesktopHeading(arts[0].title);
  expect(document.querySelector("[data-view-only-cue]")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
  const dialog = await screen.findByRole("dialog", { name: "Share artifact" });
  expect(within(dialog).getByText("Your access · Viewer")).toBeVisible();
  expect(
    within(dialog).getByText(
      "You can view this, but you can't change its data.",
    ),
  ).toBeVisible();
});

it("self-hosted viewer of a viewers-writable live artifact gets no chip", async () => {
  serve({
    access: "viewer",
    can: undefined,
    space: undefined,
    capabilities: live,
    dataWriters: "viewers",
  });
  mount(`/a/${arts[0].id}`);
  await findDesktopHeading(arts[0].title);
  expect(document.querySelector("[data-view-only-cue]")).toBeNull();
  expect(screen.queryByText("View only")).toBeNull();
});

it("hosted viewer whose can says no data writes (editors-only) sees one label, Viewer (#2932)", async () => {
  mountHosted(`/a/${arts[0].id}`, true, undefined, [
    handler({
      access: "viewer",
      can: guestCan,
      capabilities: live,
      dataWriters: "editors",
    }),
  ]);
  await findDesktopHeading(arts[0].title);
  expect(document.querySelector("[data-view-only-cue]")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
  const dialog = await screen.findByRole("dialog", { name: "Share artifact" });
  expect(within(dialog).getByText("Your access · Viewer")).toBeVisible();
  expect(
    within(dialog).getByText(
      "You can view this, but you can't change its data.",
    ),
  ).toBeVisible();
});

it("self-hosted viewer share (no can, no space): names the access, no chip (#2932)", async () => {
  serve({
    access: "viewer",
    can: undefined,
    space: undefined,
    capabilities: { db: true, viewer: false, storage: true },
  });
  mount(`/a/${arts[0].id}`);
  await findDesktopHeading(arts[0].title);
  // #2932: a page shared with you names your access in Share, even off a space.
  expect(document.querySelector("[data-view-only-cue]")).toBeNull();
  expect(screen.queryByText("View only")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
  const dialog = await screen.findByRole("dialog", { name: "Share artifact" });
  expect(within(dialog).getByText("Your access · Viewer")).toBeVisible();
});

it("a space manager gets Share and Delete, is labelled Manager, never Owner", async () => {
  serve({
    access: "manager",
    can: managerCan,
    space: {
      id: "SpEngNpQrSt2uVwX",
      kind: "shared",
      name: "Engineering",
      publicLinks: true,
    },
  });
  mount(`/a/${arts[0].id}`);
  const share = await screen.findByRole("button", { name: "Share" });
  expect(share).toBeVisible();
  // Radix opens the menu on keydown, not a synthetic click.
  fireEvent.keyDown(screen.getByRole("button", { name: "More actions" }), {
    key: "Enter",
  });
  expect(screen.getByRole("menuitem", { name: "Delete" })).toBeVisible();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  fireEvent.click(share);
  const dialog = await screen.findByRole("dialog", { name: "Share artifact" });
  expect(within(dialog).getByText("Your access · Manager")).toBeVisible();
  expect(screen.queryByText(/you own this/i)).toBeNull();
});

it("share without delete: Share shows, Delete doesn't", async () => {
  serve({
    access: "editor",
    can: { ...none, edit: true, share: true, setVisibility: true },
  });
  mount(`/a/${arts[0].id}`);
  expect(await screen.findByRole("button", { name: "Share" })).toBeVisible();
  // Radix opens the menu on keydown, not a synthetic click.
  fireEvent.keyDown(screen.getByRole("button", { name: "More actions" }), {
    key: "Enter",
  });
  expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
});

it("readOnly guest gets no Create artifact control", async () => {
  mountHosted("/shared", true, (m) => ({
    ...m,
    user: { ...m.user, role: "guest" },
    auth: { method: "code", readOnly: true, cap: "guest", expiresAt: null },
  }));
  await screen.findByRole("heading", { name: "Library" });
  expect(screen.queryByRole("button", { name: "Create artifact" })).toBeNull();
});

it("a restricted member (role member, cap restricted) can't create anywhere", async () => {
  mountHosted("/", true, (m) => ({
    ...m,
    user: { ...m.user, role: "member" },
    auth: {
      method: "google",
      readOnly: false,
      cap: "restricted",
      expiresAt: null,
    },
  }));
  await screen.findByRole("heading", { name: "Library" });
  expect(screen.queryByRole("button", { name: "Create artifact" })).toBeNull();
  fireEvent.drop(document.body, {
    dataTransfer: { files: [new File(["# x"], "a.md")], types: ["Files"] },
  });
  expect(screen.queryByRole("dialog", { name: "Create artifact" })).toBeNull();
  expect(
    canPublishTo({ kind: "personal", myRole: "manager" }, "restricted"),
  ).toBe(false);
  expect(canPublishTo({ kind: "shared", myRole: "editor" }, "restricted")).toBe(
    false,
  );
});

it("404 on rename toasts the server message and keeps the title", async () => {
  server.use(
    http.patch(`*${R.artifact(arts[0].id)}`, () =>
      HttpResponse.json(
        { error: { code: "not_found", message: "Not found" } },
        { status: 404 },
      ),
    ),
  );
  mount(`/a/${arts[0].id}`);
  // The editable title is a button named by the title, with data-rename-title.
  const renameBtn = await waitFor(() => {
    const el = document.querySelector(
      "[data-rename-title]",
    ) as HTMLElement | null;
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  fireEvent.click(renameBtn);
  const box = screen.getByRole("textbox", { name: "Title" });
  fireEvent.change(box, { target: { value: "New" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await findVisibleToast("Not found");
  const bar2 = document.querySelector("[data-topnav-bar2]") as HTMLElement;
  expect(
    within(bar2).getByRole("heading", { name: arts[0].title }),
  ).toBeVisible();
});

it("canPublishTo", () => {
  expect(canPublishTo({ kind: "shared", myRole: "viewer" }, null)).toBe(false);
  expect(canPublishTo({ kind: "shared", myRole: null }, null)).toBe(false);
  expect(canPublishTo({ kind: "shared", myRole: "editor" }, null)).toBe(true);
  expect(canPublishTo({ kind: "personal", myRole: "manager" }, null)).toBe(
    true,
  );
});

it("accessLabel", () => {
  expect(
    (["owner", "manager", "editor", "viewer"] as const).map(accessLabel),
  ).toEqual(["Owner", "Manager", "Editor", "Viewer"]);
});

// #2932: one access label in the title bar, never "Viewer" beside "View only".
const eng = {
  id: "SpEngNpQrSt2uVwX",
  kind: "shared",
  name: "Engineering",
  publicLinks: true,
};
it("in a space, a viewer who can't write data sees one label: Viewer, with the data note", async () => {
  mountHosted(`/a/${arts[0].id}`, true, undefined, [
    handler({
      access: "viewer",
      can: guestCan,
      capabilities: live,
      space: eng,
    }),
  ]);
  const cue = await waitFor(() => {
    const el = document.querySelector(
      "[data-view-only-cue]",
    ) as HTMLElement | null;
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(screen.queryByText("View only")).toBeNull();
  expect(document.querySelectorAll("[data-access-label]")).toHaveLength(0);
  act(() => cue.focus());
  expect(
    (
      await screen.findAllByText(
        "You can view this, but you can't change its data.",
      )
    )[0],
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
  const dialog = await screen.findByRole("dialog", { name: "Share artifact" });
  expect(within(dialog).getByText("Your access · Viewer")).toBeVisible();
  expect(
    within(dialog).getByText(
      "You can view this, but you can't change its data.",
    ),
  ).toBeVisible();
});

it("mobile TopNavV2 exposes the view-only cue on its icon-only visibility badge with tap and dismiss", async () => {
  mountHosted(`/a/${arts[0].id}`, true, undefined, [
    handler({
      access: "viewer",
      can: guestCan,
      capabilities: live,
      space: eng,
    }),
  ]);
  const mobileBar = await waitFor(() => {
    const el = document.querySelector(
      "[data-topnav-mobile]",
    ) as HTMLElement | null;
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  const mobileCue = await waitFor(() => {
    const el = mobileBar.querySelector(
      "[data-view-only-cue]",
    ) as HTMLElement | null;
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(mobileCue.tagName).toBe("BUTTON");
  expect(mobileCue).toBeVisible();
  // Icon-only geometry on mobile: label stays sr-only, preserving accessible name.
  expect(mobileCue).toHaveAccessibleName("Restricted");
  expect(mobileCue.querySelector(".sr-only")?.textContent).toBe("Restricted");
  const visibleClone = mobileCue.cloneNode(true) as HTMLElement;
  for (const el of visibleClone.querySelectorAll(".sr-only")) el.remove();
  expect(visibleClone.textContent?.trim() ?? "").toBe("");
  fireEvent.click(mobileCue);
  expect(
    (
      await screen.findAllByText(
        "You can view this, but you can't change its data.",
      )
    )[0],
  ).toBeInTheDocument();
  // Tap again dismisses the tooltip.
  fireEvent.click(mobileCue);
  await waitFor(() =>
    expect(
      screen.queryAllByText(
        "You can view this, but you can't change its data.",
      ),
    ).toHaveLength(0),
  );
  // Tap open, then blur dismisses.
  fireEvent.click(mobileCue);
  expect(
    (
      await screen.findAllByText(
        "You can view this, but you can't change its data.",
      )
    )[0],
  ).toBeInTheDocument();
  fireEvent.blur(mobileCue);
  await waitFor(() =>
    expect(
      screen.queryAllByText(
        "You can view this, but you can't change its data.",
      ),
    ).toHaveLength(0),
  );
});
