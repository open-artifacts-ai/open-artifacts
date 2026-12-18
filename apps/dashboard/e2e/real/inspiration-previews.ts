import { ONBOARDING_INSPIRATION_FLAG, R } from "@oa/shared";
import type { FrameLocator, Locator, Page } from "@playwright/test";
import { freshSignInUrl } from "./bus-confirm";
import {
  artifactFrame,
  expect,
  freshEmail,
  loginAs,
  publishViaApi,
  test,
} from "./fixtures";

async function openLibrary(page: Page, memberEmail?: string) {
  await loginAs(page, freshEmail("examples"), "member");
  if (memberEmail) {
    // The first user is a teammate. Only an interactive session can see
    // teammates, which is what makes the fourth scope tab appear.
    const login = await page.request.get(freshSignInUrl(memberEmail, "/"), {
      maxRedirects: 0,
    });
    expect(login.status()).toBe(302);
  }
  const me = await (await page.request.get(R.me)).json();
  expect(Boolean(me.instance.hosted)).toBe(process.env.OA_E2E_HOSTED === "1");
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
  // Other tests can publish public pages. Keep the empty Library independent
  // of their order while still reading and publishing through the real API.
  await page.route(
    (url) =>
      url.pathname === R.artifacts && url.searchParams.get("scope") === "all",
    (route) => {
      const url = new URL(route.request().url());
      url.searchParams.set("owner", "me");
      return route.continue({ url: url.href });
    },
  );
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
  const trigger = card.getByRole("button", { name: "Preview", exact: true });
  await trigger.click();
  await expect(
    page.getByRole("button", { name: "Close preview" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("preview-modal")).toHaveCount(0);
  await expect(trigger).toBeFocused();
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

// #5108. Both real suites run this matrix. Also exercise the full toolbar
// with OA_E2E_FLAG_OVERRIDES=library.pins=true,onboarding.inspiration_v1=true.
const widths = [390, 768, 1024, 1280, 1440];

async function checkScopes(page: Page) {
  const list = page.getByRole("tablist", { name: "Library scope" });
  await expect(list.getByRole("tab")).toHaveText([
    "All",
    "Mine",
    "Shared with me",
    "Team",
  ]);
  await page.evaluate(() => document.fonts.ready);
  // A tab can pass toBeVisible() while completely outside its scrollport.
  const violations = await list.evaluate((strip) => {
    const toolbar = strip.closest("[data-library-toolbar-v2]");
    const controls = toolbar?.querySelector(".libv2-toolbar-right");
    if (!toolbar || !controls) throw new Error("Missing Library toolbar");
    const bar = toolbar.getBoundingClientRect();
    const row = strip.getBoundingClientRect();
    const actions = controls.getBoundingClientRect();
    const issues: string[] = [];
    if (
      bar.left < 0 ||
      bar.right > innerWidth ||
      toolbar.scrollWidth > toolbar.clientWidth
    )
      issues.push("toolbar overflow");
    if (strip.scrollWidth > strip.clientWidth || strip.scrollLeft !== 0)
      issues.push("tabs require scrolling");
    if (actions.left < row.right && actions.top < row.bottom)
      issues.push("controls overlap tabs");
    if (
      actions.left < bar.left ||
      actions.right > bar.right ||
      controls.scrollWidth > controls.clientWidth
    )
      issues.push("controls overflow");
    let right = row.left;
    for (const tab of strip.querySelectorAll('[role="tab"]')) {
      const box = tab.getBoundingClientRect();
      if (
        !box.width ||
        !box.height ||
        box.left < right ||
        box.right > row.right ||
        box.top < row.top ||
        box.bottom > row.bottom ||
        tab.scrollWidth > tab.clientWidth
      )
        issues.push(`${tab.textContent} clipped or overlapping`);
      right = box.right;
    }
    return issues;
  });
  expect(violations).toEqual([]);

  await list.getByRole("tab", { name: "All" }).focus();
  for (const [key, name] of [
    ["End", "Team"],
    ["Home", "All"],
    ["ArrowRight", "Mine"],
    ["ArrowRight", "Shared with me"],
    ["ArrowLeft", "Mine"],
    ["ArrowLeft", "All"],
  ]) {
    // Send to the actual focused element, never refocus between keys.
    await page.keyboard.press(key);
    await expect(list.getByRole("tab", { name, selected: true })).toBeFocused();
  }
}

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`Library keyboard navigation · ${colorScheme}`, {
    tag: "@smoke",
  }, () => {
    test.use({ colorScheme, reducedMotion: "reduce" });

    test("all scopes fit and retain focus before and after the first page", async ({
      page,
      member,
    }) => {
      await openLibrary(page, member.email);
      const select = page.locator("[data-library-select-trigger]");
      for (const state of ["empty", "published"]) {
        if (state === "published") {
          await publishViaApi(member.pat, {
            title: "First page",
            format: "html",
            content: "<h1>First page</h1>",
          });
          await page.reload();
        }
        for (const width of widths) {
          await test.step(`${state} · ${width}px`, async () => {
            await page.setViewportSize({ width, height: 900 });
            if (state === "empty") {
              await expect(page.getByTestId("inspiration-shelf")).toBeVisible();
              await expect(select).toHaveCount(0);
            } else {
              await expect(select).toBeVisible();
            }
            await checkScopes(page);
          });
        }
      }
    });

    test("Escape from preview controls and header restores the exact opener", async ({
      page,
    }) => {
      const { errors } = await openLibrary(page);
      const shelf = page.getByTestId("inspiration-shelf");
      await shelf.getByRole("button", { name: "Engineering" }).click();
      const modal = page.getByTestId("preview-modal");
      const frame = modal.frameLocator("iframe");
      const dismiss = async (control: Locator, trigger: Locator) => {
        await expect(control).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(modal).toHaveCount(0);
        await expect(trigger).toBeFocused();
      };
      for (const width of widths) {
        await test.step(`${width}px`, async () => {
          await page.setViewportSize({ width, height: 900 });
          const checklist = shelf.getByRole("button", {
            name: /Preview Migration/,
          });
          await checklist.click();
          const step = frame.getByRole("checkbox").nth(1);
          await expect(step).toBeEnabled();
          await step.press("Space");
          await expect(step).toBeChecked();
          await dismiss(step, checklist);

          await checklist.click();
          await modal.getByRole("tab", { name: /Postmortem/ }).click();
          const next = frame.getByRole("button", { name: "Next" });
          await expect(next).toBeEnabled();
          await next.press("Enter");
          await expect(frame.getByText("Slide 2 of 5")).toBeVisible();
          await dismiss(next, checklist);

          const calculator = shelf
            .getByTestId("example-card-roi")
            .getByRole("button", { name: "Preview", exact: true });
          await calculator.click();
          const slider = frame.getByRole("slider", { name: /Traffic/ });
          await expect(slider).toBeEnabled();
          await slider.press("ArrowRight");
          await expect(slider).toHaveValue("70");
          await dismiss(slider, calculator);

          await calculator.press("Enter");
          const assumptions = frame.locator("summary");
          await expect(frame.locator("#out")).toHaveText("$69.90");
          await assumptions.press("Enter");
          await expect(frame.locator("details")).toHaveAttribute("open", "");
          await dismiss(assumptions, calculator);

          await calculator.click();
          await dismiss(
            modal.getByRole("button", { name: "Close preview" }),
            calculator,
          );
        });
      }
      expect(errors).toEqual([]);
    });
  });
}
