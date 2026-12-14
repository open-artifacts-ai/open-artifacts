// Settings tab strip order on a hosted instance.
import { expect, test } from "@playwright/test";

test("hosted: the retired tab is gone", async ({ page }) => {
  await page.goto("/settings/profile?hosted=1");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav.getByRole("link", { name: "Spaces" })).toHaveCount(0);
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
