// #3438: prevent unintentional mobile page zoom on text-field focus.
// iOS Safari zooms when focusing an input, textarea, select or contenteditable
// whose computed font-size is under 16px, and never zooms back out.
// Pinch zoom must stay enabled (never maximum-scale=1 or user-scalable=no),
// and desktop fine-pointer typography must stay unchanged.
import { devices, expect, type Page, test } from "@playwright/test";

const ARTIFACT_ID = "Cd5fGhJkLm6nPqRs"; // Landing page
const SHARE_ID = "Ef7hJkLmNp8qRsTv";

type FieldReport = {
  screen: string;
  tag: string;
  type: string;
  label: string;
  fontSize: number;
  scaleBefore: number;
  scaleAfter: number;
};

/** Focus every visible focusable text field on the page and measure font-size and zoom scale. */
async function auditVisibleTextFields(
  page: Page,
  screen: string,
): Promise<FieldReport[]> {
  const handles = await page.evaluateHandle(() => {
    const NON_TEXT = new Set([
      "hidden",
      "checkbox",
      "radio",
      "file",
      "button",
      "submit",
      "reset",
      "range",
      "color",
      "image",
    ]);
    const list: HTMLElement[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(
      "input, textarea, select, [contenteditable='true'], [contenteditable='']",
    )) {
      if (el instanceof HTMLInputElement) {
        const t = (el.getAttribute("type") ?? "text").toLowerCase();
        if (NON_TEXT.has(t)) continue;
        if (el.disabled) continue;
      } else if (
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement
      ) {
        if (el.disabled) continue;
      }
      if (el.getAttribute("aria-hidden") === "true" && el.tabIndex < 0)
        continue;
      const rect = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (
        rect.width === 0 ||
        rect.height === 0 ||
        cs.visibility === "hidden" ||
        cs.display === "none"
      )
        continue;
      list.push(el);
    }
    return list;
  });

  const count = await handles.evaluate((arr) => arr.length);
  const reports: FieldReport[] = [];
  for (let i = 0; i < count; i++) {
    const info = await handles.evaluate((arr, idx) => {
      const el = arr[idx];
      const scaleBefore = window.visualViewport?.scale ?? 1;
      el.focus();
      const scaleAfter = window.visualViewport?.scale ?? 1;
      const fontSize = Number.parseFloat(getComputedStyle(el).fontSize);
      const label =
        el.getAttribute("aria-label") ||
        el.getAttribute("placeholder") ||
        (el.id &&
          document
            .querySelector(`label[for="${el.id}"]`)
            ?.textContent?.trim()) ||
        el.id ||
        el.getAttribute("name") ||
        el.className.slice(0, 40);
      return {
        tag: el.tagName.toLowerCase(),
        type:
          el instanceof HTMLInputElement
            ? (el.getAttribute("type") ?? "text").toLowerCase()
            : el.tagName.toLowerCase(),
        label,
        fontSize,
        scaleBefore,
        scaleAfter,
      };
    }, i);
    reports.push({ screen, ...info });
  }
  await handles.dispose();
  return reports;
}

