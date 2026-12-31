import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";

// #6148: Library @Assistant composer @-mention autocomplete menu (parity with
// artifact comments <MentionMenu>, upward anchoring on desktop & 390px mobile
// keyboard viewports, light & dark, hosted & self-hosted).
const FLAGS =
  "mock=bus&flags=agents.hosted_ai,ai.library_thread,ai.frontier_models";
const INSTALLS = [
  ["hosted", "&hosted=solo"],
  ["selfhosted", ""],
] as const;

const PROOF_DIR = process.env.OA_PROOF_DIR || "";

async function maybeShot(page: Page, name: string) {
  if (!PROOF_DIR) return;
  mkdirSync(PROOF_DIR, { recursive: true });
  await page.screenshot({ path: join(PROOF_DIR, name) });
}

async function openLibraryPanel(
  page: Page,
  installQs: string,
  colorScheme: "light" | "dark",
) {
  await page.emulateMedia({ colorScheme });
  await page.goto(`/?${FLAGS}${installQs}`);
  await page
    .getByRole("button", { name: /^Open Assistant/ })
    .first()
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const input = dialog.getByLabel("Message @Assistant");
  await expect(input).toBeVisible();
  return { dialog, input };
}

for (const [install, installQs] of INSTALLS) {
  test.describe(`Library @-mention menu (${install}) (#6148)`, () => {
    for (const theme of ["light", "dark"] as const) {
      test(`desktop 1280x800 (${theme}): opens above composer, keyboard + click selection, Escape & code/email exclusion`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        const { dialog, input } = await openLibraryPanel(
          page,
          installQs,
          theme,
        );

        await input.click();
        await input.type("@");

        const listbox = page.getByRole("listbox");
        await expect(listbox).toBeVisible();

        // Built-in Assistant first, then Roles before Connected local agents.
        const options = listbox.getByRole("option");
        await expect(options.first()).toContainText("@Assistant");
        const count = await options.count();
        expect(count).toBeGreaterThanOrEqual(2);
        const managerIdx = await options.evaluateAll((els) =>
          els.findIndex((el) => el.textContent?.includes("@manager")),
        );
        expect(managerIdx).toBeGreaterThan(0);

        // Anchors cleanly ABOVE the composer, fully inside viewport.
        const composeBox = await dialog
          .locator("form.oa-lib-compose")
          .boundingBox();
        const menuBox = await listbox.boundingBox();
        expect(composeBox).not.toBeNull();
        expect(menuBox).not.toBeNull();
        if (composeBox && menuBox) {
          expect(menuBox.y).toBeGreaterThanOrEqual(0);
          expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(
            composeBox.y + 1,
          );
          expect(menuBox.x).toBeGreaterThanOrEqual(0);
          expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(1280);
        }

        await maybeShot(page, `desktop-1280-${install}-${theme}-open.png`);

        // Clicking an option inside the body portal must work over Radix Dialog
        // without closing the dialog or losing textarea focus.
        await listbox.getByRole("option", { name: /@manager/ }).click();
        await expect(listbox).toBeHidden();
        await expect(dialog).toBeVisible();
        await expect(input).toHaveValue("@manager ");
        await expect(input).toBeFocused();
        await expect(
          dialog.locator('[data-oa-mirror] [data-oa-pill=""]'),
        ).toHaveText("@manager");
        await expect(
          dialog.getByRole("button", { name: "Who is notified" }),
        ).toBeVisible();

        if (install === "hosted" && theme === "light") {
          await maybeShot(
            page,
            `desktop-1280-${install}-${theme}-selected.png`,
          );
        }

        // Keyboard ArrowDown + Enter selects without submitting.
        await input.fill("");
        await input.type("Hey @m");
        await expect(listbox).toBeVisible();
        await input.press("Enter");
        await expect(listbox).toBeHidden();
        await expect(input).toHaveValue("Hey @manager ");
        await expect(dialog.locator(".oa-lib-bubble")).toHaveCount(0);

        // Escape dismisses MentionMenu without closing the Library dialog.
        await input.fill("@");
        await expect(listbox).toBeVisible();
        await input.press("Escape");
        await expect(listbox).toBeHidden();
        await expect(dialog).toBeVisible();

        // Does not open in email or inline/fenced code.
        for (const text of ["foo@bar", "`@m`", "```\n@m"]) {
          await input.fill(text);
          await expect(listbox).toHaveCount(0);
        }
      });

      test(`mobile 390x480 keyboard viewport (${theme}): anchors upward unclipped and tap-selects`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: 390, height: 480 });
        const { dialog, input } = await openLibraryPanel(
          page,
          installQs,
          theme,
        );

        await input.click();
        await input.type("@");

        const listbox = page.getByRole("listbox");
        await expect(listbox).toBeVisible();

        const composeBox = await dialog
          .locator("form.oa-lib-compose")
          .boundingBox();
        const menuBox = await listbox.boundingBox();
        expect(composeBox).not.toBeNull();
        expect(menuBox).not.toBeNull();
        if (composeBox && menuBox) {
          expect(menuBox.y).toBeGreaterThanOrEqual(0);
          expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(
            composeBox.y + 1,
          );
          expect(menuBox.x).toBeGreaterThanOrEqual(0);
          expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(390);
        }

        await maybeShot(page, `mobile-390x480-${install}-${theme}-open.png`);

        await listbox.getByRole("option", { name: /@manager/ }).click();
        await expect(listbox).toBeHidden();
        await expect(dialog).toBeVisible();
        await expect(input).toHaveValue("@manager ");
        await expect(
          dialog.locator('[data-oa-mirror] [data-oa-pill=""]'),
        ).toHaveText("@manager");

        if (install === "hosted" && theme === "light") {
          await maybeShot(
            page,
            `mobile-390x480-${install}-${theme}-selected.png`,
          );
        }
      });
    }

    if (install === "hosted") {
      test("mobile 390x844 full height (light): anchors upward cleanly", async ({
        page,
      }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        const { dialog, input } = await openLibraryPanel(
          page,
          installQs,
          "light",
        );
        await input.click();
        await input.type("@");
        const listbox = page.getByRole("listbox");
        await expect(listbox).toBeVisible();
        const composeBox = await dialog
          .locator("form.oa-lib-compose")
          .boundingBox();
        const menuBox = await listbox.boundingBox();
        expect(composeBox).not.toBeNull();
        expect(menuBox).not.toBeNull();
        if (composeBox && menuBox) {
          expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(
            composeBox.y + 1,
          );
        }
        await maybeShot(page, "mobile-390x844-hosted-light-open.png");
      });
    }
  });
}
