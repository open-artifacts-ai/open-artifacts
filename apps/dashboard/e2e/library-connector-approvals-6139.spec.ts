// #6139: Inline personal connector approvals in LibraryThreadAssistant (DoR gQGWxnVNPVXfYcJQ v3).
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";

const FLAG_ON =
  "flags=agents.hosted_ai,ai.library_thread,ai.connectors,slides.enabled";
const INSTALLS = [
  ["self-hosted", ""],
  ["hosted", "&hosted=team"],
] as const;
const shotsDir = process.env.OA_6139_SHOTS_DIR;

const pill = (page: Page) =>
  page.getByRole("button", { name: /^Open Assistant/ }).first();
const dialog = (page: Page) => page.getByRole("dialog");

async function setTheme(page: Page, theme: "light" | "dark") {
  await page.emulateMedia({ colorScheme: theme });
  await page.evaluate((t) => {
    document.documentElement.setAttribute("data-theme", t);
  }, theme);
}

async function openPanel(page: Page, url: string) {
  await page.goto(url);
  await pill(page).click();
  await expect(dialog(page)).toBeVisible();
}

async function maybeShot(page: Page, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({
    path: join(shotsDir, `${name}.png`),
    animations: "disabled",
  });
}

for (const [install, q] of INSTALLS) {
  test.describe(`Library connector approvals (${install})`, () => {
    test("renders pending read elicitation with Gmail tile, split Allow menu, and collapsed confirmation across 1280px and 390px light/dark", async ({
      page,
    }) => {
      for (const [vpName, viewport] of [
        ["1280", { width: 1280, height: 820 }],
        ["390", { width: 390, height: 800 }],
      ] as const) {
        await page.setViewportSize(viewport);
        for (const theme of ["light", "dark"] as const) {
          await openPanel(page, `/?${FLAG_ON}${q}&thread=approval-read`);
          await setTheme(page, theme);
          const panel = dialog(page);
          await expect(
            panel.getByText("Search your inbox for 'Q1 board memo'?"),
          ).toBeVisible();
          await expect(
            panel.locator('[data-connector-tile="gmail"]'),
          ).toBeVisible();
          await expect(panel.getByText("Read-only")).toBeVisible();

          await maybeShot(page, `${install}-pending-read-${vpName}-${theme}`);

          // Open split Allow menu and capture menu-open state.
          const caret = panel.getByRole("button", {
            name: "Choose allow duration",
          });
          await caret.click();
          await expect(
            panel.getByRole("menuitemradio", { name: /Allow for 1 hour/i }),
          ).toBeVisible();
          if (vpName === "1280" && theme === "light") {
            await maybeShot(page, `${install}-menu-open-1280-light`);
          }
          if (vpName === "390" && theme === "dark") {
            await maybeShot(page, `${install}-menu-open-390-dark`);
          }

          // Select Allow for 1 hour -> collapses cleanly with granted duration + resumed reply.
          await panel
            .getByRole("menuitemradio", { name: /Allow for 1 hour/i })
            .click();
          await expect(panel.getByText("Allowed for 1 hour")).toBeVisible();
          await expect(
            panel.getByText("Allowed Google Gmail read · for 1 hour"),
          ).toBeVisible();
          if (vpName === "1280" && theme === "light") {
            await maybeShot(page, `${install}-approved-1280-light`);
          }
        }
      }
    });

    test("renders single-run write approval (no 1h/always menu) across 1280px/390px light/dark and muted Denied / Expired cards", async ({
      page,
    }) => {
      for (const [vpName, viewport] of [
        ["1280", { width: 1280, height: 820 }],
        ["390", { width: 390, height: 800 }],
      ] as const) {
        await page.setViewportSize(viewport);
        for (const theme of ["light", "dark"] as const) {
          await openPanel(page, `/?${FLAG_ON}${q}&thread=approval-write`);
          await setTheme(page, theme);
          const panel = dialog(page);
          await expect(
            panel.getByText("Create event 'Q1 Board Review'?"),
          ).toBeVisible();
          await expect(
            panel.locator('[data-connector-tile="google-calendar"]'),
          ).toBeVisible();
          await expect(
            panel.getByText("Write action", { exact: true }),
          ).toBeVisible();
          // #6139 DoR v3: Write cards are strictly single-run ("This run only") with no 1h/always split menu.
          await expect(
            panel.getByText("This run only", { exact: true }),
          ).toBeVisible();
          await expect(
            panel.getByText(
              "Write actions always ask before running. Expires in 5 minutes.",
            ),
          ).toBeVisible();
          await expect(
            panel.getByRole("button", { name: "Choose allow duration" }),
          ).toHaveCount(0);
          await expect(
            panel.getByRole("button", { name: "Approve & create" }),
          ).toBeVisible();
          const dims = await panel
            .locator('.oa-lib-approval[data-approval-state="pending"]')
            .evaluate((el) => ({
              width: Math.round((el as HTMLElement).offsetWidth),
              height: Math.round((el as HTMLElement).offsetHeight),
            }));
          if (vpName === "1280") {
            expect(dims.width).toBe(512);
            expect(dims.height).toBeGreaterThanOrEqual(267);
            expect(dims.height).toBeLessThanOrEqual(268);
          } else {
            expect(dims.width).toBe(344);
            expect(dims.height).toBeGreaterThanOrEqual(298);
            expect(dims.height).toBeLessThanOrEqual(300);
          }
          if (vpName === "1280" && theme === "light") {
            await maybeShot(page, `${install}-pending-write-1280-light`);
          }
          if (vpName === "390" && theme === "dark") {
            await maybeShot(page, `${install}-pending-write-390-dark`);
          }
        }
      }

      // Approve single-run write -> collapses cleanly with "this run only" confirmation.
      await page.setViewportSize({ width: 1280, height: 820 });
      await openPanel(page, `/?${FLAG_ON}${q}&thread=approval-write`);
      await setTheme(page, "light");
      const panel = dialog(page);
      await panel.getByRole("button", { name: "Approve & create" }).click();
      await expect(panel.getByText("Approved", { exact: true })).toBeVisible();
      await expect(
        panel.getByText("Approved Google Calendar · this run only"),
      ).toBeVisible();

      // Deny -> transitions to muted Denied card.
      await openPanel(page, `/?${FLAG_ON}${q}&thread=approval-write`);
      await setTheme(page, "light");
      await panel.getByRole("button", { name: "Deny" }).click();
      await expect(panel.getByText("Denied", { exact: true })).toBeVisible();

      // Verify combined Denied + Expired states in dark mode as well.
      await openPanel(page, `/?${FLAG_ON}${q}&thread=approval-denied`);
      await setTheme(page, "dark");
      await expect(panel.getByText("Denied", { exact: true })).toBeVisible();
      await expect(panel.getByText("Expired", { exact: true })).toBeVisible();
      await maybeShot(page, `${install}-denied-expired-1280-dark`);
    });
  });
}
