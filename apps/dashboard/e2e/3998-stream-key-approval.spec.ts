// #3998 Slice 3b: the stream key approval page (server-rendered, ported from
// the Design of Record, "3. CLI Browser-Confirm Approval") in a real browser:
// every state, 1280px and 390px, light and dark, no horizontal scroll, the
// Allowed/Blocked box and the verification code present. The page is rendered
// by the server's own renderer; the server tests cover the state machine.
// PNGs only when DESIGN_SHOTS_DIR is set.
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";

// Loaded by URL, not imported: the server's Worker types are not the
// dashboard's, and typechecking the page would drag all of apps/server in.
type KeyApprovalView = Record<string, unknown>;
const { renderKeyApproval } = (await import(
  new URL("../../server/src/bus/stream-key-page.ts", import.meta.url).href
)) as { renderKeyApproval: (v: KeyApprovalView) => string };

const OUT = process.env.DESIGN_SHOTS_DIR;
const nonce = "n0nce";
const common = {
  stream: "ci-build-logs",
  settingsUrl: "/settings/connections",
  nonce,
};

const VIEWS: { state: string; view: KeyApprovalView; text: RegExp }[] = [
  {
    state: "pending",
    text: /Approve write-only stream key\?/,
    view: {
      state: "pending",
      machine: "Leo's MacBook",
      stream: "ci-build-logs",
      instanceHost: "artifacts.example.com",
      userCode: "K7M4-9Q2P",
      label: "Leo's MacBook · ci-build-logs",
      userEmail: "leo@example.com",
      formAction: "/bus/stream-keys/approve/req1",
      csrf: "csrf",
      nonce,
    },
  },
  {
    state: "approved",
    text: /Stream key issued to your terminal/,
    view: { state: "approved", ...common },
  },
  {
    state: "expired",
    text: /This stream key request expired/,
    view: { state: "expired", ...common },
  },
  {
    state: "denied",
    text: /Stream key request denied/,
    view: { state: "denied", userCode: "K7M4-9Q2P", ...common },
  },
];

for (const w of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    for (const v of VIEWS) {
      test(`${v.state} at ${w}px in ${theme}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: w, height: w < 600 ? 844 : 800 });
        await page.setContent(renderKeyApproval(v.view));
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
  const evil = `"><img src=x onerror=window.__pwned=1>`;
  await page.setContent(
    renderKeyApproval({
      state: "pending",
      machine: evil,
      stream: "ci-build-logs",
      instanceHost: evil,
      userCode: "K7M4-9Q2P",
      label: evil,
      userEmail: evil,
      formAction: "/x",
      csrf: "c",
      nonce,
    }),
  );
  expect(await page.evaluate(() => "__pwned" in window)).toBe(false);
  await expect(page.locator("img")).toHaveCount(0);
});
