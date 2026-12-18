import { ONBOARDING_INSPIRATION_FLAG, R } from "@oa/shared";
import type { FrameLocator, Page } from "@playwright/test";
import { artifactFrame, expect, freshEmail, loginAs, test } from "./fixtures";

async function openLibrary(page: Page) {
  await loginAs(page, freshEmail("examples"), "member");
  const me = await (await page.request.get(R.me)).json();
  // Only opt this member into the shelf. Keep the Worker, CSP, assets,
  // instance capabilities and publish requests real in both suites.
  if (!me.flags[ONBOARDING_INSPIRATION_FLAG]) {
    await page.route(`**${R.me}`, async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.flags[ONBOARDING_INSPIRATION_FLAG] = true;
      await route.fulfill({ response, json });
    });
  }
  const errors: string[] = [];
  page.on("console", (message) => {
    if (
      /content.security.policy|script-src|csp violation/i.test(message.text())
    )
      errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  // Listen inside each srcdoc too, including a frame replaced by a tab click.
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      console.error(
        "CSP violation",
        event.effectiveDirective,
        event.blockedURI,
      );
    });
  });
  const response = await page.goto("/");
  const policy = await response?.headerValue("content-security-policy");
  const scripts = policy?.match(/script-src [^;]+/)?.[0];
  expect(scripts).toContain("script-src 'self'");
  expect(scripts).not.toMatch(/unsafe-inline|unsafe-eval|blob:|data:/);
  return { errors, docs: me.instance.docs === "on" };
}

async function checkEstimator(frame: FrameLocator) {
  const total = frame.locator("#out");
  await expect(total).toHaveText("$69.90");
  await expect(frame.locator("#workers")).toHaveText("$27.80");
  await expect(frame.locator("#d1")).toHaveText("$10.75");
  await expect(frame.locator("#r2")).toHaveText("$31.35");
  await frame.getByRole("slider", { name: /Traffic/ }).press("ArrowRight");
  await expect(total).toHaveText("$91.05");
  await frame.getByRole("slider", { name: /Retention/ }).press("ArrowRight");
  await expect(total).toHaveText("$91.59");
  await expect(frame.locator("#requests")).toHaveText("70M requests");
  await expect(frame.locator("#rows")).toHaveText("7.23 GB");
  await expect(frame.locator("#objects")).toHaveText("723.33 GB");
}

test("the sandboxed shelf runs under the dashboard CSP and the saved calculator works independently", {
  tag: "@smoke",
}, async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  // The smoke worker is shared. Anonymous-link tests publish public pages
  // visible even to new members. Ask the real API for just this member's
  // pages so the empty-state test is independent of test order.
  await page.route(
    (url) =>
      url.pathname === R.artifacts && url.searchParams.get("scope") === "all",
    (route) => {
      const url = new URL(route.request().url());
      url.searchParams.set("owner", "me");
      return route.continue({ url: url.href });
    },
  );
  const { errors } = await openLibrary(page);
  const shelf = page.getByTestId("inspiration-shelf");
  await expect(shelf).toBeVisible();
  await shelf.getByRole("button", { name: "Engineering" }).click();
  for (const width of [1280, 1024, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const buttons = shelf.getByRole("button", { name: "Copy prompt" });
    await expect(buttons).toHaveCount(4);
    const clipped = await buttons.evaluateAll(
      (items) =>
        items.filter((button) => {
          const label = document.createRange();
          label.selectNodeContents(button);
          return (
            label.getClientRects().length !== 1 ||
            button.scrollHeight > button.clientHeight + 1 ||
            button.scrollWidth > button.clientWidth + 1
          );
        }).length,
    );
    expect(clipped, `Copy prompt at ${width}px`).toBe(0);
  }
  await shelf
    .getByRole("button", { name: "Preview Migration Rollout Runbook" })
    .click();
  const modal = page.getByTestId("preview-modal");
  await expect(modal.locator("iframe")).toHaveAttribute(
    "sandbox",
    "allow-scripts",
  );
  const frame = modal.frameLocator("iframe");
  const switchTheme = async (colorScheme: "light" | "dark") => {
    await page.emulateMedia({ colorScheme });
    await expect(frame.locator("html")).toHaveCSS("color-scheme", colorScheme);
  };
  const progress = frame.getByText(/\d+ \/ 4 complete/);
  await expect(progress).toHaveText("1 / 4 complete");
  const step = frame.getByRole("checkbox").nth(1);
  await step.check();
  await expect(progress).toHaveText("2 / 4 complete");
  await switchTheme("dark");
  await expect(step).toBeChecked();
  await expect(progress).toHaveText("2 / 4 complete");
  await step.uncheck();
  await expect(progress).toHaveText("1 / 4 complete");

  await modal.getByRole("tab", { name: /Postmortem/ }).click();
  await frame.getByRole("button", { name: "Next" }).click();
  await expect(frame.getByText("Slide 2 of 5")).toBeVisible();
  await switchTheme("light");
  await expect(frame.getByText("Slide 2 of 5")).toBeVisible();
  await expect(frame.getByRole("heading", { name: /Timeline/ })).toBeVisible();
  await frame.getByRole("button", { name: "Previous" }).click();
  await expect(frame.getByText("Slide 1 of 5")).toBeVisible();
  await modal.getByRole("tab", { name: /Cloud Capacity/ }).click();
  await checkEstimator(frame);
  await switchTheme("dark");
  await expect(frame.locator("#out")).toHaveText("$91.59");
  await expect(frame.getByRole("slider", { name: /Traffic/ })).toHaveValue(
    "70",
  );
  await expect(frame.getByRole("slider", { name: /Retention/ })).toHaveValue(
    "31",
  );
  await modal.getByRole("button", { name: "Copy to my Library" }).click();
  await checkEstimator(artifactFrame(page));
  expect(errors).toEqual([]);
});

test("Browse examples copies a real editable RFC where Docs are available", {
  tag: "@smoke",
}, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { errors, docs } = await openLibrary(page);
  await page.locator('[data-create-artifact-trigger="header"]').click();
  await page.getByRole("menuitem", { name: /Browse examples/ }).click();
  const gallery = page.getByTestId("browse-examples-gallery");
  await gallery.getByRole("button", { name: "Engineering" }).click();
  const card = gallery.getByTestId("example-card-proposal");
  await expect(card).toContainText(docs ? "Collaborative Doc" : "Markdown");
  await card.getByRole("button", { name: "Copy to Library" }).click();
  if (docs) {
    const editor = page.locator('.oa-doc-prose[contenteditable="true"]');
    await expect(editor).toContainText("Review questions");
    await editor.click();
    await editor.press("Control+End");
    await editor.press("Enter");
    await page.keyboard.type("Check rollback thresholds.");
    await expect(editor).toContainText("Check rollback thresholds.");
  } else {
    await expect(
      artifactFrame(page).getByRole("heading", { name: "Review questions" }),
    ).toBeVisible();
  }
  expect(errors).toEqual([]);
});
