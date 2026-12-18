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

/** A fixed start for the paused clock. */
const T0 = new Date("2026-01-01T09:00:00Z").getTime();
const DAY = 24 * 60 * 60 * 1000;

const masters = [
  "mark.svg",
  "mark-light.svg",
  "mark-dark.svg",
  "mark-on-accent.svg",
  "logo.svg",
  "logo-dark.svg",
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

test("sign-in stays available while formation plays once, then holds", async ({
  page,
}) => {
  await mockAccessProviders(page);
  // Paused before the page loads, at a fixed time: the formation can't play on
  // the real clock while the test looks, and pauseAt never races a moving clock
  // into the past ("fast-forward to the past", which ejected #3590). The
  // blank page's clock runs from install, so it starts a day early: however
  // long the runner stalls, pauseAt(T0) is still ahead of it.
  await page.clock.install({ time: T0 - DAY });
  await page.clock.pauseAt(T0);
  await page.goto("/sign-in");
  const canvas = page.locator(".oa-formation canvas");
  const link = page.getByRole("link", {
    name: "Continue with Cloudflare Access",
  });
  // Loading needs its timers: step the paused clock a frame at a time until
  // sign-in shows. The formation starts with it and has played a few frames.
  let stepped = 0;
  await expect
    .poll(async () => {
      await page.clock.runFor(16);
      stepped += 16;
      return link.isVisible();
    })
    .toBe(true);
  expect(stepped).toBeLessThan(1000);
  await expect(link).toHaveAttribute("href", "/auth/login");
  // Mid-formation (one more frame, whatever mounted last): the canvas plays
  // and sign-in stays usable.
  await page.clock.runFor(16);
  await expect(canvas).toBeVisible();
  await expect(link).toBeVisible();
  await page.clock.runFor(2300);
  await expect(canvas).toBeHidden();
  await expect(page.locator(".oa-formation svg")).toBeVisible();
  await page.clock.runFor(5000);
  await expect(canvas).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Replay logo animation" }),
  ).toHaveCount(0);
});

test("reduced motion stops an active formation on the final mark", async ({
  page,
}) => {
  await mockAccessProviders(page);
  await page.clock.install();
  await page.goto("/sign-in");
  await expect(page.locator(".oa-formation canvas")).toBeVisible();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator(".oa-formation canvas")).toBeHidden();
  await expect(page.locator(".oa-formation svg")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Continue with Cloudflare Access" }),
  ).toBeVisible();
});

test("provider loading does not move the animation", async ({ page }) => {
  await page.addInitScript((providers) => {
    const originalFetch = window.fetch;
    window.fetch = async (...args: Parameters<typeof fetch>) => {
      const input = args[0];
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/auth/providers")) {
        await new Promise<void>((resolve) => {
          (
            window as Window & { releaseProviders?: () => void }
          ).releaseProviders = resolve;
        });
        return Response.json(providers);
      }
      return originalFetch(...args);
    };
  }, accessProviders);
  await page.goto("/sign-in");
  await page.locator(".oa-formation").waitFor();
  await page.waitForFunction(() => "releaseProviders" in window);
  await page.evaluate(() => document.fonts.ready);
  const loading = await page.locator(".oa-formation").boundingBox();
  await expect(page.getByText("Self-hosted on Cloudflare")).toHaveCount(0);
  await page.evaluate(() => {
    const release = (window as Window & { releaseProviders?: () => void })
      .releaseProviders;
    if (!release) throw new Error("Provider request did not start");
    release();
  });
  await expect(
    page.getByRole("heading", { name: "Log in", exact: true }),
  ).toBeVisible();
  const ready = await page.locator(".oa-formation").boundingBox();
  expect(ready).toEqual(loading);
});
