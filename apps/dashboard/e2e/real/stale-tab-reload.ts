// #4951: same production bundle and real Worker fixtures in both modes.
// Simulate a rolling release by changing just the response header. The
// /me override lets CI exercise both rollout states on the same install.
import { DASHBOARD_AUTO_RELOAD_FLAG, R, type RuntimeFlags } from "@oa/shared";
import type { Page } from "@playwright/test";
import { FIELD_NOTES_HTML, FIELD_NOTES_MANIFEST } from "../fieldNotesDeck";
import { expect, publishViaApi, signInAsPerson, test } from "./fixtures";
import { mcpWithToken } from "./mcp-client";

const hosted = process.env.OA_E2E_HOSTED === "1";
const update = (page: Page) => page.getByRole("region", { name: "App update" });
const reload = (page: Page) =>
  update(page).getByRole("button", { name: "Reload" });
const dismiss = (page: Page) =>
  update(page).getByRole("button", { name: "Dismiss update" });
const failChunk = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new Event("vite:preloadError")));

const AUTO_RELOAD_ATTEMPTED = "oa:reload:autoAttempted";
const seedFallback = (page: Page, build: string) =>
  page.evaluate(
    ({ key, value }) => {
      try {
        sessionStorage.setItem(key, value);
      } catch {}
    },
    { key: AUTO_RELOAD_ATTEMPTED, value: build },
  );

async function rollout(
  page: Page,
  on = true,
  flags: Partial<RuntimeFlags> = {},
) {
  let version: string | null = "999.1.0";
  if (on) {
    await page.addInitScript(
      ({ key, value }) => {
        try {
          if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, value);
        } catch {}
      },
      { key: AUTO_RELOAD_ATTEMPTED, value: version },
    );
  }
  await page.route(`**${R.me}`, async (route) => {
    // Saving a profile replaces the cached /me with the PATCH response.
    // Keep the simulated rollout consistent across both reads and saves.
    const method = route.request().method();
    if (method !== "GET" && method !== "PATCH") return route.fallback();
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const me = await response.json();
    Object.assign(me.flags, flags, { [DASHBOARD_AUTO_RELOAD_FLAG]: on });
    await route.fulfill({
      response,
      json: me,
      headers: version
        ? { ...response.headers(), "x-oa-build": version }
        : response.headers(),
    });
  });
  return (next: string | null) => {
    version = next;
  };
}

test.beforeEach(async ({ page, member }) => {
  const response = await page.request.get(R.me);
  const me = await response.json();
  expect(me.user.email).toBe(member.email);
  expect(me.instance.hosted).toBe(hosted);
  if (me.flags[DASHBOARD_AUTO_RELOAD_FLAG]) {
    expect(response.headers()["x-oa-build"]).toMatch(
      /^\d+\.\d+\.\d+(?:\+\d+)?$/,
    );
  } else {
    expect(response.headers()["x-oa-build"]).toBeUndefined();
  }
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("rollout off ignores both upgrade signals", async ({ page }) => {
  await rollout(page, false);
  await page.goto("/");
  // Wait for the signed-in UI so /me has supplied both the flag and header.
  await expect(
    page.getByRole("tablist", { name: "Library scope" }),
  ).toBeVisible();
  await failChunk(page);
  await expect(page.locator(".oa-reload-notice")).toHaveCount(0);
});

test("a missing chunk uses neutral copy and never reloads automatically", async ({
  page,
}) => {
  const setVersion = await rollout(page);
  setVersion(null);
  await page.goto("/inbox");
  await expect(page.locator("[data-inbox-stream]")).toBeVisible();
  await expect(update(page)).toBeHidden();
  const url = page.url();
  await failChunk(page);
  await expect(update(page)).toContainText("Page couldn’t load fully.");
  await dismiss(page).click();
  await failChunk(page);
  await expect(update(page)).toBeHidden();
  expect(page.url()).toBe(url);
});

test("a real editor chunk 404 leaves Reload usable, a working source editor blocks it", async ({
  page,
  member,
}) => {
  const setVersion = await rollout(page, true);
  setVersion(null);
  const { id } = await publishViaApi(member.pat, {
    title: "Example source",
    format: "code",
    language: "typescript",
    content: "export const total = 1;",
  });
  // Only the old bundle imports the retired filename. WebKit remembers a
  // failed dynamic import by URL even after the document is reloaded.
  const retired = "EditSourcePane-retired.js";
  await page.route(
    "**/assets/index-*.js",
    async (route) => {
      const response = await route.fetch();
      const bundle = await response.text();
      await route.fulfill({
        response,
        body: bundle.replaceAll(/EditSourcePane-[\w-]+\.js/g, retired),
      });
    },
    { times: 1 },
  );
  await page.route(`**/assets/${retired}`, (route) =>
    route.fulfill({ status: 404, body: "Gone" }),
  );
  await page.goto(`/a/${id}`);
  const pen = page.getByRole("button", { name: "Edit artifact", exact: true });
  await expect(pen).toBeVisible();
  await expect(update(page)).toBeHidden();
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith(retired) && response.status() === 404,
    ),
    pen.click(),
  ]);
  await expect(update(page)).toContainText("Page couldn’t load fully.");
  await reload(page).click();
  await expect(pen).toBeVisible();
  await expect(update(page)).toBeHidden();
  await pen.click();
  await expect(page.locator("[data-edit-source-pane]")).toBeVisible();
  await failChunk(page);
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
  });
  await expect(reload(page)).toBeDisabled();
  await expect(update(page)).toContainText(
    "Finish your edits before reloading.",
  );
});

