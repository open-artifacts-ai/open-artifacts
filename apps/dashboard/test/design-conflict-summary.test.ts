import { expect, it } from "vitest";
import { conflictFieldSummary } from "../src/viewer/panels/DesignProperties";

it("names an HTML Artboard file by its path and never prints its body", () => {
  expect(conflictFieldSummary("html.checkout", "<p>big body</p>")).toBe(
    "artboards/checkout.html changed",
  );
  expect(conflictFieldSummary("layout", null)).toBe("Canvas layout changed");
});
