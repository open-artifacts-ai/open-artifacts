import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const accessProviders = {
  mode: "access",
  hosted: false,
  providers: [{ id: "access", start: "/auth/login" }],
};

async function mockAccessProviders(page: Page) {
  await page.addInitScript((providers) => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      return url.includes("/auth/providers")
        ? Promise.resolve(Response.json(providers))
        : fetch(input, init);
    };
  }, accessProviders);
}

const masters = [
  "mark.svg",
  "mark-light.svg",
  "mark-dark.svg",
  "mark-on-accent.svg",
  "logo.svg",
  "logo-dark.svg",
  "logo-sky.svg",
].map((name) => ({
  name,
  source: readFileSync(
    new URL(`../../../packages/ui/src/brand/${name}`, import.meta.url),
    "utf8",
  ),
}));

test("standard brand masters have a centered core and four equal gaps", async ({
  page,
}) => {
  await page.goto("/sign-in");
  const boxes = await page.evaluate(
    (assets) =>
      assets.map(({ name, source }) => {
        const doc = new DOMParser().parseFromString(source, "image/svg+xml");
        const accent = doc.querySelectorAll("path")[1]?.getAttribute("d");
        if (!accent) throw new Error(`${name}: missing accent path`);
        const corePath = accent.slice(accent.lastIndexOf("M"));
        const svg = document.createElementNS(
          "http://www.w3.org/2000/svg",
          "svg",
        );
        const path = document.createElementNS(
          svg.namespaceURI,
          "path",
        ) as SVGPathElement;
        path.setAttribute("d", corePath);
        svg.style.position = "absolute";
        svg.style.left = "-10000px";
        svg.append(path);
        document.body.append(svg);
        const { x, y, width, height } = path.getBBox();
        svg.remove();
        return {
          name,
          center: [x + width / 2, y + height / 2],
          gaps: [x - 6, y - 6, 26 - x - width, 26 - y - height],
        };
      }),
    masters,
  );
  for (const { name, center, gaps } of boxes) {
    expect(center, name).toEqual([16, 16]);
    expect(gaps, name).toEqual([4, 4, 4, 4]);
  }
});

const signIn = async (page: Page) => {
  await mockAccessProviders(page);
  await page.goto("/sign-in");
  await expect(
    page.getByRole("link", { name: "Continue with single sign-on" }),
  ).toHaveAttribute("href", "/auth/login");
};

/** The play state of the picture's repeating message dot. */
const dot = (page: Page) =>
  page
    .locator(".oa-auth .scene .dot")
    .evaluate((el) => getComputedStyle(el).animationPlayState);

for (const [width, height] of [
  [1280, 820],
  [390, 844],
]) {
  test(`the picture plays, pauses and resumes at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await signIn(page);
    await expect.poll(() => dot(page)).toBe("running");
    await page.getByRole("button", { name: "Pause animation" }).click();
    expect(await dot(page)).toBe("paused");
    await page.getByRole("button", { name: "Play animation" }).click();
    expect(await dot(page)).toBe("running");
    await expect(
      page.locator("body").evaluate((el) => el.scrollWidth),
    ).resolves.toBeLessThanOrEqual(width);
  });

  test(`reduced motion starts still and the button plays it at ${width}px`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height });
    await signIn(page);
    expect(await dot(page)).toBe("paused");
    await page.getByRole("button", { name: "Play animation" }).click();
    expect(await dot(page)).toBe("running");
  });
}

/** Rightmost rendered edge of the pitch text lines (accounts for text-wrap: balance). */
const pitchTextRight = async (page: Page) => {
  await page.evaluate(() => document.fonts.ready);
  return page.locator(".oa-auth .tag").evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = [...range.getClientRects()];
    if (rects.length === 0) throw new Error("Pitch text has no rendered lines");
    return Math.max(...rects.map((r) => r.right));
  });
};

for (const width of [901, 960, 1000]) {
  test(`reduced-motion play button is a 44px circle clearing the pitch at ${width}px (#5964)`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 820 });
    await signIn(page);

    const play = page.getByRole("button", { name: "Play animation" });
    await expect(play).toBeVisible();
    await expect(play).toHaveAccessibleName("Play animation");
    await expect(play.locator("span")).toBeHidden();

    const btnBox = await play.boundingBox();
    const textRight = await pitchTextRight(page);
    if (!btnBox) throw new Error("Play button has no bounding box");
    expect(Math.round(btnBox.width)).toBe(44);
    expect(Math.round(btnBox.height)).toBe(44);
    expect(btnBox.x).toBeGreaterThan(textRight);

    await expect(
      page.locator("body").evaluate((el) => el.scrollWidth),
    ).resolves.toBeLessThanOrEqual(width);

    await play.click();
    expect(await dot(page)).toBe("running");
  });
}

test("reduced-motion play button keeps its label at 1001px and clears the pitch (#5964)", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1001, height: 820 });
  await signIn(page);

  const play = page.getByRole("button", { name: "Play animation" });
  await expect(play).toBeVisible();
  await expect(play).toHaveAccessibleName("Play animation");
  await expect(play.locator("span")).toBeVisible();
  await expect(play.locator("span")).toHaveText("Play animation");

  const btnBox = await play.boundingBox();
  const textRight = await pitchTextRight(page);
  if (!btnBox) throw new Error("Play button has no bounding box");
  expect(btnBox.width).toBeGreaterThan(44);
  expect(Math.round(btnBox.height)).toBe(44);
  expect(btnBox.x).toBeGreaterThan(textRight);
});

for (const colorScheme of ["light", "dark"] as const) {
  for (const [width, height, expectText] of [
    [1280, 820, true],
    [390, 844, false],
  ] as const) {
    test(`reduced-motion play button clears the pitch at ${width}px in ${colorScheme} mode (#5964)`, async ({
      page,
    }) => {
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme });
      await page.setViewportSize({ width, height });
      await signIn(page);

      const play = page.getByRole("button", { name: "Play animation" });
      await expect(play).toBeVisible();
      await expect(play).toHaveAccessibleName("Play animation");
      if (expectText) {
        await expect(play.locator("span")).toBeVisible();
        await expect(play.locator("span")).toHaveText("Play animation");
      } else {
        await expect(play.locator("span")).toBeHidden();
      }

      const btnBox = await play.boundingBox();
      const textRight = await pitchTextRight(page);
      if (!btnBox) throw new Error("Play button has no bounding box");
      expect(Math.round(btnBox.height)).toBe(44);
      if (!expectText) expect(Math.round(btnBox.width)).toBe(44);
      expect(btnBox.x).toBeGreaterThan(textRight);
    });
  }
}
