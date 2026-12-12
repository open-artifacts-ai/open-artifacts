// #4453 Slice 2: Settings › Notifications lists the member's iPhones (Apple
// Push) next to browser devices while `mobile.apns_push` is on, with a Remove
// button; with the flag off nothing is asked and nothing new shows.
import { R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { events, installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();
afterEach(() => {
  vi.unstubAllGlobals();
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
});

function serve(on: boolean, items: unknown[]) {
  const asked: string[] = [];
  const removed: string[] = [];
  server.use(
    http.get(`*${R.meApnsDevices}`, () => {
      asked.push("list");
      return HttpResponse.json({ items });
    }),
    http.delete("*/api/v1/me/push/apns/:id", ({ params }) => {
      removed.push(String(params.id));
      return new HttpResponse(null, { status: 204 });
    }),
    ...createHandlers({
      events,
      forYou: "mixed",
      flags: { "mobile.apns_push": on },
    }),
  );
  return { asked, removed };
}

const phone = (over: object = {}) => ({
  id: "ph_1",
  label: "Leo's iPhone",
  environment: "production",
  createdAt: "2026-12-10T10:00:00.000Z",
  lastSentAt: "2026-12-11T10:00:00.000Z",
  lastProviderStatus: 200,
  lastProviderReason: null,
  ...over,
});

const devices = () =>
  screen.findByRole(
    "region",
    { name: "Your devices" },
    { timeout: FIRST_LOAD_MS },
  );

describe("Settings > Notifications: iPhones (#4453)", () => {
  it("flag on: the iPhone is listed with its dates and a Remove that deletes it", async () => {
    const s = serve(true, [
      phone(),
      phone({
        id: "ph_2",
        label: "Test phone",
        environment: "sandbox",
        lastSentAt: null,
      }),
    ]);
    mount("/settings/notifications");
    const region = await devices();
    await within(region).findByText("Leo's iPhone");
    expect(within(region).getAllByText(/^Added /)).toHaveLength(2);
    expect(within(region).getByText(/^Last sent /)).toBeInTheDocument();
    // Sandbox is badged; production is not.
    expect(within(region).getAllByText("Sandbox")).toHaveLength(1);
    expect(within(region).queryByText("Production")).toBeNull();
    fireEvent.click(
      within(region).getByRole("button", { name: "Remove Leo's iPhone" }),
    );
    await waitFor(() => expect(s.removed).toEqual(["ph_1"]));
    await waitFor(() =>
      expect(within(region).queryByText("Leo's iPhone")).toBeNull(),
    );
    expect(within(region).getByText("Test phone")).toBeInTheDocument();
  });

  it("flag off: nothing is asked and no iPhone shows", async () => {
    const s = serve(false, [phone()]);
    mount("/settings/notifications");
    const region = await devices();
    expect(within(region).queryByText("Leo's iPhone")).toBeNull();
    expect(region.querySelector("[data-device='iphone']")).toBeNull();
    expect(s.asked).toEqual([]);
  });

  it("flag on: the iPhones show in a browser with no Web Push support, with no 'can't send' notice", async () => {
    serve(true, [phone()]);
    mount("/settings/notifications");
    const region = await devices();
    await within(region).findByText("Leo's iPhone");
    expect(
      within(region).queryByText(/can't send notifications yet/),
    ).toBeNull();
  });

  it("a blocked browser keeps its hint when an iPhone is listed", async () => {
    vi.stubGlobal("Notification", { permission: "denied" });
    vi.stubGlobal("PushManager", function PushManager() {});
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        register: async () => ({
          active: {},
          pushManager: { getSubscription: async () => null },
        }),
        getRegistration: async () => undefined,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });
    serve(true, [phone()]);
    mount("/settings/notifications");
    const region = await devices();
    await within(region).findByText("Leo's iPhone");
    expect(
      within(region).getByText("Your browser is blocking notifications."),
    ).toBeInTheDocument();
  });

  it("flag on before the secrets are set: GET is 404, the page shows no iPhones and asks once", async () => {
    const s = serve(true, []);
    let gets = 0;
    server.use(
      http.get(`*${R.meApnsDevices}`, () => {
        gets++;
        return HttpResponse.json(
          { error: { code: "not_found", message: "Not found" } },
          { status: 404 },
        );
      }),
    );
    mount("/settings/notifications");
    const region = await devices();
    await waitFor(() => expect(gets).toBe(1));
    expect(region.querySelector("[data-device='iphone']")).toBeNull();
    expect(s.asked).toEqual([]);
    expect(screen.queryByText(/Something went wrong/)).toBeNull();
    // retry: false, so no second request
    await waitFor(() => expect(gets).toBe(1));
  });
});
