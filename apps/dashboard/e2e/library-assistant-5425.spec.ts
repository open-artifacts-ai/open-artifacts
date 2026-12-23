import { expect, type Page, test } from "@playwright/test";

// #5425: the Library Assistant against its design (SwTcYuugFHj4ogd3 v7).
const ON = "flags=agents.hosted_ai,slides.enabled";
const INSTALLS = [
  ["self-hosted", ""],
  ["hosted", "&hosted=solo"],
] as const;

const pill = (page: Page) =>
  page.getByRole("button", { name: "Open Assistant" }).first();
const dialog = (page: Page) => page.getByRole("dialog");

/** Every animation running anywhere on the pill, its pseudo-elements too. */
const motion = (page: Page) =>
  pill(page).evaluate((el) =>
    el.getAnimations({ subtree: true }).map((a) => {
      const effect = a.effect as KeyframeEffect;
      const timing = effect.getTiming();
      return {
        name: (a as CSSAnimation).animationName,
        on: effect.pseudoElement,
        duration: timing.duration,
        forever: timing.iterations === Number.POSITIVE_INFINITY,
      };
    }),
  );

const rim = (page: Page) =>
  pill(page).evaluate((el) => {
    const ring = el.querySelector(".oa-lib-rim") as Element;
    const moving = getComputedStyle(ring, "::before");
    return {
      easing: moving.animationTimingFunction,
      moving: moving.display,
      inset: getComputedStyle(ring, "::after").top,
      hitTop: getComputedStyle(el, "::after").top,
    };
  });

async function ask(page: Page, text: string) {
  await dialog(page).getByLabel("Prompt").fill(text);
  await dialog(page).getByLabel("Prompt").press("Control+Enter");
}

async function open(page: Page, url: string) {
  await page.goto(url);
  await pill(page).click();
  await expect(dialog(page)).toBeVisible();
}

