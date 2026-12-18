import type { Me, PlanView } from "@oa/shared";
import { screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { isHostedSolo } from "../src/spaces/solo";
import { installHarness, mountHosted } from "./harness";

installHarness();

// Radix Checkbox measures itself; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const solo = (trialEndsAt: string | null): PlanView => ({
  tier: "solo",
  status: "active",
  trialEndsAt,
  graceUntil: null,
  creatorsThisMonth: 1,
  readOnly: false,
  reason: "solo",
});
const TRIAL = solo(null);
it("Solo has no shared setup prompts or empty section", async () => {
  mountHosted("/", { billing: TRIAL, noSharedSpaces: true });
  await screen.findByRole("navigation", { name: "My Artifacts" });
  expect(
    screen.queryByRole("navigation", { name: "Shared folders" }),
  ).toBeNull();
  expect(screen.queryByText(/Spaces come with Team|Set up spaces/i)).toBeNull();
});
it("isHostedSolo", () => {
  const me = (hosted: boolean, b: Partial<PlanView> | null, role = "owner") =>
    ({
      user: { role },
      auth: null,
      instance: { hosted, ...(b ? { billing: { ...TRIAL, ...b } } : {}) },
    }) as unknown as Me;
  expect(isHostedSolo(me(true, {}))).toBe(true);
  expect(isHostedSolo(me(true, { tier: "free" }))).toBe(true);
  expect(isHostedSolo(me(true, { tier: "team" }))).toBe(false);
  expect(isHostedSolo(me(true, { tier: "trial" }))).toBe(false);
  expect(isHostedSolo(me(false, {}))).toBe(false);
  expect(isHostedSolo(me(true, null))).toBe(false);
  expect(isHostedSolo(null)).toBe(false);
});