/** Walk the main interactive screens and collect every visible focusable text field. */
async function sweepCoreScreens(page: Page): Promise<FieldReport[]> {
  const all: FieldReport[] = [];

  // 1. Library search field
  await page.goto("/");
  await expect(page.getByRole("searchbox")).toBeVisible();
  all.push(...(await auditVisibleTextFields(page, "Library")));

  // 2. Viewer: comment box and reply box
  await page.goto(`/a/${ARTIFACT_ID}?mock=agents`);
  await page.getByRole("button", { name: /^Comments/ }).click();
  await expect(
    page.getByRole("textbox", { name: "Comment on the whole page" }),
  ).toBeVisible();
  all.push(...(await auditVisibleTextFields(page, "Viewer comment box")));

  await page.evaluate(async (id) => {
    const r = await fetch(`/api/v1/artifacts/${id}/comments`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-OA-Request": "1" },
      body: JSON.stringify({
        anchor: { kind: "note" },
        body: "Thread for mobile font-size audit",
      }),
    });
    if (!r.ok) throw new Error(`post comment failed: ${r.status}`);
  }, ARTIFACT_ID);
  const thread = page
    .locator("[data-thread]")
    .filter({ hasText: "Thread for mobile font-size audit" });
  await expect(thread).toBeVisible();
  await thread.getByRole("button", { name: "Reply" }).click();
  await expect(page.getByRole("textbox", { name: "Reply" })).toBeVisible();
  all.push(...(await auditVisibleTextFields(page, "Viewer reply box")));

  // 3. Viewer asks ("Something else" own-words textarea)
  await page.goto(`/a/${ARTIFACT_ID}?mock=asks`);
  await page.getByRole("button", { name: /^\d+ asks? for you$/ }).click();
  const ownBtn = page.getByRole("button", { name: /Something else/i }).first();
  await expect(ownBtn).toBeVisible();
  await ownBtn.click();
  await expect(page.locator("[data-own-words-box] textarea")).toBeVisible();
  all.push(...(await auditVisibleTextFields(page, "Viewer ask own-words")));

  // 4. Viewer Share & Details panels
  await page.goto(`/a/${SHARE_ID}?panel=open&tab=share`);
  await expect(page.locator("input[type='email']").first()).toBeVisible();
  all.push(...(await auditVisibleTextFields(page, "Viewer Share panel")));

  await page.goto(`/a/${SHARE_ID}?panel=open&tab=details`);
  await expect(page.locator("textarea").first()).toBeVisible();
  all.push(...(await auditVisibleTextFields(page, "Viewer Details panel")));

  // 5. Settings screens
  await page.goto("/settings/profile");
  await expect(page.getByLabel("Display name")).toBeVisible();
  all.push(...(await auditVisibleTextFields(page, "Settings /profile")));

  await page.goto("/settings/instance");
  await expect(page.getByLabel("Instance name")).toBeVisible();
  all.push(...(await auditVisibleTextFields(page, "Settings /instance")));

  await page.goto("/settings/members?invite=1");
  await expect(page.getByPlaceholder("name@example.com")).toBeVisible();
  all.push(...(await auditVisibleTextFields(page, "Settings /members invite")));

  await page.goto("/settings/connections");
  await expect(page.getByLabel("MCP server URL")).toBeVisible();
  all.push(...(await auditVisibleTextFields(page, "Settings /connections")));

  await page.goto("/settings/spaces?hosted=1");
  await expect(
    page.getByRole("button", { name: /New space/i }).first(),
  ).toBeVisible();
  all.push(...(await auditVisibleTextFields(page, "Settings /spaces")));
  await page
    .getByRole("button", { name: /New space/i })
    .first()
    .click();
  await expect(page.locator('[role="dialog"] input').first()).toBeVisible();
  all.push(
    ...(await auditVisibleTextFields(page, "Settings /spaces New space")),
  );

  await page.goto("/settings/directory?hosted=1");
  await expect(page.getByPlaceholder("Add a restricted group")).toBeVisible();
  all.push(...(await auditVisibleTextFields(page, "Settings /directory")));

  return all;
}

function assertAllAtLeast16(reports: FieldReport[]) {
  expect(reports.length).toBeGreaterThan(10);
  const under16 = reports.filter((r) => r.fontSize < 16);
  expect(
    under16.map(
      (r) =>
        `${r.screen}: <${r.tag} type=${r.type}> "${r.label}" = ${r.fontSize}px`,
    ),
    "Every focusable text field must compute to at least 16px on mobile/touch",
  ).toEqual([]);
  const zoomed = reports.filter((r) => r.scaleAfter !== 1);
  expect(
    zoomed.map(
      (r) =>
        `${r.screen}: "${r.label}" zoomed ${r.scaleBefore}->${r.scaleAfter}`,
    ),
    "Focusing a text field must not zoom the visual viewport",
  ).toEqual([]);
}

const { defaultBrowserType: _iphoneBt, ...IPHONE } = devices["iPhone 14"];
const { defaultBrowserType: _ipadBt, ...IPAD } = devices["iPad (gen 7)"];