for (const [install, q] of INSTALLS) {
  test.describe(install, () => {
    test("shows nothing while the flag is off", async ({ page }) => {
      await page.goto(`/?folders=1${q}`);
      await expect(
        page.getByRole("heading", { name: "Library" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Open Assistant" }),
      ).toHaveCount(0);
    });

    test("answers with a linked source, then saves it as a page", async ({
      page,
    }) => {
      await open(page, `/?${ON}${q}`);
      await ask(page, "Which color for Ask badges?");
      await expect(dialog(page).getByText(/Use gold for Ask/)).toBeVisible();
      await expect(dialog(page).getByLabel("Prompt")).toBeFocused();
      await expect(
        dialog(page).locator('.oa-lib-reply a[href^="/a/"]'),
      ).toBeVisible();
      await dialog(page).getByRole("button", { name: "Save as page" }).click();
      await expect(dialog(page).getByText("Library · Only me")).toBeVisible();
      await dialog(page).getByRole("button", { name: "Create Doc" }).click();
      await expect(page).toHaveURL(/\/a\//);
      await expect(dialog(page)).toHaveCount(0);
    });

    test("drafts slides, and a format change redrafts", async ({ page }) => {
      await open(page, `/?${ON}${q}`);
      await ask(page, "Make slides about Ask badge colors");
      const panel = dialog(page);
      await expect(panel.getByText(/01 OF 02/)).toBeVisible();
      await panel.getByRole("button", { name: "Next slide →" }).click();
      await expect(panel.getByText("Keep counts legible")).toBeVisible();
      await panel.getByLabel("Format").selectOption("html");
      await expect(
        panel.getByRole("button", { name: "Keep Slides" }),
      ).toBeFocused();
      await panel.getByRole("button", { name: "Keep Slides" }).click();
      await expect(panel.getByLabel("Format")).toBeFocused();
      await expect(panel.getByLabel("Format")).toHaveValue("slides");
      await panel.getByLabel("Format").selectOption("html");
      await panel.getByRole("button", { name: "Redraft as HTML" }).click();
      await expect(
        panel.getByRole("button", { name: "Create HTML" }),
      ).toBeVisible();
      await panel.getByRole("button", { name: "Revise" }).click();
      await expect(panel.getByLabel("Prompt")).toHaveValue(
        "Make slides about Ask badge colors",
      );
    });

    // #5719, design q5FsTgmcBSp6yRsM v3: only the 1px rim moves.
    test("only the pill's rim moves, one pass every 8s", async ({ page }) => {
      await page.goto(`/?${ON}${q}`);
      await expect(pill(page)).toBeVisible();
      expect(await motion(page)).toEqual([
        {
          name: "oa-lib-flow",
          on: "::before",
          duration: 8000,
          forever: true,
        },
      ]);
      expect(await rim(page)).toEqual({
        easing: "linear",
        moving: "block",
        inset: "1px",
        hitTop: "-4px",
      });
      // Hover deepens the shadow and nothing else: the pill stays put.
      const before = await pill(page).boundingBox();
      const shadow = await pill(page).evaluate(
        (el) => getComputedStyle(el).boxShadow,
      );
      await pill(page).hover();
      await expect(pill(page)).not.toHaveCSS("box-shadow", shadow);
      await expect(pill(page)).toHaveCSS("translate", "none");
      expect(await pill(page).boundingBox()).toEqual(before);
    });

    test("reduced motion leaves a still two-tone rim", async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(`/?${ON}${q}`);
      await expect(pill(page)).toBeVisible();
      expect(await motion(page)).toEqual([]);
      expect((await rim(page)).moving).toBe("none");
      await expect(pill(page)).toHaveCSS("transition-property", "none");
      await expect(pill(page).locator(".oa-lib-rim")).toHaveCSS(
        "background-image",
        /^linear-gradient/,
      );
    });

    test("Pause border stills the rim on this device", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, `/?${ON}${q}`);
      const pause = dialog(page).getByRole("button", { name: "Pause border" });
      const resume = dialog(page).getByRole("button", {
        name: "Resume border",
      });
      const closing = dialog(page).getByRole("button", { name: "Close" });
      // A 28px face with a 44px touch height, clear of Close.
      const box = await pause.boundingBox();
      const next = await closing.boundingBox();
      if (!box || !next) throw new Error("no header buttons");
      await expect(pause).toHaveCSS("height", "28px");
      expect(box.x + box.width).toBeLessThanOrEqual(next.x);
      expect(
        await pause.evaluate((el) => getComputedStyle(el, "::after").top),
      ).toBe("-8px");
      await pause.focus();
      await page.keyboard.press("Enter");
      await expect(resume).toBeFocused();
      await closing.click();
      await expect(pill(page)).toBeVisible();
      expect(await motion(page)).toEqual([]);

      await page.reload();
      await expect(pill(page)).toBeVisible();
      expect(await motion(page)).toEqual([]);
      await pill(page).click();
      await resume.click();
      await closing.click();
      await expect(pill(page)).toBeVisible();
      expect(await motion(page)).toHaveLength(1);
    });

    test("reduced motion omits the pause control", async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await open(page, `/?${ON}${q}`);
      await expect(
        dialog(page).getByRole("button", { name: /border$/ }),
      ).toHaveCount(0);
      // The setting can change under an open panel.
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await expect(
        dialog(page).getByRole("button", { name: "Pause border" }),
      ).toBeVisible();
    });

    test("the panel header fits a 320px phone", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 700 });
      await open(page, `/?${ON}${q}`);
      const header = dialog(page).locator("header");
      expect(
        await header.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBe(0);
      await expect(header.getByRole("heading")).toHaveCSS("height", /^2/);
      await expect(
        header.getByRole("button", { name: "Close" }),
      ).toBeInViewport({ ratio: 1 });
    });

    for (const [scheme, face, edge] of [
      ["light", "rgb(255, 255, 255)", "rgb(56, 104, 208)"],
      ["dark", "rgb(37, 44, 65)", "rgb(168, 198, 255)"],
    ] as const) {
      test(`the pill's ${scheme} face and focus ring`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await open(page, `/?${ON}${q}`);
        await expect(dialog(page).getByLabel("Prompt")).toBeFocused();
        // Escape hands focus back by keyboard, so the ring shows.
        await page.keyboard.press("Escape");
        await expect(pill(page)).toBeFocused();
        await expect(pill(page)).toHaveCSS("background-color", face);
        await expect(pill(page)).toHaveCSS("outline", `${edge} solid 3px`);
        await expect(pill(page)).toHaveCSS("outline-offset", "4px");
      });
    }

    test("Escape closes and returns focus to the pill", async ({ page }) => {
      await open(page, `/?${ON}${q}`);
      await expect(dialog(page).getByLabel("Prompt")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(dialog(page)).toHaveCount(0);
      await expect(pill(page)).toBeFocused();
    });

    test("an empty Library offers to start with Assistant", async ({
      page,
    }) => {
      await page.goto(`/?mock=empty-library&${ON}${q}`);
      const starter = page.locator("[data-library-assistant-starter]");
      await expect(
        starter.getByRole("heading", { name: "Start with Assistant" }),
      ).toBeVisible();
      await starter.getByRole("button", { name: "Open Assistant" }).click();
      await expect(dialog(page)).toBeVisible();
    });

    test("a failure keeps the prompt and offers Retry", async ({ page }) => {
      await open(page, `/?${ON}${q}`);
      await ask(page, "mock error");
      await expect(dialog(page).getByRole("alert")).toContainText(
        "Your prompt is still here.",
      );
      await expect(dialog(page).getByLabel("Prompt")).toHaveValue("mock error");
      await expect(
        dialog(page).getByRole("button", { name: "Retry" }),
      ).toBeVisible();
    });

    test("Stop keeps the prompt", async ({ page }) => {
      await open(page, `/?${ON}${q}`);
      await ask(page, "mock wait");
      await expect(dialog(page).getByText("Working on it…")).toBeVisible();
      await dialog(page).getByRole("button", { name: "Stop" }).click();
      await expect(dialog(page).getByLabel("Prompt")).toHaveValue("mock wait");
    });

    test("a lost create reply offers a status check", async ({ page }) => {
      await open(page, `/?${ON}${q}`);
      await ask(page, "Make a lost page");
      await dialog(page).getByRole("button", { name: "Create Doc" }).click();
      await expect(
        dialog(page).getByText("The save response was lost."),
      ).toBeVisible();
      await expect(
        dialog(page).getByRole("button", { name: "Check status" }),
      ).toBeVisible();
    });

    test("a shared folder needs the access checkbox", async ({ page }) => {
      await page.goto(
        `/f/FldQ4Launch00001?folders=1&${ON},folders.enabled${q}`,
      );
      await pill(page).click();
      await ask(page, "Make a doc about badges");
      const create = dialog(page).getByRole("button", { name: "Create Doc" });
      await expect(create).toBeDisabled();
      const box = dialog(page).getByRole("checkbox", {
        name: "I understand all folder members can access this page.",
      });
      await box.check();
      await expect(create).toBeEnabled();
      await dialog(page).getByLabel("Format").selectOption("html");
      await dialog(page).getByRole("button", { name: "Keep Doc" }).click();
      await expect(box).not.toBeChecked();
      await expect(create).toBeDisabled();
    });
  });
}

