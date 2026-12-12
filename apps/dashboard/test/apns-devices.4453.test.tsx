// #4453 Slice 2: Settings › Notifications lists the member's iPhones (Apple
// Push) next to browser devices while `mobile.apns_push` is on, with a Remove
// button; with the flag off nothing is asked and nothing new shows.
import { R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { events, installHarness, mount, server } from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();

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
});
