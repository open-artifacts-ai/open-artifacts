// Settings tab strip order on a hosted instance.
import { expect, test } from "@playwright/test";

test("hosted: Account and Workspace omit Spaces and default-off Directory", async ({
  page,
}) => {
  await page.goto("/settings/profile?hosted=1");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  const groups = page.getByRole("navigation", { name: "Settings groups" });
  await expect(groups.getByRole("link")).toHaveText(["Account", "Workspace"]);
  await expect(nav.getByRole("link")).toHaveText([
    "Profile",
    "Notifications",
    "Connections",
  ]);
  await groups.getByRole("link", { name: "Workspace" }).click();
  await expect(nav.getByRole("link", { name: "Spaces" })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: /^Directory/ })).toHaveCount(0);
  await expect(nav.getByRole("link")).toHaveText([
    "Members",
    "Instance",
    "Experimental",
    "Plan and billing",
    "Audit log",
  ]);
});

test("hosted: /settings/directory redirects to Profile when settings.directory is off", async ({
  page,
}) => {
  await page.goto("/settings/directory?hosted=1");
  await page.waitForURL(/\/settings\/profile(?:\?|$)/);
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav.getByRole("link", { name: /^Directory/ })).toHaveCount(0);
});

test("hosted: Directory tab appears when settings.directory is on", async ({
  page,
}) => {
  await page.goto("/settings/members?hosted=1&flags=settings.directory");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav.getByRole("link")).toHaveText([
    "Members",
    "Directory",
    "Instance",
    "Experimental",
    "Plan and billing",
    "Audit log",
  ]);
});

test("Workspace returns to the original route, scroll and focused link after changing scopes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 480 });
  await page.goto("/agents?mock=bus");
  await expect(
    page.getByRole("heading", { name: "Agents", exact: true }),
  ).toBeVisible();
  const entry = page.getByRole("link", { name: "Settings", exact: true });
  const main = page.locator("#oa-main");
  await expect
    .poll(() => main.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(32);
  await main.evaluate((el) => {
    el.scrollTop = 32;
  });
  const url = page.url();
  await entry.click();
  const groups = page.getByRole("navigation", { name: "Settings groups" });
  await groups.getByRole("link", { name: "Workspace" }).click();
  await page.getByRole("button", { name: "← Workspace" }).click();
  await expect(page).toHaveURL(url);
  await expect(entry).toBeFocused();
  await expect.poll(() => main.evaluate((el) => el.scrollTop)).toBe(32);
});

test("390px keeps the current section and return control reachable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 650 });
  await page.goto("/settings/audit?hosted=1");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav.getByRole("link", { name: "Audit log" })).toBeInViewport();
  expect(await nav.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
    true,
  );
  await expect(
    page.getByRole("button", { name: "← Workspace" }),
  ).toBeInViewport();
});
