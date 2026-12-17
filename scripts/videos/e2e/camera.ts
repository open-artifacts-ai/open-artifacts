import { copyFileSync, linkSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { assemble, encodeShot, type Theme } from "../media.ts";
import { type FilmId, films } from "../storyboards.ts";
import { fps, motion, timeline } from "../timeline.ts";

type Gesture =
  | "drag"
  | "hold"
  | { type: string; select?: boolean }
  | { update: () => Promise<void> };
export type Take = (
  key: string,
  target: Locator,
  gesture?: Gesture,
) => Promise<void>;
type Position = { x: number; y: number };

// Chromium screenshots omit the system pointer. Draw it where Playwright
// moves the mouse, outside the app's hit test. Use a touch ring on mobile.
async function point(page: Page, position: Position) {
  await page.mouse.move(position.x, position.y);
  await page.evaluate(({ x, y }) => {
    const pointer =
      document.querySelector<HTMLElement>("#capture-pointer") ??
      document.createElement("div");
    pointer.id = "capture-pointer";
    pointer.style.cssText = `position:fixed;pointer-events:none;z-index:2147483647;
      top:${y}px;left:${x}px;width:22px;height:26px;filter:drop-shadow(0 1px 2px #0006)`;
    if (window.innerWidth <= 420) {
      Object.assign(pointer.style, {
        width: "32px",
        height: "32px",
        border: "2px solid white",
        borderRadius: "50%",
        background: "#23407444",
        transform: "translate(-50%, -50%)",
      });
    } else {
      pointer.innerHTML =
        '<svg viewBox="0 0 22 26"><path d="M1 1L19 15L11 16L7 24Z" fill="#17181a" stroke="white" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    }
    if (!pointer.isConnected) document.body.append(pointer);
  }, position);
}

export function camera(id: FilmId, theme: Theme) {
  const film = films[id];
  const shots = timeline(film);
  const dir = test.info().outputPath("frames");
  mkdirSync(dir, { recursive: true });
  const stills = process.env.OA_VIDEO_STILLS === "1";
  let index = 0;
  let previous: { position: Position; page: Page } | undefined;

  const take: Take = async (key, target, gesture) => {
    const shot = shots[index];
    expect(key, "Shot order must match the narration").toBe(shot?.key);
    await test.step(key, async () => {
      const page = target.page();
      await expect(target).toBeVisible();
      await target.scrollIntoViewIfNeeded();
      await expect(target).toBeInViewport();
      await page.evaluate(() => document.fonts.ready);
      await target.evaluate((el) => el.ownerDocument.fonts.ready);
      const box = await target.boundingBox();
      const size = page.viewportSize();
      if (!box || !size) throw new Error(`No bounds for ${key}`);
      const capture = () =>
        page.screenshot({ animations: "disabled", caret: "hide" });
      let count = 0;
      const path = () =>
        join(dir, `${index}-${String(count++).padStart(4, "0")}.png`);
      const sample = async (frames = 1) => {
        if (stills) return;
        const file = path();
        writeFileSync(file, await capture());
        for (let n = 1; n < frames; n++) linkSync(file, path());
      };
      const updating = typeof gesture === "object" && "update" in gesture;
      const still = gesture === "hold" || updating;
      const drag = gesture === "drag";
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      const last = previous?.page === page ? previous.position : undefined;
      const start = drag
        ? { x, y }
        : last && last.x < size.width && last.y < size.height
          ? last
          : {
              x: Math.min(x + 80, size.width - 16),
              y: Math.min(y + 64, size.height - 16),
            };
      const end = { x, y: drag ? Math.max(50, y - 280) : y };
      if (drag) {
        await page.mouse.move(x, y);
        await page.mouse.down();
      }
      if (!stills && !still) {
        // pauseAt jumps the virtual clock. PNG compression time never
        // changes the number, positions or presentation time of samples.
        await page.clock.pauseAt(
          new Date((await page.evaluate(() => Date.now())) + 1000),
        );
        try {
          for (const { progress, ms } of motion) {
            await point(page, {
              x: start.x + progress * (end.x - start.x),
              y: start.y + progress * (end.y - start.y),
            });
            await page.clock.runFor(ms);
            await sample();
          }
          if (!drag) await sample(fps / 2);
        } finally {
          await page.clock.resume();
          await page.evaluate(() =>
            document.querySelector("#capture-pointer")?.remove(),
          );
        }
      } else if (drag) {
        await page.mouse.move(end.x, end.y, { steps: 10 });
      }
      if (drag) {
        await page.mouse.up();
        await expect(target).toHaveAttribute("aria-expanded", "true");
      } else if (updating) {
        // Same viewport before and after the real update. Discard variable
        // network time without cutting directly to the finished result.
        await page.mouse.move(0, 0);
        await sample(fps * 2);
        await gesture.update();
      } else if (typeof gesture === "object") {
        if (gesture.select) await target.click();
        // Keep the actual input events and hold each glyph for three frames.
        for (const character of gesture.type) {
          await page.keyboard.insertText(character);
          await sample(3);
        }
      }
      // The reading hold never obscures text with a cursor or hover menu.
      await page.mouse.move(0, 0);
      await sample();
      if (key === film.poster)
        writeFileSync(join(dir, "poster.png"), await capture());
      if (stills) writeFileSync(join(dir, `${key}.png`), await capture());
      expect(count).toBeLessThanOrEqual(shot.frames);
      previous = still ? undefined : { page, position: end };
    });
    index++;
  };
  return {
    take,
    finish() {
      expect(index).toBe(shots.length);
      if (stills) return;
      for (const [i, shot] of shots.entries()) {
        encodeShot(dir, i, shot.frames, theme);
      }
      assemble(dir, film);
      const out = join("dist", theme, id);
      mkdirSync(out, { recursive: true });
      for (const file of [
        "video.mp4",
        "captions.en.vtt",
        "poster.png",
        "timeline.json",
      ])
        copyFileSync(join(dir, file), join(out, file));
    },
  };
}