test("hosted shows the model pill with three models coming soon", async ({
  page,
}) => {
  await open(page, `/?${ON}&hosted=solo`);
  await dialog(page).getByRole("button", { name: /model/i }).click();
  await expect(page.getByText("Coming soon")).toHaveCount(3);
  // Escape closes the menu first, not the panel.
  await page.keyboard.press("Escape");
  await expect(page.getByText("Coming soon")).toHaveCount(0);
  await expect(dialog(page)).toBeVisible();
});

test("self-hosted shows a static model badge", async ({ page }) => {
  await open(page, `/?${ON}`);
  await expect(dialog(page).getByText(/Self-hosted/)).toBeVisible();
  await expect(
    dialog(page).getByRole("button", { name: /model/i }),
  ).toHaveCount(0);
});

test("a guest gets no Assistant", async ({ page }) => {
  await page.goto(`/?hosted=solo&role=guest&${ON}`);
  await expect(
    page.getByRole("heading", { name: /Library|Shared/ }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open Assistant" }),
  ).toHaveCount(0);
});

test("a phone fits the panel and keeps 16px type", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, `/?${ON}&hosted=solo`);
  const box = await dialog(page).boundingBox();
  expect(box?.x).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(390);
  await expect(dialog(page).getByLabel("Prompt")).toHaveCSS(
    "font-size",
    "16px",
  );
});
