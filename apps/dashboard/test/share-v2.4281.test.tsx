import { R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { installClock } from "./clock";
import { installHarness, lastClient, mount, server } from "./harness";

vi.mock("../src/viewer/bridge", () => ({
  createBridge: () => ({
    dispose: vi.fn(),
    requestThumbnail: vi.fn(),
    setTheme: vi.fn(),
    setArtifact: vi.fn(),
  }),
}));

installHarness();
installClock();

Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.scrollIntoView ??= () => {};

const landing = fixtures.artifacts.find((a) => a.title === "Landing page");
if (!landing) throw new Error("Missing Landing page fixture");
const OWNED = landing.id;
const panel = (aid: string) => `${viewerPath(aid)}?panel=open&tab=share`;

const withFlags = (flags: Record<string, boolean>) => {
  const me = structuredClone(fixtures.me);
  Object.assign(me.flags, flags);
  server.use(http.get(`*${R.me}`, () => HttpResponse.json(me)));
};

describe("share panel V2 (#4281)", () => {
  it("renders unified Share V2 unconditionally", async () => {
    mount(panel(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: /Manage access/ }),
    );
    await screen.findByText("Add people");
    expect(
      screen.queryByRole("radiogroup", { name: "General access" }),
    ).toBeNull();
  });

  it("V2 shows People with access section", async () => {
    mount(panel(OWNED));
    await screen.findByText("People with access");
  });

  it("V2 shows Copy link button in footer", async () => {
    mount(panel(OWNED));
    const btn = await screen.findByRole("button", { name: /copy link/i });
    expect(btn).toBeTruthy();
  });

  it("focuses the slug and associates its validation error", async () => {
    withFlags({ "artifacts.slug_urls": true });
    const art = structuredClone(landing);
    art.owner.handle = "leo";
    art.slug = "q4-plan";
    server.use(http.get(`*${R.artifact(OWNED)}`, () => HttpResponse.json(art)));
    mount(panel(OWNED));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const input = screen.getByRole("textbox", { name: "Readable link slug" });
    expect(input).toHaveFocus();
    expect(input).toHaveValue(art.slug);
    fireEvent.change(input, { target: { value: "bad--link" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toBeInvalid();
    expect(input).toHaveAccessibleDescription(/Use lowercase letters/);
    fireEvent.change(input, { target: { value: "new-link" } });
    expect(input).toBeValid();
    expect(input).not.toHaveAttribute("aria-describedby");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.getByTitle("/@leo/q4-plan")).toBeInTheDocument();
  });

  it("uses artifact.owner.handle (not viewer me.user.handle) for Readable link", async () => {
    const me = structuredClone(fixtures.me);
    me.user.id = "viewer-bob";
    me.user.handle = "bob";
    Object.assign(me.flags, {
      "artifacts.slug_urls": true,
    });
    const art = structuredClone(landing);
    art.owner = {
      id: "owner-alice",
      email: "alice@acme.com",
      name: "Alice",
      handle: "alice",
    };
    art.slug = "q4-plan";
    server.use(
      http.get(`*${R.me}`, () => HttpResponse.json(me)),
      http.get(`*${R.artifact(OWNED)}`, () => HttpResponse.json(art)),
    );
    mount(panel(OWNED));
    await screen.findByText("Readable link");
    expect(screen.getByText("/@alice/")).toBeTruthy();
    expect(screen.queryByText("/@bob/")).toBeNull();
  });

  it("V2 footer hides /@handle/slug and copies /a/:id when artifacts.slug_urls is off", async () => {
    const me = structuredClone(fixtures.me);
    me.user.handle = "alice";
    Object.assign(me.flags, {
      "artifacts.slug_urls": false,
    });
    const art = structuredClone(landing);
    art.slug = "q4-plan";
    server.use(
      http.get(`*${R.me}`, () => HttpResponse.json(me)),
      http.get(`*${R.artifact(OWNED)}`, () => HttpResponse.json(art)),
    );
    mount(panel(OWNED));
    await screen.findByText("People with access");
    expect(screen.queryByText(/\/@alice\/q4-plan/)).toBeNull();
  });
});

it("keeps General access, comments and live data responsive while the first PATCH is in flight", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  let writes = 0;
  const art = {
    ...landing,
    visibility: "private",
    comments: true,
    capabilities: { db: true, storage: false, viewer: false },
  };
  server.use(
    http.get(`*${R.artifact(OWNED)}`, () => {
      reads++;
      return HttpResponse.json(art);
    }),
    http.patch(`*${R.artifact(OWNED)}`, async ({ request }) => {
      writes++;
      await gate;
      Object.assign(art, await request.json());
      return HttpResponse.json(art);
    }),
  );
  mount(panel(OWNED));
  const visibility = await screen.findByRole("combobox", {
    name: "General access",
  });
  const comments = screen.getByRole("combobox", { name: "Who can comment" });
  const data = screen.getByRole("switch", { name: "Shared page data" });
  const before = reads;
  fireEvent.change(visibility, { target: { value: "team" } });
  await waitFor(() => expect(visibility).toHaveValue("team"));
  expect(visibility).toBeEnabled();
  expect(comments).toBeEnabled();
  fireEvent.change(comments, { target: { value: "nobody" } });
  fireEvent.click(data);
  await waitFor(() => expect(data).not.toBeChecked());
  expect(comments).toHaveValue("nobody");
  expect(writes).toBe(1);
  release();
  await waitFor(() => expect(lastClient.isMutating()).toBe(0));
  expect(writes).toBe(3);
  expect(reads).toBe(before);
  expect(visibility).toHaveValue("team");
  expect(comments).toHaveValue("nobody");
  expect(data).not.toBeChecked();
});

describe("ShareV2 guest read-only notices (#5619)", () => {
  const guestShare = {
    email: "gus@elsewhere.test",
    role: "editor",
    guest: true,
    createdAt: "2026-10-01T00:00:00.000Z",
  };

  it("shows view-only guest tooltip and label when guests_read_only is on (hosted)", async () => {
    const hostedMe = structuredClone(fixtures.me);
    hostedMe.instance.features = ["guests_read_only"];
    server.use(
      http.get(`*${R.me}`, () => HttpResponse.json(hostedMe)),
      http.get(`*${R.shares(OWNED)}`, () => HttpResponse.json([guestShare])),
    );
    mount(panel(OWNED));
    fireEvent.click(
      await screen.findByRole("button", { name: /Manage access/ }),
    );
    expect(
      await screen.findByText("Guest · views until they join"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: "Why guests are view-only until they join",
      }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "We won't email them about this share. Copy the link and send it yourself.",
      ),
    ).toBeVisible();
  });

  it("hides view-only guest tooltip and guidance on self-hosted (no guests_read_only)", async () => {
    const selfHostedMe = structuredClone(fixtures.me);
    selfHostedMe.instance.features = [];
    server.use(
      http.get(`*${R.me}`, () => HttpResponse.json(selfHostedMe)),
      http.get(`*${R.shares(OWNED)}`, () => HttpResponse.json([guestShare])),
    );
    mount(panel(OWNED));
    expect(await screen.findByText("Guest")).toBeVisible();
    expect(screen.queryByText("Guest · views until they join")).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: "Why guests are view-only until they join",
      }),
    ).toBeNull();
    expect(
      screen.queryByText(
        "Teammates get instant access; outside emails join as view-only guests.",
      ),
    ).toBeNull();
  });
});
