// #3565 Slice 1: invited people in @-mentions (desktop + phone, light + dark).
import { expect, test } from "@playwright/test";

const ID = "Cd5fGhJkLm6nPqRs";

const openComments = async (page: import("@playwright/test").Page) => {
  const col = page.getByRole("complementary", { name: "Comments" });
  const toggle = page.getByRole("button", { name: /^Comments/ });
  await expect(toggle).toBeVisible();
  if (!(await col.isVisible())) await toggle.click();
  await expect(col).toBeVisible();
  return col;
};

test("desktop light: @pablo shows full address + Invited badge, amber composer pill, and posted hover card", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/a/${ID}`);

  const col = await openComments(page);
  const box = col.getByRole("textbox", { name: "Comment on the whole page" });
  await box.click();
  await box.fill("Can you check the numbers, @pablo");

  const menu = page.getByRole("listbox", { name: "Agents and people" });
  await expect(menu).toBeVisible();
  const pabloOpt = menu.getByRole("option", { name: /pablo\.reyes@mit\.edu/ });
  await expect(pabloOpt).toBeVisible();
  await expect(pabloOpt.locator("[data-invited-badge]")).toHaveText("Invited");
  await expect(pabloOpt).toContainText("Hasn't signed in · gets an email");
  await expect(pabloOpt.locator("[data-avatar]")).toHaveAttribute(
    "data-invited",
    "true",
  );

  await pabloOpt.click();
  await expect(box).toHaveValue(
    "Can you check the numbers, @pablo.reyes@mit.edu ",
  );
  await expect(col.locator('[data-oa-pill="invited"]')).toHaveText(
    "@pablo.reyes@mit.edu",
  );
  await expect(col.locator("[data-invited-note]")).toContainText(
    "pablo.reyes@mit.edu hasn't signed in yet. They'll get this by email and can read it once they sign in.",
  );
  await expect(col).not.toContainText("Will notify pablo.reyes@mit.edu");

  await col.getByRole("button", { name: "Comment", exact: true }).click();
  const postedChip = col.getByRole("button", { name: "@pablo.reyes@mit.edu" });
  await expect(postedChip).toBeVisible();
  await expect(postedChip).toHaveAttribute("data-invited", "true");

  await postedChip.hover();
  const tip = col.getByRole("tooltip");
  await expect(tip).toBeVisible();
  await expect(tip).toContainText("pablo.reyes@mit.edu");
  await expect(tip).toContainText(
    "Invited, hasn't signed in yet. Sent by email.",
  );

  await page.keyboard.press("Escape");
  await expect(tip).toBeHidden();
});

test("desktop dark: unreadable named invitee shows can't-see subtitle and Share the page action", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/a/${ID}`);

  const col = await openComments(page);
  const box = col.getByRole("textbox", { name: "Comment on the whole page" });
  await box.click();
  await box.fill("Looping in @Sam");

  const menu = page.getByRole("listbox", { name: "Agents and people" });
  const samOpt = menu.getByRole("option", { name: /Sam Ortiz/ });
  await expect(samOpt).toBeVisible();
  await expect(samOpt.locator("[data-invited-badge]")).toHaveText("Invited");
  await expect(samOpt).toContainText("Hasn't signed in · can't see this page");

  await samOpt.click();
  const note = col.locator("[data-invited-note]");
  await expect(note).toBeVisible();
  await expect(note).toContainText(
    "Sam Ortiz hasn't signed in and can't open this page. Share it so they get this by email.",
  );
  await note.getByRole("button", { name: "Share it" }).click();
  await expect(
    col.getByRole("region", { name: "Share before commenting" }),
  ).toBeVisible();
});

test("phone dark (390px): invited mention dropdown, composer, and tap popover stay within viewport", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/a/${ID}`);

  await page.getByRole("button", { name: /^Comments/ }).click();
  const sheet = page.locator("[data-sheet-height]");
  await expect(sheet).toBeVisible();

  const box = sheet.getByRole("textbox", {
    name: "Comment on the whole page",
  });
  await box.click();
  await box.fill("@pablo");

  const menu = page.getByRole("listbox", { name: "Agents and people" });
  const pabloOpt = menu.getByRole("option", { name: /pablo\.reyes@mit\.edu/ });
  await expect(pabloOpt).toBeVisible();
  await expect(pabloOpt.locator("[data-invited-badge]")).toHaveText("Invited");

  await pabloOpt.click();
  await expect(sheet.locator("[data-invited-note]")).toBeVisible();
  await expect(sheet).not.toContainText("Will notify pablo.reyes@mit.edu");
  await sheet.getByRole("button", { name: "Comment", exact: true }).click();

  const postedChip = sheet.getByRole("button", {
    name: "@pablo.reyes@mit.edu",
  });
  await expect(postedChip).toBeVisible();
  await postedChip.click();
  const tip = sheet.getByRole("tooltip");
  await expect(tip).toBeVisible();
  await expect(tip).toContainText(
    "Invited, hasn't signed in yet. Sent by email.",
  );

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});