test("an untouched Slides deck in Editing leaves Reload usable, unsaved slide work holds it", async ({
  page,
  member,
}) => {
  await rollout(page);
  const { id } = await publishViaApi(member.pat, {
    title: "Field notes",
    format: "slides",
    entry: "index.html",
    files: {
      "index.html": FIELD_NOTES_HTML,
      "slides.json": JSON.stringify(FIELD_NOTES_MANIFEST),
    },
  });
  await signInAsPerson(page, member.email);
  await page.goto(`/a/${id}`);
  const tools = page.getByRole("toolbar", { name: "Slide objects" });
  await expect(tools).toBeVisible();
  await expect(reload(page)).toBeEnabled();

  // A change on its way to the server, then one the server refused.
  let refuse!: () => void;
  const gate = new Promise<void>((resolve) => {
    refuse = resolve;
  });
  await page.route(
    `**${R.slidesEdit(id)}`,
    async (route) => {
      await gate;
      await route.fulfill({ status: 500, json: { error: "unavailable" } });
    },
    { times: 1 },
  );
  try {
    await tools.getByRole("button", { name: "Insert shape" }).click();
    await page.getByRole("button", { name: "Rectangle" }).click();
    await expect(update(page)).toContainText("Waiting for changes to save.");
    await expect(reload(page)).toBeDisabled();
  } finally {
    refuse();
  }
  await expect(update(page)).toContainText(
    "Finish your edits before reloading.",
  );
  await expect(reload(page)).toBeDisabled();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(reload(page)).toBeEnabled();

  // Text being typed on the slide itself.
  const title = page.frameLocator("iframe.oa-vframe").locator("h1");
  const box = await title.boundingBox();
  if (!box) throw new Error("no title");
  // The object layer lies over the frame, so this is a point, not a locator.
  await page.mouse.dblclick(box.x + 30, box.y + box.height / 4);
  await expect(tools).toContainText("Editing text");
  // The notice stays out of the way while the slide has the keyboard.
  await expect(update(page)).toBeHidden();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Tidal notes");
  await tools.getByRole("button", { name: "Done" }).click();
  await expect(reload(page)).toBeEnabled();

  // And what was typed is what a reload brings back.
  await Promise.all([
    page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame()),
    reload(page).click(),
  ]);
  await expect(title).toHaveText("Tidal notes");
});

test("an active Ask keeps focus and its undo window blocks Reload", async ({
  page,
  member,
}) => {
  const setVersion = await rollout(page, true);
  setVersion(null);
  const { id } = await publishViaApi(member.pat, {
    title: "Forecast",
    format: "html",
    content: "<h1>Forecast</h1>",
    comments: true,
  });
  const agent = await mcpWithToken(member.pat, "Analyst");
  try {
    const result = await agent.call("add_comment", {
      id,
      body: "Review the highlights.",
      ask: {
        question: "Include the forecast?",
        options: [
          { id: "keep", label: "Keep the chart" },
          { id: "revise", label: "Revise the chart" },
        ],
        to: [{ key: "me" }],
      },
    });
    expect(result.ok, result.text).toBe(true);
  } finally {
    await agent.close();
  }
  await page.goto(`/a/${id}?panel=open&tab=comments`);
  const option = page.locator("[data-option=keep]");
  await expect(option).toBeVisible();
  const start = Date.now();
  await page.clock.install({ time: new Date(start) });
  await page.clock.pauseAt(new Date(start + 60_000));
  await option.focus();
  await failChunk(page);
  await expect(option).toBeFocused();
  await expect(update(page)).toBeHidden();
  await option.click();
  const undo = page.getByRole("button", { name: "Undo send" });
  await expect(undo).toBeFocused();
  await expect(reload(page)).toBeDisabled();
  await expect(update(page)).toContainText("Waiting for changes to save.");
  await undo.click();
  await expect(undo).toBeHidden();
  await page.clock.resume();
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
  });
  await expect(reload(page)).toBeEnabled();
});

