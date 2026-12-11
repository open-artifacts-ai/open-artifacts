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
});
