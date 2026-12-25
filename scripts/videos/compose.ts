import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { chromium, type Page } from "@playwright/test";
import { card, css } from "./cards.ts";
import { director, type Take } from "./film.ts";
import { assemble, encodeShot, type Theme } from "./media.ts";
import { paint } from "./stage.ts";
import { type Film, type FilmId, filmIds, films } from "./storyboards.ts";
import { fps, output, timeline } from "./timeline.ts";

// Draws the finished film from its take. Usage: compose.ts [film] [light|dark]
// OA_VIDEO_SHEET=2 saves two stills per second to dist/sheets instead.
const pick = process.argv.slice(2);
const ids = filmIds.filter(
  (id) => !pick.some((arg) => arg in films) || pick.includes(id),
);
const themes = (["light", "dark"] as const).filter(
  (theme) =>
    !pick.some((arg) => arg === "light" || arg === "dark") ||
    pick.includes(theme),
);
const only = process.env.OA_VIDEO_SHOT;
const rate = Number(process.env.OA_VIDEO_SHEET ?? 0);
const jobs = Number(process.env.OA_VIDEO_JOBS ?? 6);

const require = createRequire(
  new URL("../../packages/ui/package.json", import.meta.url),
);
const faces = [400, 500, 600]
  .map((weight) => {
    const file = readFileSync(
      require.resolve(
        `@fontsource/geist/files/geist-latin-${weight}-normal.woff2`,
      ),
    );
    return `@font-face{font-family:Geist;font-weight:${weight};src:url(data:font/woff2;base64,${file.toString("base64")})}`;
  })
  .join("");

type Work = { id: FilmId; theme: Theme; shot: number; frames: number };

async function stage(page: Page, id: FilmId, theme: Theme) {
  const takes = resolve("dist/takes", theme, id);
  await page.unrouteAll();
  await page.route("**/*", (route) => {
    const { pathname } = new URL(route.request().url());
    return pathname === "/"
      ? route.fulfill({ contentType: "text/html", body: html(id, theme) })
      : route.fulfill({
          path: join(takes, pathname),
          headers: { "cache-control": "max-age=9999" },
        });
  });
  await page.goto("https://film.test/");
  await page.evaluate(() =>
    Promise.all(
      [400, 500, 600].map((w) => document.fonts.load(`${w} 40px Geist`)),
    ),
  );
  const take: Take = JSON.parse(readFileSync(join(takes, "take.json"), "utf8"));
  return { take, frame: director(films[id], take) };
}

function html(id: FilmId, theme: Theme) {
  const film: Film = films[id];
  const ticks = film.shots.map(() => "<i><b></b></i>").join("");
  return `<!doctype html><html data-theme="${theme}"><style>${faces}${css}</style>
<div id="tiles"></div><div id="card"></div><div id="over"><div id="brand">${film.label ?? ""}<div id="ticks">${ticks}</div></div><div id="title"></div></div></html>`;
}

const queue: Work[] = themes.flatMap((theme) =>
  ids.flatMap((id) =>
    timeline(films[id])
      .map(({ key, frames }, shot) => ({ id, theme, shot, frames, key }))
      .filter(({ key }) => !only || only.split(",").includes(key)),
  ),
);
// Long shots first, so no worker is left with one at the end.
queue.sort((a, b) => b.frames - a.frames);
if (rate && !only)
  for (const { theme, id } of queue)
    rmSync(resolve("dist/sheets", theme, id), { recursive: true, force: true });
const left = new Map<string, number>();
for (const { theme, id } of queue)
  left.set(`${theme}/${id}`, (left.get(`${theme}/${id}`) ?? 0) + 1);

async function worker() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: output });
    const cdp = await page.context().newCDPSession(page);
    let current = "";
    let scene: Awaited<ReturnType<typeof stage>> | undefined;
    for (let work = queue.shift(); work; work = queue.shift()) {
      const { id, theme, shot, frames } = work;
      const film: Film = films[id];
      const name = `${theme}/${id}`;
      if (!scene || current !== name) scene = await stage(page, id, theme);
      current = name;
      const { frame, take } = scene;
      const start = timeline(film)[shot].start * fps;
      const { stills } = take.shots[shot];
      const drawn = card(id, film, film.shots[shot]).replace(
        /data-still="(\w+)"/g,
        (_, still) => `src="${stills[still]}"`,
      );
      const draw = async (n: number) => {
        await page.evaluate(paint, {
          state: frame(start + n),
          card: drawn,
          ticks: film.label ? film.shots.length : 0,
        });
        const { data } = await cdp.send("Page.captureScreenshot", {
          format: "png",
          optimizeForSpeed: true,
        });
        return Buffer.from(data, "base64");
      };
      const dir = resolve(rate ? "dist/sheets" : "dist/work", theme, id);
      mkdirSync(dir, { recursive: true });
      if (rate) {
        for (let n = Math.floor(fps / rate / 2); n < frames; n += fps / rate)
          writeFileSync(
            join(dir, `${String(start + n).padStart(5, "0")}.png`),
            await draw(n),
          );
        continue;
      }
      await encodeShot(
        dir,
        shot,
        (async function* () {
          for (let n = 0; n < frames; n++) yield await draw(n);
        })(),
      );
      // The poster is a settled frame, near the end of its shot.
      if (film.shots[shot].key === film.poster)
        writeFileSync(join(dir, "poster.png"), await draw(frames - 30));
      const remaining = (left.get(name) ?? 0) - 1;
      left.set(name, remaining);
      if (!only && remaining === 0) {
        assemble(dir, film, resolve("dist", theme, id));
        console.log(`${name} is ready`);
      }
    }
  } finally {
    await browser.close();
  }
}
await Promise.all(Array.from({ length: jobs }, worker));
