// Hosted P4 Task 9: a space's public-links setting in the Share panel (Design
// D9 / Q7, G68RE4oKC9pH3cgr v7): "Public" stays visible but disabled with the
// reason; an artifact that is already public keeps working.
import { R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { type HttpHandler, HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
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

const art = fixtures.artifacts.find((a) => a.title === "Landing page") as {
  id: string;
  title: string;
  visibility: string;
};
const full = {
  edit: true,
  share: true,
  setVisibility: true,
  delete: true,
  transfer: false,
  move: true,
  dataWrite: true,
};
const exec = {
  id: "SpExcNpQrSt3uVwX",
  kind: "shared",
  name: "Exec",
  publicLinks: false,
};
const eng = {
  id: "SpEngNpQrSt2uVwX",
  kind: "shared",
  name: "Engineering",
  publicLinks: true,
};
const serve = (a: object) =>
  http.get(`*${R.artifact(art.id)}`, () => HttpResponse.json({ ...art, ...a }));
const open = (overrides: HttpHandler[] = []) => {
  server.use(
    http.get("*/auth/providers", () =>
      HttpResponse.json({ mode: "direct", providers: [] }),
    ),
    ...overrides,
  );
  return mount(`${viewerPath(art.id)}?panel=open&tab=share`);
};
const expandShare = async () => {
  const btn = await screen.findByRole("button", { name: /^Manage access,/ });
  if (btn.getAttribute("aria-expanded") !== "true") fireEvent.click(btn);
};
const generalAccess = async () => {
  await expandShare();
  return screen.findByRole("combobox", { name: "General access" });
};
const REASON =
  "Sharing by link is off for Exec. A folder manager can turn it on.";

// Radix Select needs these in jsdom.
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.scrollIntoView ??= () => {};

it("Public stays visible but disabled in a public-off space, with the reason", async () => {
  open([
    serve({ access: "manager", space: exec, can: full, visibility: "team" }),
  ]);
  const select = await generalAccess();
  const pub = within(select).getByRole("option", {
    name: "Anyone with the link (Public)",
  });
  expect(pub).toBeDisabled();
  expect(screen.getByText(REASON)).toBeVisible();
  expect(
    within(select).getByRole("option", {
      name: "Restricted (only people added)",
    }),
  ).toBeEnabled();
  expect(
    within(select).getByRole("option", {
      name: "Team (anyone in Acme Artifacts)",
    }),
  ).toBeEnabled();
  // Sharing with people works as today.
  expect(screen.getByText("Add people")).toBeVisible();
  expect(screen.getByRole("button", { name: "Add" })).toBeVisible();
});

it("an artifact that's already public in a public-off space stays public: its link keeps working", async () => {
  open([
    serve({ access: "manager", space: exec, can: full, visibility: "public" }),
  ]);
  const select = await generalAccess();
  const pub = within(select).getByRole("option", {
    name: "Anyone with the link (Public)",
  });
  expect(select).toHaveValue("public");
  expect(pub).toBeEnabled();
  expect(screen.getByText(REASON)).toBeVisible();
});

it("no space (self-hosted): the Share panel is unchanged", async () => {
  open();
  const select = await generalAccess();
  expect(
    within(select).getByRole("option", {
      name: "Anyone with the link (Public)",
    }),
  ).toBeEnabled();
  expect(screen.queryByText(/A folder manager can turn it on\./)).toBeNull();
});

it("a public-on space: Public is available and no reason shows", async () => {
  open([
    serve({ access: "manager", space: eng, can: full, visibility: "team" }),
  ]);
  const select = await generalAccess();
  expect(
    within(select).getByRole("option", {
      name: "Anyone with the link (Public)",
    }),
  ).toBeEnabled();
  expect(screen.queryByText(/A folder manager can turn it on\./)).toBeNull();
});

it("a 403 public_links_off from a stale tab shows the copy and keeps the old visibility", async () => {
  open([
    serve({ access: "manager", space: eng, can: full, visibility: "team" }),
    http.patch(`*${R.artifact(art.id)}`, () =>
      HttpResponse.json(
        { error: { code: "public_links_off", message: "server text" } },
        { status: 403 },
      ),
    ),
  ]);
  const select = await generalAccess();
  fireEvent.change(select, { target: { value: "public" } });
  await findVisibleToast(
    "Sharing by link is off for this shared folder. A folder manager can turn it on.",
  );
  expect(screen.queryByText("server text")).toBeNull();
  await waitFor(() => expect(select).toHaveValue("team"));
});

it("people can be shared without visibility rights (share true, setVisibility false)", async () => {
  open([
    serve({
      access: "editor",
      space: eng,
      can: { ...full, setVisibility: false, delete: false, move: false },
    }),
  ]);
  await expandShare();
  expect(await screen.findByText("Add people")).toBeVisible();
  expect(screen.queryByRole("combobox", { name: "General access" })).toBeNull();
  expect(
    screen.queryByRole("option", { name: /Anyone with the link/ }),
  ).toBeNull();
});

it("an editor without share or setVisibility gets no editing controls in Share popover", async () => {
  server.use(
    serve({
      access: "editor",
      space: eng,
      can: {
        ...full,
        share: false,
        setVisibility: false,
        delete: false,
        move: false,
      },
    }),
  );
  mount(viewerPath(art.id));
  await screen.findAllByRole("heading", { name: art.title });
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
  const popover = await screen.findByRole("dialog", { name: "Share artifact" });
  expect(
    within(popover).getByRole("button", { name: "Copy link" }),
  ).toBeVisible();
  expect(
    within(popover).queryByRole("button", { name: /^Manage access,/ }),
  ).toBeNull();
  expect(within(popover).queryByText("Add people")).toBeNull();
  expect(
    within(popover).queryByRole("combobox", { name: "General access" }),
  ).toBeNull();
});

it("#2509: in a shared space Restricted keeps the space's wording; the others read the same everywhere", async () => {
  open([
    serve({ access: "manager", space: eng, can: full, visibility: "private" }),
  ]);
  const select = await generalAccess();
  const section = select.closest("section") as HTMLElement;
  expect(
    within(section).getByText(
      "People with access to Engineering, and anyone you add.",
    ),
  ).toBeVisible();
  expect(
    within(select).getByRole("option", {
      name: "Restricted (only people added)",
    }),
  ).toBeInTheDocument();
  expect(
    within(select).getByRole("option", {
      name: "Team (anyone in Acme Artifacts)",
    }),
  ).toBeInTheDocument();
  expect(
    within(select).getByRole("option", {
      name: "Anyone with the link (Public)",
    }),
  ).toBeInTheDocument();
});

it("#2509: a personal space's Restricted line is 'Only you and anyone you add can open it.'", async () => {
  open([
    serve({
      access: "owner",
      space: {
        id: "SpPerNpQrSt4uVwX",
        kind: "personal",
        name: "Personal",
        publicLinks: true,
      },
      can: full,
      visibility: "private",
    }),
  ]);
  const select = await generalAccess();
  const section = select.closest("section") as HTMLElement;
  expect(
    within(section).getByText("Only you and anyone you add can open it."),
  ).toBeVisible();
  expect(
    within(select).getByRole("option", {
      name: "Team (anyone in Acme Artifacts)",
    }),
  ).toBeInTheDocument();
});

it("#2509: self-hosted lines are General access's own", async () => {
  open();
  const select = await generalAccess();
  expect(
    within(select).getByRole("option", {
      name: "Restricted (only people added)",
    }),
  ).toBeInTheDocument();
});
