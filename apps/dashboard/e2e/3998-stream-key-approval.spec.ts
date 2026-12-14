// #3998 Slice 3b: the stream key approval page (server-rendered, ported from
// the Design of Record, "3. CLI Browser-Confirm Approval") in a real browser:
// every state, 1280px and 390px, light and dark, no horizontal scroll, the
// Allowed/Blocked box and the verification code present. The page is rendered
// by the server's own renderer; the server tests cover the state machine.
// PNGs only when DESIGN_SHOTS_DIR is set.
import { mkdirSync, readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const OUT = process.env.DESIGN_SHOTS_DIR;

// Pages rendered by the server's renderer, saved under e2e/fixtures/stream-key-approval
// (the dashboard does not read the server's files).
const page_ = (name: string) =>
  readFileSync(
    new URL(`./fixtures/stream-key-approval/${name}.html`, import.meta.url),
    "utf8",
  );

const VIEWS: { state: string; text: RegExp }[] = [
  { state: "pending", text: /Approve write-only stream key\?/ },
  { state: "approved", text: /Stream key issued to your terminal/ },
  { state: "expired", text: /This stream key request expired/ },
  { state: "denied", text: /Stream key request denied/ },
];

for (const w of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    for (const v of VIEWS) {
      test(`${v.state} at ${w}px in ${theme}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: w, height: w < 600 ? 844 : 800 });
        await page.setContent(page_(v.state));
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(
          v.text,
        );
        // Nothing scrolls sideways.
        const over = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        expect(over).toBeLessThanOrEqual(0);
        // The theme tokens apply: the page background is the token, not white/black by accident.
        const bg = await page.evaluate(
          () => getComputedStyle(document.body).backgroundColor,
        );
        expect(bg).toBe(
          theme === "light" ? "rgb(238, 240, 243)" : "rgb(19, 21, 24)",
        );
        if (v.state === "pending") {
          await expect(page.getByText("K7M4-9Q2P")).toBeVisible();
          await expect(page.getByText("Allowed:")).toBeVisible();
          await expect(page.getByText("Blocked:")).toBeVisible();
          await expect(page.getByLabel(/Key label/)).toHaveValue(
            "Leo's MacBook · ci-build-logs",
          );
          await expect(
            page.getByRole("button", { name: "Approve & issue key" }),
          ).toBeVisible();
          await expect(
            page.getByRole("button", { name: "Deny" }),
          ).toBeVisible();
        }
        if (OUT) {
          mkdirSync(OUT, { recursive: true });
          await page.locator(".confirm-card").screenshot({
            path: `${OUT}/approval-${v.state}-${w}-${theme}.png`,
          });
        }
      });
    }
  }
}

test("hostile values are escaped, not rendered", async ({ page }) => {
  await page.setContent(page_("hostile"));
  expect(await page.evaluate(() => "__pwned" in window)).toBe(false);
  await expect(page.locator("img")).toHaveCount(0);
});
