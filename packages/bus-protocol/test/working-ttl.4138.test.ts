// #4138: a `working` status expires WORKING_STATUS_TTL_MS after its last
// refresh. Explicit timestamps only: no clock, no waits.
import { describe, expect, it } from "vitest";
import {
  WORKING_STATUS_TTL_MS,
  workingExpired,
  workingExpiresAt,
} from "../src/status.ts";

const T0 = 1_765_000_000_000;

describe("working status TTL (#4138)", () => {
  it("is 15 minutes", () => {
    expect(WORKING_STATUS_TTL_MS).toBe(900_000);
  });

  it("a fresh working status (< TTL) is not expired", () => {
    expect(workingExpired("working", T0, null, T0)).toBe(false);
    expect(
      workingExpired("working", T0, null, T0 + WORKING_STATUS_TTL_MS - 1),
    ).toBe(false);
  });

  it("a stale working status (>= TTL) is expired", () => {
    expect(
      workingExpired("working", T0, null, T0 + WORKING_STATUS_TTL_MS),
    ).toBe(true);
    expect(
      workingExpired(
        "working",
        T0,
        undefined,
        T0 + 4 * 3_600_000 + 36 * 60_000,
      ),
    ).toBe(true);
  });

  it("a refresh (seenAt) extends the TTL from the refresh, not the start", () => {
    const seen = T0 + 10 * 60_000;
    expect(workingExpiresAt("working", T0, seen)).toBe(
      seen + WORKING_STATUS_TTL_MS,
    );
    expect(
      workingExpired("working", T0, seen, T0 + WORKING_STATUS_TTL_MS),
    ).toBe(false);
    expect(
      workingExpired("working", T0, seen, seen + WORKING_STATUS_TTL_MS),
    ).toBe(true);
  });

  it("never expires other states or rows without a time", () => {
    for (const state of ["idle", "blocked", "waiting_on_owner", null])
      expect(
        workingExpired(state, T0, null, T0 + 86_400_000),
        String(state),
      ).toBe(false);
    expect(workingExpiresAt("working", null, null)).toBeNull();
    expect(workingExpiresAt("working", Number.NaN, undefined)).toBeNull();
  });
});
