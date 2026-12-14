// Settings tab strip order on a hosted instance.
import { expect, test } from "@playwright/test";

test("hosted: the retired tab and default-off Directory tab are gone", async ({
  page,
}) => {
  await page.goto("/settings/profile?hosted=1");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav.getByRole("link", { name: "Spaces" })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: /^Directory/ })).toHaveCount(0);
  await expect(nav.getByRole("link")).toHaveText([
    "Profile",
    "Notifications",
    "Members",
    "Connections",
    "Instance",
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
  await page.goto("/settings/profile?hosted=1&flags=settings.directory");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav.getByRole("link")).toHaveText([
    "Profile",
    "Notifications",
    "Members",
    "Directory",
    "Connections",
    "Instance",
    "Plan and billing",
    "Audit log",
  ]);
});
