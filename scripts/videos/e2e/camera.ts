import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import type { Layout, Step, TakeShot } from "../film.ts";
import type { Theme } from "../media.ts";
import { type Film, type FilmId, films } from "../storyboards.ts";
import { fps, timeline } from "../timeline.ts";

// Records a take: sharp stills of the real app plus where the pointer goes and
// what to look at. compose.ts draws the film from it. Nothing here depends on
// how fast this machine is, because a shot's clock only moves by these calls.

/** A window as wide or tall as its place in the picture, at a readable size. */
export const views: Record<Layout, { width: number; height: number }> = {
  split: { width: 1000, height: 803 },
  wide: { width: 1280, height: 683 },
  phone: { width: 390, height: 740 },
};

type Look = { on?: Locator; zoom?: number };
const seconds = (n: number) => Math.round(n * fps);

async function boxOf(locator: Locator) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  if (!box) throw new Error(`No bounds for ${locator}`);
  return box;
}

/** Waits for fonts, images and transitions: two identical pictures in a row. */
async function settled(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  let last: Buffer = Buffer.alloc(0);
  await expect(async () => {
    const next = await page.screenshot({ scale: "css", caret: "hide" });
    const same = next.equals(last);
    last = next;
    expect(same, "The page is still moving").toBe(true);
  }).toPass({ intervals: [0, 50, 100, 150], timeout: 15_000 });
}

export function camera(id: FilmId, theme: Theme) {
  const film: Film = films[id];
  const shots = timeline(film);
  const dir = resolve("dist/takes", theme, id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const take: TakeShot[] = [];
  let surface = 0;
  let shown = "";
  let count = 0;

  async function still(page: Page) {
    const src = `${String(count++).padStart(3, "0")}.png`;
    writeFileSync(
      join(dir, src),
      await page.screenshot({ animations: "disabled", caret: "hide" }),
    );
    return src;
  }

  function shotOf(key: string, layout: Layout) {
    const shot = shots[take.length];
    expect(key, "Shot order must match the narration").toBe(shot?.key);
    const steps: Step[] = [];
    const stills: Record<string, string> = {};
    take.push({ key, layout, steps, stills });
    let clock = 0;
    let page: Page | undefined;
    const live = () => {
      if (!page) throw new Error(`${key} needs show() first`);
      return page;
    };
    const plate = async (cut = false, settle = !cut) => {
      const target = live();
      if (settle) await settled(target);
      const view = target.viewportSize();
      if (!view) throw new Error("No viewport");
      const src = await still(target);
      steps.push({ at: clock, do: "plate", src, view, surface, cut });
    };
    const s = {
      /** Puts a page in the picture. The same address keeps the camera moving. */
      async show(next: Page, look: Look = {}) {
        page = next;
        const size = next.viewportSize();
        const place = `${new URL(next.url()).pathname}|${size?.width}`;
        const cut = place !== shown;
        if (cut) surface++;
        shown = place;
        await plate();
        // A highlight belongs to the shot that drew it.
        if (!cut && clock === 0) await s.ring(null);
        if (cut || look.on || look.zoom) await s.look(look, cut ? 1 : 54);
      },
      /** Adds a still to a drawn card without showing it as a window. */
      async still(name: string, from: Page) {
        await settled(from);
        stills[name] = await still(from);
      },
      async look({ on, zoom = 1 }: Look, frames = 66) {
        const box = on ? await boxOf(on) : null;
        steps.push({ at: clock, do: "focus", box, zoom, frames });
      },
      async ring(target: Locator | null) {
        const box = target ? await boxOf(target) : null;
        steps.push({ at: clock, do: "ring", box });
      },
      hold(time: number) {
        clock += seconds(time);
      },
      async point(target: Locator, time = 0.75) {
        await expect(target).toBeInViewport();
        const { x, y, width, height } = await boxOf(target);
        const at = { x: x + width / 2, y: y + height / 2 };
        steps.push({
          at: clock,
          do: "pointer",
          ...at,
          frames: seconds(time),
        });
        await live().mouse.move(at.x, at.y);
        clock += seconds(time);
        await plate();
      },
      /** Glides, presses and shows what the click really did. */
      async click(
        target: Locator,
        after?: () => Promise<unknown>,
        act: () => Promise<unknown> = () => target.click(),
      ) {
        await s.point(target);
        clock += 5;
        steps.push({ at: clock, do: "press" });
        clock += 5;
        await act();
        await after?.();
        await plate();
      },
      /** Shows a change the app made by itself. */
      async change(act: () => Promise<unknown>) {
        await act();
        await plate();
      },
      async type(text: string, each = 3) {
        s.hide();
        for (const character of text) {
          await live().keyboard.insertText(character);
          clock += each;
          await plate(true);
        }
      },
      hide() {
        steps.push({ at: clock, do: "hide" });
      },
      /** Follows a real drag, one still for each 1/60 s. */
      async drag(target: Locator, by: number, time = 0.8) {
        await s.point(target);
        const { x, y, width, height } = await boxOf(target);
        const from = { x: x + width / 2, y: y + height / 2 };
        const mouse = live().mouse;
        await mouse.down();
        const frames = seconds(time);
        for (let n = 1; n <= frames; n++) {
          const t = n / frames;
          const to = from.y + by * t * t * (3 - 2 * t);
          await mouse.move(from.x, to);
          clock++;
          steps.push({ at: clock, do: "pointer", x: from.x, y: to, frames: 1 });
          await plate(true);
        }
        await mouse.up();
        await plate();
      },
    };
    const done = () => {
      const spare = shot.frames - clock;
      expect(spare, `${key} runs past its cue`).toBeGreaterThanOrEqual(24);
    };
    return { s, done };
  }

  return {
    async shot(
      key: string,
      layout: Layout,
      act: (s: ReturnType<typeof shotOf>["s"]) => Promise<void>,
    ) {
      await test.step(key, async () => {
        const { s, done } = shotOf(key, layout);
        await act(s);
        done();
      });
    },
    /** A shot with no product on screen. cards.ts draws it. */
    card(key: string) {
      shotOf(key, "split").done();
      shown = "";
    },
    finish() {
      expect(take.length).toBe(shots.length);
      writeFileSync(join(dir, "take.json"), JSON.stringify({ shots: take }));
    },
  };
}
export type Camera = ReturnType<typeof camera>;
export type Lens = Parameters<Parameters<Camera["shot"]>[2]>[0];
