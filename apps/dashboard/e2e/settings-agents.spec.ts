// #3533 slice 1: Settings › Agents holds what the Agents page no longer
// carries (the apps you let in, Projects, Who can reach your agents), as plain
// sections, and the old Agents tabs' links still land there. The detail of
// every state lives in test/settings-agents.test.tsx and test/bus.test.tsx.
import { expect, test } from "@playwright/test";

test("Settings › Agents shows the three sections, with no box around them", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/settings/agents?mock=bus");
  await page.waitForLoadState("networkidle");

  // The Settings tab, current.
  const tabs = page.getByRole("navigation", { name: "Settings sections" });
  await expect(tabs.getByRole("link", { name: "Agents" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  // Apps you let in: each app with its mark and the agents it runs now.
  const apps = page.getByRole("region", { name: "Apps you let in" });
  await expect(
    apps.getByRole("heading", { level: 3, name: "Apps you let in" }),
  ).toBeVisible();
  const appRows = apps
    .getByRole("list", { name: "Apps" })
    .getByRole("listitem");
  await expect(appRows.first()).toBeVisible();
  await expect(
    apps.getByRole("img", { name: "Claude Code", exact: true }),
  ).toBeVisible();
  await expect(apps).toContainText("oa-manager");

  // Projects: today's Namespaces, as a section.
  const projects = page.getByRole("region", { name: "Projects" });
  await expect(
    projects.getByRole("heading", { level: 3, name: "Projects" }),
  ).toBeVisible();
  await expect(
    projects.getByRole("table", { name: "Namespaces" }),
  ).toBeVisible();
  await expect(projects).toContainText("open-artifacts");

  // Who can reach your agents: the same role and the same actions.
  const roles = page.getByRole("region", { name: "Who can reach your agents" });
  await expect(
    roles.getByRole("heading", { level: 3, name: "Who can reach your agents" }),
  ).toBeVisible();
  await expect(roles.getByRole("table", { name: "Roles" })).toBeVisible();
  await expect(roles.getByRole("button", { name: "Add a role" })).toBeVisible();

  // Plain sections: the page around them is Settings' page, not a box.
  await expect(page.locator("[data-slot=card]")).toHaveCount(0);
});

for (const width of [1280, 390]) {
  test(`checks who holds a bus name at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/settings/agents?mock=bus");
    await page.getByLabel("Check a reserved name").fill("oa-manager");
    await page.getByRole("button", { name: "Check name" }).click();
    const result = page.getByRole("status", { name: "Name reservations" });
    await expect(result).toContainText("oa-manager on");
    await expect(result).toContainText("While live");
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  });
}

test("the old Agents › Namespaces link lands on Projects, same namespace", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/agents/namespaces?mock=bus");
  await expect(page).toHaveURL(/\/settings\/agents/);
  await expect(
    page.getByRole("region", { name: "Projects" }).getByRole("table", {
      name: "Namespaces",
    }),
  ).toBeVisible();
});

test("the old Agents › Roles link lands on Who can reach your agents", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/agents/roles?mock=bus");
  await expect(page).toHaveURL(/\/settings\/agents/);
  await expect(
    page
      .getByRole("region", { name: "Who can reach your agents" })
      .getByRole("table", {
        name: "Roles",
      }),
  ).toBeVisible();
});

test("a phone: the three sections stack, nothing scrolls sideways", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings/agents?mock=bus");
  await page.waitForLoadState("networkidle");
  for (const name of [
    "Apps you let in",
    "Projects",
    "Who can reach your agents",
  ]) {
    const section = page.getByRole("region", { name });
    await section.scrollIntoViewIfNeeded();
    await expect(section).toBeVisible();
  }
  const box = await page.evaluate(() => ({
    scrolls: document.documentElement.scrollWidth > window.innerWidth,
  }));
  expect(box.scrolls).toBe(false);
});
