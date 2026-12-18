import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page, webkit } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const tutorials = [
  ["get-started", "setup"],
  ["asks-and-comments", "comments"],
  ["formats", "formats"],
  ["memory", "memory"],
  ["sharing", "sharing"],
];
// Keep generated pages out of source scans when checks run in parallel.
const temp = mkdtempSync(resolve("node_modules/.landing-videos-"));
const directory = join(temp, "site");
const server = createTestHarness({
  workers: [
    {
      config: {
        name: "landing-videos",
        compatibility_date: "2026-10-01",
        assets: { directory },
      },
    },
  ],
});
let base: URL;
let browser: Browser;

beforeAll(async () => {
  // Exercise the configured Astro build without changing the regular dist
  // used by the rest of the suite, or requiring private recordings in CI.
  const manifest = join(temp, "landing.json");
  const ids = ["launch", ...tutorials.map(([, id]) => id)];
  writeFileSync(
    manifest,
    JSON.stringify(
      Object.fromEntries(
        ids.map((id) => [
          id,
          {
            title: `Watch ${id}`,
            themes: ["light", "dark"],
            cues: [{ start: 0, end: 60, voice: `Narration for ${id}.` }],
          },
        ]),
      ),
    ),
  );
  execFileSync("pnpm", ["exec", "astro", "build", "--outDir", directory], {
    env: {
      ...process.env,
      LANDING_V10: "true",
      LANDING_VIDEO_MANIFEST: manifest,
      LANDING_VIDEO_BASE_URL: "/films",
    },
  });
  ({ url: base } = await server.listen());
  browser = await chromium.launch();
}, 90_000);

afterAll(async () => {
  await browser?.close();
  await server.close();
  rmSync(temp, { recursive: true, force: true });
});

async function visit(
  path: string,
  {
    dark = false,
    freeze = false,
    client = browser,
    width = dark ? 390 : 1280,
  }: {
    dark?: boolean;
    freeze?: boolean;
    client?: Browser;
    width?: number;
  } = {},
) {
  const page = await client.newPage({
    viewport: { width, height: dark ? 844 : 850 },
    colorScheme: dark ? "dark" : "light",
  });
  let origin = base;
  if (client.browserType() === webkit) {
    // WebKit upgrades the loopback server's HTTP subresources under the site's
    // CSP. Give the same local build an HTTPS origin for this browser.
    origin = new URL("https://landing.test/");
    await page.route(`${origin.href}**`, async (route) => {
      const url = new URL(route.request().url());
      const response = await route.fetch({
        url: new URL(url.pathname, base).href,
      });
      await route.fulfill({ response });
    });
  }
  const requests: string[] = [];
  if (freeze) {
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  }
  await page.route("**/films/**", async (route) => {
    const url = new URL(route.request().url());
    requests.push(url.pathname);
    if (url.pathname.endsWith(".vtt")) {
      const id = url.pathname.split("/").at(-2);
      return route.fulfill({
        contentType: "text/vtt",
        body: `WEBVTT\n\n00:00:00.000 --> 00:01:00.000\nNarration for ${id}.\n`,
      });
    }
    if (url.pathname.endsWith(".png")) {
      return route.fulfill({ path: "public/og.png" });
    }
    // A silent test clip, generated with ffmpeg -f lavfi -i color=black:s=32x18:r=1/5
    // -t 60 -c:v libx264 -bf 0 -movflags +faststart -pix_fmt yuv420p blank.mp4
    return route.fulfill({
      path: "test-browser/fixtures/blank.mp4",
      headers: { "Accept-Ranges": "bytes" },
    });
  });
  const response = await page.goto(new URL(path, origin).href);
  expect(await response?.headerValue("content-security-policy")).toContain(
    "default-src 'self'",
  );
  await page.evaluate(() => document.fonts.ready);
  expect(requests).toEqual([]);
  return page;
}

async function playing(page: Page, dir: string) {
  // WebKit can show the first frame and caption with paused === false while
  // stalled at 0:00. Wait for the playback clock to advance.
  await page.waitForFunction(() => {
    const v = document.querySelector("video");
    return (
      v &&
      !v.paused &&
      v.currentTime > 0.25 &&
      v.querySelector("track")?.readyState === HTMLTrackElement.LOADED &&
      v.textTracks[0].activeCues?.length === 1
    );
  });
  const video = page.locator(
    "video[controls][playsinline][preload=none]:visible",
  );
  expect(await video.getAttribute("poster")).toBe(`${dir}/poster.png`);
  expect(await video.getAttribute("src")).toBe(`${dir}/video.mp4`);
  const track = video.locator('track[default][kind="captions"][srclang="en"]');
  expect(await track.getAttribute("src")).toBe(`${dir}/captions.en.vtt`);
  expect(
    await video.evaluate((v: HTMLVideoElement) => v.textTracks[0].mode),
  ).toBe("showing");
}

