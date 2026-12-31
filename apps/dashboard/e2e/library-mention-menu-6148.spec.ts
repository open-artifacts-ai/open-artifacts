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

        // Strict prefix filtering: @m matches @manager and @memory, NOT @oa-manager.
        await input.fill("");
        await input.type("Hey @m");
        await expect(listbox).toBeVisible();
        const mOptions = await listbox.getByRole("option").allTextContents();
        expect(mOptions.some((t) => t.includes("@manager"))).toBe(true);
        expect(mOptions.some((t) => t.includes("@oa-manager"))).toBe(false);

        // Keyboard Enter selects without submitting.
        await input.press("Enter");
        await expect(listbox).toBeHidden();
        await expect(input).toHaveValue("Hey @manager ");
        await expect(dialog.locator(".oa-lib-bubble")).toHaveCount(0);

        // Mid-token caret replacement: Hey @ma|n please + Tab -> Hey @manager please.
        await input.fill("Hey @man please");
        for (let i = 0; i < 8; i++) {
          await input.press("ArrowLeft");
        }
        await expect(
          listbox.getByRole("option", { name: /@manager/ }),
        ).toBeVisible();
        await input.press("Tab");
        await expect(listbox).toBeHidden();
        await expect(input).toHaveValue("Hey @manager please");

        // Mid-token dotted suffix: Hey @ma|.dev please + Tab -> Hey @manager please.
        await input.fill("Hey @ma.dev please");
        for (let i = 0; i < 11; i++) {
          await input.press("ArrowLeft");
        }
        await expect(
          listbox.getByRole("option", { name: /@manager/ }),
        ).toBeVisible();
        await input.press("Tab");
        await expect(listbox).toBeHidden();
        await expect(input).toHaveValue("Hey @manager please");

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

      test(`mobile 390x480 keyboard viewport (${theme}): anchors upward unclipped, 44px touch targets, and tap-selects`, async ({
        browser,
      }) => {
        const context = await browser.newContext({
          viewport: { width: 390, height: 480 },
          hasTouch: true,
          isMobile: true,
          colorScheme: theme,
        });
        const page = await context.newPage();
        try {
          const { dialog, input } = await openLibraryPanel(
            page,
            installQs,
            theme,
          );

          await input.tap();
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

          // Every option row must reserve >= 44px independent touch height.
          const optionBoxes = await listbox
            .getByRole("option")
            .evaluateAll((els) =>
              els.map((el) => {
                const r = el.getBoundingClientRect();
                return { y: r.y, height: r.height };
              }),
            );
          expect(optionBoxes.length).toBeGreaterThanOrEqual(3);
          for (const box of optionBoxes) {
            expect(box.height).toBeGreaterThanOrEqual(44);
          }
          for (let i = 1; i < optionBoxes.length; i++) {
            const prevCenter =
              optionBoxes[i - 1].y + optionBoxes[i - 1].height / 2;
            const curCenter = optionBoxes[i].y + optionBoxes[i].height / 2;
            expect(curCenter - prevCenter).toBeGreaterThanOrEqual(44);
          }

          await maybeShot(page, `mobile-390x480-${install}-${theme}-open.png`);

          // Real touch tap() selects @manager, preserves focus, and places caret at 9.
          await listbox.getByRole("option", { name: /@manager/ }).tap();
          await expect(listbox).toBeHidden();
          await expect(dialog).toBeVisible();
          await expect(input).toHaveValue("@manager ");
          await expect(input).toBeFocused();
          const caretPos = await input.evaluate(
            (el: HTMLTextAreaElement) => el.selectionStart,
          );
          expect(caretPos).toBe(9);
          await expect(
            dialog.locator('[data-oa-mirror] [data-oa-pill=""]'),
          ).toHaveText("@manager");

          if (install === "hosted" && theme === "light") {
            await maybeShot(
              page,
              `mobile-390x480-${install}-${theme}-selected.png`,
            );
          }
        } finally {
          await context.close();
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
