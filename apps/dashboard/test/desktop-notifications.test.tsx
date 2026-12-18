import type { WorkspaceBridge } from "@oa/desktop-core";
import type { NotificationPrefs } from "@oa/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DesktopNotifications } from "../src/settings/DesktopNotifications";
import { installClock, settle } from "./clock";

installClock();
const prefs: NotificationPrefs = {
  needsYou: { inApp: true, browser: true },
  updates: { inApp: true, browser: false },
  browserAllAsks: false,
  lockScreenDetail: false,
  timeZone: "America/New_York",
  quietHours: null,
};
const card = (
  api: Partial<WorkspaceBridge>,
  overrides: Partial<NotificationPrefs> = {},
) => (
  <DesktopNotifications
    className=""
    bridge={{ isDesktop: true, ...api } as WorkspaceBridge}
    prefs={{ ...prefs, ...overrides }}
  />
);

it("keeps guidance on older Desktop and hides tests on explicit native refusal", async () => {
  const view = render(card({}));
  expect(screen.getByText(/Check/)).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
  for (const status of ["blocked", "unavailable"] as const) {
    view.rerender(
      card({
        notificationStatus: async () => status,
        testNotification: vi.fn(),
      }),
    );
    await settle();
    expect(
      screen.getByText(
        status === "blocked"
          ? "Open Artifacts notifications are off"
          : "Desktop notifications unavailable",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  }
});

it("prevents duplicate tests and restores retry on timeout", async () => {
  const testNotification = vi.fn(() => new Promise<"requested">(() => {}));
  render(card({ testNotification }));
  const button = screen.getByRole("button");
  fireEvent.click(button);
  fireEvent.click(button);
  expect(button).toHaveTextContent("Sending…");
  expect(testNotification).toHaveBeenCalledTimes(1);
  await settle(5000);
  expect(button).toHaveTextContent("Try again");
});

it("resumes after overnight quiet hours in the saved zone and after a pause", async () => {
  vi.setSystemTime(new Date("2026-01-02T12:29:59Z"));
  const bridge = { testNotification: vi.fn() };
  const view = render(
    card(bridge, { quietHours: { start: "22:00", end: "07:30" } }),
  );
  expect(screen.getByText(/Quiet hours are on/)).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
  await settle(1000);
  expect(screen.getByRole("button")).toBeInTheDocument();
  view.rerender(
    card(bridge, { pausedUntil: new Date(Date.now() + 2000).toISOString() }),
  );
  expect(screen.queryByRole("button")).toBeNull();
  await settle(2000);
  expect(screen.getByRole("button")).toBeInTheDocument();
});
