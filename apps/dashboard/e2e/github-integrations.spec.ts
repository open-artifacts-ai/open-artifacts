// #2619 Way B Slice 3: Settings > Integrations & per-agent/PAT repo-reads opt-in.
import { expect, test } from "@playwright/test";

test("Settings > Integrations: unconfigured state shows Connect GitHub form", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/settings/integrations");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav.getByRole("link", { name: "Integrations" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(
    page.getByRole("button", { name: "Connect GitHub" }),
  ).toBeVisible();
  await expect(page.getByText("No repositories connected yet.")).toBeVisible();
});

test("Settings > Integrations: connected callback shows Worker secrets setup guide", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(
    "/settings/integrations?mock=github&github=connected&app_id=421098&slug=acme-oa-reader",
  );
  await expect(page.getByText("GitHub App created")).toBeVisible();
  await expect(
    page.getByText("Finish owner-only Worker secrets setup"),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Verify permissions" }),
  ).toBeDisabled();
  await expect(page.getByRole("link", { name: "acme/core" })).toBeVisible();
});

test("Settings > Integrations: verify permissions and disconnect GitHub App", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/settings/integrations?mock=github-ready");
  await expect(page.getByText("Ready", { exact: true })).toBeVisible();

  const verify = page.getByRole("button", { name: "Verify permissions" });
  await expect(verify).toBeEnabled();
  await verify.click();
  await expect(
    page.getByText("Read-only permissions confirmed with GitHub."),
  ).toBeVisible();

  await page.getByRole("button", { name: "Disconnect GitHub App" }).click();
  const discDlg = page.getByRole("alertdialog", {
    name: "Disconnect GitHub App?",
  });
  await discDlg.getByRole("button", { name: "Disconnect" }).click();
  await expect(
    page.getByRole("button", { name: "Connect GitHub" }),
  ).toBeVisible();
});

test("Settings > Integrations: add, manage, and remove connected repository", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/settings/integrations?mock=github-ready");
  await expect(page.getByRole("link", { name: "acme/core" })).toBeVisible();

  // Add private repo with wake account & allowed member.
  await page.getByRole("button", { name: "Add repository" }).click();
  const addDlg = page.getByRole("dialog", { name: "Add GitHub repository" });
  await addDlg.getByLabel(/^Repository$/).fill("acme/mobile");
  await addDlg.getByLabel(/Installation ID/).fill("77001122");
  await addDlg
    .getByLabel(/GitHub accounts that can wake agents/)
    .fill("octocat");
  await addDlg.getByRole("button", { name: "Add", exact: true }).click();
  await expect(addDlg.getByText("octocat")).toBeVisible();
  await addDlg.getByLabel(/Bob Builder/).check();
  await addDlg.getByRole("button", { name: "Add repository" }).click();
  await expect(addDlg).toBeHidden();
  await expect(page.getByRole("link", { name: "acme/mobile" })).toBeVisible();

  // Dismiss the bottom-right toast so it cannot sit over the new row's buttons.
  const addedToast = page
    .locator("[data-sonner-toast]")
    .filter({ hasText: "Connected acme/mobile" });
  await expect(addedToast).toBeVisible();
  await addedToast.getByRole("button", { name: "Dismiss" }).click();
  await expect(addedToast).toBeHidden();

  // Manage & switch to Public.
  await page.getByRole("button", { name: "Manage acme/mobile" }).click();
  const editDlg = page.getByRole("dialog", { name: "Manage acme/mobile" });
  await editDlg.getByRole("radio", { name: "Public" }).click();
  await editDlg.getByRole("button", { name: "Save changes" }).click();
  await expect(editDlg).toBeHidden();

  const updatedToast = page
    .locator("[data-sonner-toast]")
    .filter({ hasText: "Updated acme/mobile" });
  await expect(updatedToast).toBeVisible();
  await updatedToast.getByRole("button", { name: "Dismiss" }).click();
  await expect(updatedToast).toBeHidden();

  // Remove via confirmation dialog.
  await page.getByRole("button", { name: "Remove acme/mobile" }).click();
  const rmDlg = page.getByRole("alertdialog", {
    name: 'Remove "acme/mobile"?',
  });
  await rmDlg.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByRole("link", { name: "acme/mobile" })).toHaveCount(0);
});

test("Settings > Integrations: mobile dark layout has no horizontal overflow", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings/integrations?mock=github");
  await expect(
    page.getByText("Finish owner-only Worker secrets setup"),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "acme/core" })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});

test("Settings > Connections: OAuth app and PAT GitHub repo reads switches default OFF and toggle cleanly", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings/connections");

  const oauthSwitch = page.getByRole("switch", {
    name: "GitHub repo reads for Example MCP client",
  });
  const patSwitch = page.getByRole("switch", {
    name: "GitHub repo reads for laptop",
  });

  await expect(oauthSwitch).toHaveAttribute("aria-checked", "false");
  await expect(patSwitch).toHaveAttribute("aria-checked", "false");

  // Keyboard toggle on OAuth app switch.
  await oauthSwitch.focus();
  await page.keyboard.press("Space");
  await expect(oauthSwitch).toHaveAttribute("aria-checked", "true");

  // Click toggle on PAT switch.
  await patSwitch.click();
  await expect(patSwitch).toHaveAttribute("aria-checked", "true");

  // Toggle both back OFF.
  await oauthSwitch.click();
  await expect(oauthSwitch).toHaveAttribute("aria-checked", "false");
  await patSwitch.click();
  await expect(patSwitch).toHaveAttribute("aria-checked", "false");

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});

test("hosted instance hides Integrations tab, repo-reads switches, and makes zero GitHub API calls", async ({
  page,
}) => {
  const githubRequests: string[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.startsWith("/api/v1/integrations/github")) {
      githubRequests.push(req.url());
    }
  });

  await page.goto("/settings/integrations?hosted=1");
  await expect(
    page.getByText(/available on self-hosted instances/i),
  ).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav.getByRole("link", { name: "Integrations" })).toHaveCount(0);
  expect(githubRequests).toEqual([]);

  await page.goto("/settings/connections?hosted=1");
  await expect(
    page.getByRole("region", { name: "Connected apps" }),
  ).toBeVisible();
  await expect(
    page.getByRole("switch", { name: /GitHub repo reads/i }),
  ).toHaveCount(0);
});
