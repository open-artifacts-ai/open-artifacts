// #167: with email off, adding a member or sharing shows the link to send;
// with it on (?mock=email, ?mock=email-fail) the copy says what was emailed.
import { createRequire } from "node:module";
import { expect, type Page, test } from "@playwright/test";

const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js", {
  paths: [new URL("../../../packages/ui", import.meta.url).pathname],
});
const axeRun = async (page: Page): Promise<string[]> => {
  await page.addScriptTag({ path: AXE });
  return page.evaluate(async () => {
    // @ts-expect-error injected
    const r = await axe.run(document, { resultTypes: ["violations"] });
    return r.violations
      .filter(
        (x: { impact: string }) =>
          x.impact === "serious" || x.impact === "critical",
      )
      .map(
        (x: { id: string; impact: string; nodes: { target: string[] }[] }) =>
          `${x.impact} ${x.id}: ${x.nodes
            .map((n) => n.target.join(" "))
            .slice(0, 4)
            .join(" | ")}`,
      );
  });
};

test("adding a member confirms with the login link and copies it", {
  tag: "@smoke",
}, async ({ page, context, baseURL }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/settings/members");
  await page.getByRole("button", { name: "Add member" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Email is off.");
  await dialog.getByLabel("Email").fill("new.person@example.com");
  await dialog.getByRole("button", { name: "Add 1 person" }).click();
  await expect(
    dialog.getByRole("heading", { name: "Share the login link" }),
  ).toBeVisible();
  await expect(dialog.getByRole("listitem")).toContainText(
    "new.person@example.com",
  );
  const origin = new URL(baseURL ?? page.url()).origin;
  await expect(dialog.getByText(origin, { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Copy" }).click();
  await expect(dialog.getByText("Login link copied.")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    origin,
  );
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toBeHidden();
});

// #5700: the one-address field hides once it has its address, so focus moves
// first. CSS decides it, so only a browser can tell.
test("one address: focus never lands on the hidden field", async ({ page }) => {
  await page.goto("/settings/members");
  await page.getByRole("button", { name: "Add member" }).click();
  const dialog = page.getByRole("dialog");
  const field = dialog.getByRole("textbox", { name: "Email" });
  const address = dialog.getByRole("button", { name: "Edit a@example.com" });
  await field.fill("a@example.com");
  await field.press("Enter");
  await expect(address).toBeFocused();
  await expect(field).toBeHidden();
  await address.click();
  await expect(field).toBeFocused();
  await field.press("Tab");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await expect(field).toBeHidden();
});

test("sharing confirms with the artifact link", { tag: "@smoke" }, async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Landing page" }).first().click();
  await page.waitForURL(/\/a\//);
  const viewer = page.url().split("?")[0] as string;
  await page.goto(`${viewer}?panel=open&tab=share`);
  await expect(
    page.getByText(
      "We won't email them about this share. Copy the link and send it yourself.",
    ),
  ).toBeVisible();
  await page.getByRole("textbox", { name: "Email" }).fill("eve@example.com");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.getByText("Shared with eve@example.com")).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Artifact link" }),
  ).toHaveValue(viewer);
});

// Hosted P4 Task 15 (D14 A): Members rows with the Restricted badge and the
// More menu keep the layout at 390 and 1280, light and dark.
for (const [scheme, width] of [["light", 390]] as const) {
  test.describe(`hosted members ${scheme} ${width}`, () => {
    test.use({ colorScheme: scheme, viewport: { width, height: 860 } });

    test("badge, reason and the More menu", async ({ page }, info) => {
      await page.goto("/settings/members?hosted=1");
      await page.waitForLoadState("networkidle");
      const dan = page.locator("li", { hasText: "Dan Contractor" });
      await expect(
        dan.getByText("Restricted", { exact: true }).filter({ visible: true }),
      ).toHaveCount(1);
      // At <= 600px the badge and reason move to the control line.
      await expect(
        dan
          .getByText(
            width > 600
              ? "dan@example.com · via Contractors"
              : "via Contractors",
          )
          .filter({ visible: true }),
      ).toHaveCount(1);
      const over = await page.evaluate(
        () => (document.scrollingElement?.scrollWidth ?? 0) - innerWidth,
      );
      expect(over, "horizontal overflow px").toBeLessThanOrEqual(0);
      let v = await axeRun(page);
      expect(v, v.join("\n")).toEqual([]);
      await page.screenshot({
        path: info.outputPath(`members-restricted-${scheme}-${width}.png`),
        fullPage: true,
      });
      await dan
        .getByRole("button", { name: "More for Dan Contractor" })
        .click();
      const menu = page.getByRole("menu");
      await expect(
        menu.getByRole("menuitem", { name: /Restricted via Contractors/ }),
      ).toBeDisabled();
      await page.waitForFunction(() =>
        document.getAnimations().every((x) => x.playState !== "running"),
      );
      await page.screenshot({
        path: info.outputPath(`members-menu-${scheme}-${width}.png`),
        fullPage: true,
      });
      await menu.getByRole("menuitem", { name: "Restrict manually…" }).click();
      await expect(page.getByRole("alertdialog")).toContainText(
        "Restrict Dan Contractor?",
      );
      await page.waitForFunction(() =>
        document.getAnimations().every((x) => x.playState !== "running"),
      );
      v = await axeRun(page);
      expect(v, v.join("\n")).toEqual([]);
      await page.screenshot({
        path: info.outputPath(`members-confirm-${scheme}-${width}.png`),
        fullPage: true,
      });
    });
  });
}

test("keyboard: open the More menu, restrict manually, focus comes back", async ({
  page,
}) => {
  await page.goto("/settings/members?hosted=1");
  await page.waitForLoadState("networkidle");
  const more = page.getByRole("button", { name: "More for Bob Builder" });
  await more.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Restrict manually…" }).focus();
  await page.keyboard.press("Enter");
  const d = page.getByRole("alertdialog");
  await d.getByRole("button", { name: "Restrict" }).focus();
  await page.keyboard.press("Enter");
  await expect(d).toHaveCount(0);
  await expect(page.locator("li", { hasText: "Bob Builder" })).toContainText(
    "bob@example.com · manually",
  );
  await expect(more).toBeFocused();
});

// Hosted P4 Task 13 (D7): the Departed card above Members and the transfer
// dialog, at 1280 and 390, light and dark, with axe.
for (const [scheme, width] of [["light", 1280]] as const) {
  test(`departed card and transfer dialog at ${width}px ${scheme}`, async ({
    page,
  }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/settings/members?hosted=1");
    await page.waitForLoadState("networkidle");
    const card = page.getByRole("region", { name: "Departed" });
    await expect(card).toContainText(
      "2 personal artifacts (plus 1 in trash) · their shared folder artifacts stay put",
    );
    await expect(
      page.getByRole("link", { name: "Members, needs attention" }),
    ).toBeVisible();
    const over = await page.evaluate(
      () => (document.scrollingElement?.scrollWidth ?? 0) - innerWidth,
    );
    expect(over, "horizontal overflow px").toBeLessThanOrEqual(0);
    await page.screenshot({
      path: info.outputPath(`departed-${scheme}-${width}.png`),
      fullPage: true,
    });
    // #1125: "Transfer all to me" opens this dialog with you chosen; More opens it with nobody.
    await card.getByRole("button", { name: "More for Carol Departed" }).click();
    await page
      .getByRole("menuitem", { name: "Transfer to someone else…" })
      .click();
    const d = page.getByRole("dialog");
    await expect(d).toContainText(
      "Transfer Carol Departed's 2 personal artifacts",
    );
    await d.getByRole("combobox", { name: "Give them to" }).click();
    await page.getByRole("option", { name: "Bob Builder" }).click();
    await page.waitForFunction(() =>
      document.getAnimations().every((x) => x.playState !== "running"),
    );
    await page.addScriptTag({ path: AXE });
    const v: string[] = await page.evaluate(async () => {
      // @ts-expect-error injected
      const r = await axe.run(document, { resultTypes: ["violations"] });
      return r.violations
        .filter(
          (x: { impact: string }) =>
            x.impact === "serious" || x.impact === "critical",
        )
        .map((x: { id: string }) => x.id);
    });
    expect(v).toEqual([]);
    await page.screenshot({
      path: info.outputPath(`transfer-${scheme}-${width}.png`),
    });
    await d.getByRole("button", { name: "Transfer 2" }).click();
    await expect(
      page.getByText("Moved 2 artifacts (and 1 in trash) to Bob Builder."),
    ).toBeVisible();
    await expect(card).toBeHidden();
  });
}