test("dismissal follows only this tab and build, Reload navigates once to the current URL", async ({
  page,
  context,
}) => {
  const setVersion = await rollout(page);
  await page.goto("/");
  await expect(update(page)).toContainText("Update available");
  await dismiss(page).click();
  await expect(update(page)).toBeHidden();
  await page.goto("/inbox");
  await expect(page.locator("[data-inbox-stream]")).toBeVisible();
  await failChunk(page);
  await expect(update(page)).toBeHidden();
  const other = await context.newPage();
  try {
    await rollout(other);
    await other.goto("/");
    await expect(update(other)).toBeVisible();
  } finally {
    await other.close();
  }
  await page.bringToFront();
  setVersion("999.2.0");
  await seedFallback(page, "999.2.0");
  await page.goto("/settings/profile?from=test#appearance");
  await expect(reload(page)).toBeEnabled();
  const url = page.url();
  const navigations: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  });
  setVersion(null);
  await Promise.all([
    page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame()),
    reload(page).click(),
  ]);
  await expect(page.getByLabel("Display name", { exact: true })).toBeVisible();
  await expect(update(page)).toBeHidden();
  expect(navigations).toEqual([url]);
});

test("profile edits block reload through save, then yield to the success toast", async ({
  page,
  member,
}) => {
  await rollout(page);
  await page.goto("/settings/profile");
  const name = page.getByLabel("Display name", { exact: true });
  await expect(reload(page)).toBeEnabled();
  // The profile suggests a unique handle from this name in both browsers.
  const displayName = `Adrienne ${member.email.split("@")[0]}`;
  await name.fill(displayName);
  await expect(update(page)).toBeHidden();
  await name.blur();
  await expect(reload(page)).toBeDisabled();
  await expect(update(page)).toContainText(
    "Finish your edits before reloading.",
  );

  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await page.route(`**${R.me}`, async (route) => {
    if (route.request().method() === "PATCH") await gate;
    await route.fallback();
  });
  const navigations: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  });
  try {
    await page
      .getByRole("button", { name: "Save", exact: true })
      .first()
      .click();
    await expect(update(page)).toContainText("Waiting for changes to save.");
    await expect(reload(page)).toBeDisabled();
  } finally {
    finish();
  }
  const toast = page.locator("[data-sonner-toast]");
  await expect(toast).toBeVisible();
  await expect(update(page)).toBeHidden();
  await toast.locator("[data-close-button]").click();
  await expect(reload(page)).toBeEnabled();
  await expect(name).toHaveValue(displayName);
  expect(navigations).toEqual([]);
});

