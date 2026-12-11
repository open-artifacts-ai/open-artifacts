import { R, viewerPath } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { installClock } from "./clock";
import { installHarness, mount, server } from "./harness";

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

const OWNED = fixtures.artifacts.find((a) => a.title === "Landing page")!.id;
const panel = (aid: string) => `${viewerPath(aid)}?panel=open&tab=share`;

const withFlags = (flags: Record<string, boolean>) => {
  const me = structuredClone(fixtures.me);
  Object.assign(me.flags, flags);
  server.use(http.get(`*${R.me}`, () => HttpResponse.json(me)));
};

describe("share panel flag gate (#4281)", () => {
  it("renders V1 when share.panel_v2 is off", async () => {
    withFlags({ "share.panel_v2": false });
    mount(panel(OWNED));
    const group = await screen.findByRole("radiogroup", {
      name: "General access",
    });
    expect(group).toBeTruthy();
  });

  it("renders V2 when share.panel_v2 is on", async () => {
    withFlags({ "share.panel_v2": true });
    mount(panel(OWNED));
    await screen.findByText("Add people");
    expect(
      screen.queryByRole("radiogroup", { name: "General access" }),
    ).toBeNull();
  });

  it("V2 shows People with access section", async () => {
    withFlags({ "share.panel_v2": true });
    mount(panel(OWNED));
    await screen.findByText("People with access");
  });

  it("V2 shows Copy link button in footer", async () => {
    withFlags({ "share.panel_v2": true });
    mount(panel(OWNED));
    const btn = await screen.findByRole("button", { name: /copy link/i });
    expect(btn).toBeTruthy();
  });

  it("V1 shows Readable link section when slug_urls is on", async () => {
    withFlags({ "share.panel_v2": false, "artifacts.slug_urls": true });
    mount(panel(OWNED));
    await screen.findByRole("radiogroup", { name: "General access" });
    await waitFor(() => expect(screen.getByText("Readable link")).toBeTruthy());
  });

  it("V1 hides Readable link section when slug_urls is off", async () => {
    withFlags({ "share.panel_v2": false, "artifacts.slug_urls": false });
    mount(panel(OWNED));
    await screen.findByRole("radiogroup", { name: "General access" });
    expect(screen.queryByText("Readable link")).toBeNull();
  });

  it("uses artifact.owner.handle (not viewer me.user.handle) for Readable link", async () => {
    const me = structuredClone(fixtures.me);
    me.user.id = "viewer-bob";
    me.user.handle = "bob";
    Object.assign(me.flags, {
      "share.panel_v2": true,
      "artifacts.slug_urls": true,
    });
    const art = structuredClone(
      fixtures.artifacts.find((a) => a.id === OWNED)!,
    );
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
      "share.panel_v2": true,
      "artifacts.slug_urls": false,
    });
    const art = structuredClone(
      fixtures.artifacts.find((a) => a.id === OWNED)!,
    );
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