test.describe("iPhone touch profile (390x844, coarse pointer)", () => {
  test.use(IPHONE);

  test("keeps pinch zoom enabled and computes >= 16px on every focusable text field", async ({
    page,
  }) => {
    await page.goto("/");
    const viewportMeta = await page.evaluate(
      () =>
        document
          .querySelector('meta[name="viewport"]')
          ?.getAttribute("content") ?? "",
    );
    expect(viewportMeta).toContain("width=device-width");
    expect(viewportMeta).toContain("initial-scale=1.0");
    expect(viewportMeta).toContain("viewport-fit=cover");
    expect(viewportMeta).not.toMatch(/maximum-scale\s*=/i);
    expect(viewportMeta).not.toMatch(/user-scalable\s*=\s*(no|0)/i);

    const reports = await sweepCoreScreens(page);
    assertAllAtLeast16(reports);

    // Larger-than-16px inputs (e.g. 18px verification code field) must not be shrunk down to 16px.
    await page.goto(
      "/sign-in?hosted=1&error=needs_code&link=1&glink=1&next=%2F",
    );
    await page.getByRole("button", { name: "Email me a code" }).click();
    const codeField = page.getByRole("textbox", { name: "Code" });
    await expect(codeField).toBeVisible();
    const codeSize = await codeField.evaluate((el) =>
      Number.parseFloat(getComputedStyle(el).fontSize),
    );
    expect(codeSize).toBeGreaterThanOrEqual(18);
  });
});

test.describe("phone viewport without touch emulation (390x844)", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: false });

  test("every focusable text field computes >= 16px on a phone viewport", async ({
    page,
  }) => {
    const reports = await sweepCoreScreens(page);
    assertAllAtLeast16(reports);
  });
});

test.describe("tablet touch profile (810x1080, coarse pointer above md)", () => {
  test.use(IPAD);

  test("every focusable text field computes >= 16px on touch tablets wider than 767px", async ({
    page,
  }) => {
    await page.goto("/settings/profile");
    await expect(page.getByLabel("Display name")).toBeVisible();
    const profileReports = await auditVisibleTextFields(
      page,
      "Tablet Settings /profile",
    );
    await page.goto("/settings/instance");
    await expect(page.getByLabel("Instance name")).toBeVisible();
    const instanceReports = await auditVisibleTextFields(
      page,
      "Tablet Settings /instance",
    );
    const reports = [...profileReports, ...instanceReports];
    expect(reports.length).toBeGreaterThanOrEqual(5);
    expect(
      reports
        .filter((r) => r.fontSize < 16)
        .map((r) => `${r.screen}: "${r.label}" = ${r.fontSize}px`),
    ).toEqual([]);
  });
});

test.describe("desktop fine-pointer viewport (1280x800)", () => {
  test.use({ viewport: { width: 1280, height: 800 }, hasTouch: false });

  test("preserves desktop typography on text fields", async ({ page }) => {
    await page.goto("/");
    const search = page.getByRole("searchbox");
    await expect(search).toBeVisible();
    expect(
      await search.evaluate((el) =>
        Number.parseFloat(getComputedStyle(el).fontSize),
      ),
    ).toBe(13);

    await page.goto("/settings/instance");
    const inst = page.getByLabel("Instance name");
    await expect(inst).toBeVisible();
    expect(
      await inst.evaluate((el) =>
        Number.parseFloat(getComputedStyle(el).fontSize),
      ),
    ).toBe(14);

    await page.goto("/settings/connections");
    const mcpUrl = page.getByLabel("MCP server URL");
    await expect(mcpUrl).toBeVisible();
    expect(
      await mcpUrl.evaluate((el) =>
        Number.parseFloat(getComputedStyle(el).fontSize),
      ),
    ).toBe(13);

    await page.goto(`/a/${ARTIFACT_ID}?mock=agents`);
    await page.getByRole("button", { name: /^Comments/ }).click();
    const comment = page.getByRole("textbox", {
      name: "Comment on the whole page",
    });
    await expect(comment).toBeVisible();
    expect(
      await comment.evaluate((el) =>
        Number.parseFloat(getComputedStyle(el).fontSize),
      ),
    ).toBe(14);
  });
});