it("starts the overview by keyboard in the selected theme, stops it and restores focus", async () => {
  const page = await visit("/");
  const watch = page.getByRole("button", {
    name: "Watch overview 1:00, Watch launch",
    exact: true,
  });
  const dialog = page.getByRole("dialog", { name: "Watch launch" });
  expect(await dialog.count()).toBe(0);
  await page.locator("#pause").click();
  await page.locator(".hero-top [data-theme-toggle]").click();
  for (const action of ["Escape", "Close video"]) {
    await watch.focus();
    await page.keyboard.press("Enter");
    await dialog.waitFor();
    await playing(page, "/films/dark/launch");
    expect(await page.locator("#movie video:focus").count()).toBe(1);
    await dialog.getByText("Transcript", { exact: true }).click();
    if (action === "Escape") await page.keyboard.press("Escape");
    else await dialog.getByRole("button", { name: action }).click();
    await page.locator("#watch:focus").waitFor();
    expect(await dialog.count()).toBe(0);
    expect(
      await page.locator("video").evaluate((v: HTMLVideoElement) => v.paused),
    ).toBe(true);
    expect(await page.locator("#pause").getAttribute("aria-label")).toBe(
      "Play the demo",
    );
  }
  await page.close();
});

it("suspends a running board until the overview closes", async () => {
  const page = await visit("/", { freeze: true });
  const scene = page.locator("#scene");
  await page.clock.runFor(450);
  await page.locator("#watch").click();
  await page.locator("#movie[open]").waitFor();
  const paused = await scene.innerHTML();
  await page.clock.runFor(2500);
  expect(await scene.innerHTML()).toBe(paused);
  await page.keyboard.press("Escape");
  await page.clock.runFor(2500);
  expect(await scene.innerHTML()).not.toBe(paused);
  await page.close();
});

for (const dark of [false, true]) {
  it.each(tutorials)(
    `plays %s in place with ${dark ? "dark" : "light"} footage and a transcript`,
    async (slug, id) => {
      const page = await visit(`/docs/${slug}/`, { dark });
      const unit = page.locator(".prose > .lede + .videoUnit");
      const film = unit.locator(".film");
      const size = () =>
        film.evaluate((el) => [el.clientWidth, el.clientHeight]);
      const before = await size();
      expect(Math.abs((before[0] * 9) / 16 - before[1])).toBeLessThan(1);
      expect(await unit.locator(".start time").textContent()).toBe("1:00");
      await unit
        .getByRole("button", { name: `Play 1:00, Watch ${id}`, exact: true })
        .click();
      await playing(page, `/films/${dark ? "dark" : "light"}/${id}`);
      expect(await size()).toEqual(before);
      expect(await page.getByRole("dialog").count()).toBe(0);
      const transcript = unit.locator(".transcript");
      const line = transcript.getByText(`Narration for ${id}.`);
      expect(await line.isVisible()).toBe(false);
      await transcript.locator("summary").click();
      expect(await line.isVisible()).toBe(true);
      await transcript.locator("summary").press("Enter");
      expect(await line.isVisible()).toBe(false);
      await page.close();
    },
  );
}

it.each([
  { path: "/", id: "launch", width: 390, file: "video.mp4" },
  { path: "/docs/get-started/", id: "setup", width: 1280, file: "video.mp4" },
  {
    path: "/docs/get-started/",
    id: "setup",
    width: 1280,
    file: "captions.en.vtt",
  },
])(
  "WebKit resumes $id at $width px after a 503 for $file",
  async ({ path, id, width, file }) => {
    const client = await webkit.launch();
    try {
      const page = await visit(path, { client, width, dark: true });
      await page.route(
        `**/${file}`,
        (route) => route.fulfill({ status: 503 }),
        { times: 1 },
      );
      await page.locator(id === "launch" ? "#watch" : ".start").click();
      await page.locator(".error button:focus").waitFor();
      if (file === "video.mp4") {
        await page.waitForFunction(
          () =>
            document.querySelector("track")?.readyState ===
            HTMLTrackElement.LOADED,
        );
      }
      await page.getByRole("button", { name: "Try again" }).click();
      await playing(page, `/films/dark/${id}`);
    } finally {
      await client.close();
    }
  },
);

it.each(["video.mp4", "captions.en.vtt"])(
  "keeps the transcript after a failed %s, retries and replays",
  async (file) => {
    const page = await visit("/docs/memory/");
    await page.route(`**/${file}`, (route) => route.fulfill({ status: 404 }), {
      times: 1,
    });
    await page.locator(".start").click();
    await page.locator(".error button:focus").waitFor();
    expect(await page.locator(".error").innerText()).toContain(
      "Video unavailable",
    );
    await page.locator(".transcript summary").click();
    expect(await page.locator(".transcript").innerText()).toContain(
      "Narration for memory.",
    );
    await page.getByRole("button", { name: "Try again" }).click();
    await playing(page, "/films/light/memory");
    await page.locator("video").evaluate((v: HTMLVideoElement) => {
      v.currentTime = v.duration - 0.1;
    });
    await page.locator(".end button:focus").waitFor();
    expect(await page.locator("video[inert]:not([controls])").isVisible()).toBe(
      true,
    );
    // The short fixture is fully buffered. Replay must not reload the cut.
    const reloads: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/video.mp4")) reloads.push(request.url());
    });
    await page.getByRole("button", { name: "Replay" }).click();
    await playing(page, "/films/light/memory");
    expect(reloads).toEqual([]);
    expect(await page.locator("video[inert]").count()).toBe(0);
    await page.close();
  },
);