for (const width of [1280, 390]) {
  const phone = width === 390;
  test.describe(`update notice at ${width}px`, () => {
    test.use({
      viewport: { width, height: 844 },
      hasTouch: phone,
      reducedMotion: "reduce",
    });

    test("a list response leaves the page still and clears selection controls", async ({
      page,
      member,
    }) => {
      const first = await publishViaApi(member.pat, {
        title: "Meeting notes",
        format: "markdown",
        content: "# Meeting notes",
      });
      const setVersion = await rollout(page);
      setVersion(null);
      // Mine has the same Library grid without the independently loading
      // onboarding checklist above it.
      await page.goto("/mine?view=grid");
      const card = page.locator(`article[data-artifact-id="${first.id}"]`);
      await expect(card).toBeVisible();
      // The list can beat /me. The signed-in scope tabs add a row on phones
      // and the card's byline changes once the current user is known.
      await expect(
        page.getByRole("tab", { name: "Mine", exact: true, selected: true }),
      ).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await expect(update(page)).toBeHidden();
      const bounds = await card.boundingBox();
      // A regular list refetch is the only newer signal in this test.
      await page.route(
        (url) => url.pathname === R.artifacts,
        async (route) => {
          const response = await route.fetch();
          await route.fulfill({
            response,
            headers: { ...response.headers(), "x-oa-build": "999.3.0" },
          });
        },
      );
      await seedFallback(page, "999.3.0");
      await page.evaluate(() =>
        window.dispatchEvent(new Event("visibilitychange")),
      );
      await expect(update(page)).toBeVisible();
      expect(await card.boundingBox()).toEqual(bounds);
      await page.getByRole("button", { name: "Select", exact: true }).click();
      await card.getByRole("link", { name: "Meeting notes" }).click();
      const actions = page.locator("[data-library-selection-bar]");
      await expect(actions).toContainText("1 selected");
      await expect(reload(page)).toBeEnabled();
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        const notice = await update(page).boundingBox();
        const controls = await actions.boundingBox();
        if (!notice || !controls)
          throw new Error("Missing selection or update controls");
        expect(notice.x + notice.width).toBe(width - (phone ? 12 : 18));
        expect(
          notice.y + notice.height <= controls.y ||
            controls.y + controls.height <= notice.y,
        ).toBe(true);
        if (phone) {
          expect(notice.y + notice.height).toBeLessThanOrEqual(844 - 84);
          for (const button of [reload(page), dismiss(page)]) {
            const box = await button.boundingBox();
            expect(box?.height).toBe(28);
            expect(
              await button.evaluate((el) => {
                const r = el.getBoundingClientRect();
                return [-7, 7].every((dy) => {
                  const hit = document.elementFromPoint(
                    r.x + r.width / 2,
                    dy < 0 ? r.top + dy : r.bottom + dy,
                  );
                  return hit === el || el.contains(hit);
                });
              }),
            ).toBe(true);
          }
        }
      }
    });

    test("the notice clears Slides navigation and leaves Present usable", async ({
      page,
      member,
    }) => {
      // The real slide-frame bridge reports its state after the deck loads.
      // Present then appears and the controls wrap to a second row on phones.
      const { id } = await publishViaApi(member.pat, {
        title: "Field notes",
        format: "slides",
        entry: "deck.html",
        files: {
          "deck.html": `<!doctype html><div id="os-frame" class="os-frame" data-osd-canvas>
            <div class="os-page" data-idx="0">Field notes</div>
          </div><span id="os-cur">1</span>`,
          "slides.json": JSON.stringify({
            schemaVersion: 1,
            assets: [],
            slides: [{ id: "cover", title: "Field notes", text: "", alt: [] }],
          }),
        },
      });
      await rollout(page);
      await page.goto(`/a/${id}`);
      const controls = page.locator("nav.oa-slide-controls");
      const present = controls.getByRole("button", {
        name: "Present",
        exact: true,
      });
      await expect(present).toBeVisible();
      await expect(reload(page)).toBeEnabled();
      await page.evaluate(() => document.fonts.ready);
      await expect
        .poll(async () => {
          const [notice, nav, button] = await Promise.all([
            update(page).boundingBox(),
            controls.boundingBox(),
            present.boundingBox(),
          ]);
          if (!notice || !nav || !button) return -1;
          return Math.min(nav.y, button.y) - (notice.y + notice.height);
        })
        .toBeGreaterThanOrEqual(12);
      await present.click();
      await expect(
        controls.getByRole("button", { name: "Exit presentation" }),
      ).toBeVisible();
      await expect(update(page)).toBeHidden();
    });

    test("Comments, typing and unsent drafts yield only to a fresh tap", async ({
      page,
      member,
    }) => {
      const { id } = await publishViaApi(member.pat, {
        title: "Landing page",
        format: "html",
        content: "<h1>Plan your next hike</h1>",
        comments: true,
      });
      await rollout(page);
      await page.goto(`/a/${id}${phone ? "" : "?panel=open&tab=comments"}`);
      const note = page.getByRole("textbox", {
        name: "Comment on the whole page",
      });
      await expect(page.locator(".oa-vmain")).toBeVisible();
      await expect(update(page)).toBeVisible();
      if (phone) {
        await page
          .getByRole("button", { name: /^Comments/ })
          .first()
          .tap();
        await expect(page.locator("[data-sheet-height]")).toBeVisible();
        await expect(update(page)).toBeHidden();
      } else {
        await expect(note).toBeVisible();
        await expect(reload(page)).toBeEnabled();
        const main = await page.locator(".oa-vmain").boundingBox();
        if (!main) throw new Error("Missing viewer");
        // The text can change width while the page finishes loading. Only
        // the right edge is pinned to the live width of the Comments rail.
        const rightEdge = async () => {
          const box = await update(page).boundingBox();
          return box && box.x + box.width;
        };
        await expect.poll(rightEdge).toBe(main.x + main.width - 18);
        const divider = page.getByRole("separator", {
          name: "Resize comments",
        });
        await divider.press("ArrowLeft");
        await expect.poll(rightEdge).toBe(main.x + main.width - 18 - 16);
      }
      await note.fill("Unsent draft");
      await expect(note).toBeFocused();
      await expect(update(page)).toBeHidden();
      if (phone)
        await page
          .getByRole("button", { name: /^Close (comments|panel)$/i })
          .tap();
      else await note.blur();
      await expect(reload(page)).toBeDisabled();
      await expect(update(page)).toContainText(
        "Finish your edits before reloading.",
      );
      if (phone)
        await page
          .getByRole("button", { name: /^Comments/ })
          .first()
          .tap();
      await expect(note).toHaveValue("Unsent draft");
      await note.fill("");
      if (phone)
        await page
          .getByRole("button", { name: /^Close (comments|panel)$/i })
          .tap();
      else await note.blur();
      await expect(reload(page)).toBeEnabled();
      expect(new URL(page.url()).pathname).toBe(`/a/${id}`);
    });
  });
}
