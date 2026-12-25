import type { Film } from "./storyboards.ts";
import { fps, timeline } from "./timeline.ts";

// A take is what the camera recorded: stills of the real app, where the
// pointer went and what to look at. This file turns a take into the exact
// state of any frame. It is plain arithmetic, so frames can render in any
// order, on any number of pages, and always come out the same.

export type Box = { x: number; y: number; width: number; height: number };
export type Layout = "split" | "wide" | "phone";
type Timed<T> = T & { at: number };
export type Step = Timed<
  | {
      do: "plate";
      src: string;
      view: { width: number; height: number };
      surface: number;
      /** Replace the last still at once, as typing does. */
      cut?: boolean;
    }
  | { do: "pointer"; x: number; y: number; frames: number }
  | { do: "press" }
  | { do: "hide" }
  | { do: "focus"; box: Box | null; zoom: number; frames: number }
  | { do: "ring"; box: Box | null }
>;
export type TakeShot = {
  key: string;
  layout: Layout;
  steps: Step[];
  /** Named stills for a drawn card, such as the three formats. */
  stills: Record<string, string>;
};
export type Take = { shots: TakeShot[] };

export const layouts: Record<Layout, Box & { radius: number }> = {
  split: { x: 664, y: 60, width: 1196, height: 960, radius: 24 },
  wide: { x: 60, y: 60, width: 1800, height: 960, radius: 24 },
  phone: { x: 1100, y: 56, width: 509, height: 966, radius: 62 },
};

const clamp = (n: number, low = 0, high = 1) =>
  Math.min(high, Math.max(low, n));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
/** Slow in, slow out. For the camera and the pointer. */
export const glide = (t: number) => {
  const n = clamp(t);
  return n * n * n * (n * (n * 6 - 15) + 10);
};
/** Fast in, long settle. For anything that arrives. */
export const settle = (t: number) => 1 - (1 - clamp(t)) ** 4;

type Key<T> = { at: number; frames: number; value: T };

/** Eases through keys. A key that starts early takes over from mid-move. */
export function follow<T extends Record<string, number>>(
  keys: Key<T>[],
  frame: number,
  ease = glide,
  last = keys.length - 1,
): T {
  const key = keys[last];
  if (last <= 0 || frame >= key.at + key.frames) {
    if (last > 0 && frame < key.at) return follow(keys, frame, ease, last - 1);
    return key.value;
  }
  if (frame < key.at) return follow(keys, frame, ease, last - 1);
  const from = follow(keys, key.at, ease, last - 1);
  const t = ease((frame - key.at) / key.frames);
  return Object.fromEntries(
    Object.entries(key.value).map(([name, to]) => [
      name,
      mix(from[name], to, t),
    ]),
  ) as T;
}

/** The newest step that has happened. Steps are in order, so count them. */
const reached = (steps: { at: number }[], at: number) =>
  steps.filter((step) => step.at <= at).length - 1;

type Point = { x: number; y: number };
type View = { cx: number; cy: number; zoom: number };
type Run = {
  surface: number;
  start: number;
  end: number;
  touch: boolean;
  view: { width: number; height: number };
  plates: { at: number; src: string; cut?: boolean }[];
  lens: Key<Box & { radius: number }>[];
  camera: Key<View>[];
  pointer: Key<Point>[];
  /** Each time the pointer appears or goes away. */
  seen: { at: number; shown: boolean }[];
  presses: number[];
  rings: { at: number; box: Box | null }[];
};

const morph = 48;
const enter = 40;
const exit = 16;
const fade = 7;

/** Joins every shot of one surface into a run the camera can move across. */
export function runs(film: Film, take: Take): Run[] {
  const all: Run[] = [];
  for (const [i, shot] of timeline(film).entries()) {
    const { key, layout, steps } = take.shots[i];
    if (key !== shot.key) throw new Error(`Take ${key} is not ${shot.key}`);
    const start = shot.start * fps;
    let run = all.at(-1);
    if (steps.length === 0) continue;
    for (const step of steps) {
      const at = start + step.at;
      if (step.do === "plate") {
        if (run?.surface !== step.surface || run.end < start) {
          if (run) run.end = Math.min(run.end, at);
          const { width, height } = step.view;
          run = {
            surface: step.surface,
            start: at,
            end: start + shot.frames,
            touch: layout === "phone",
            view: step.view,
            plates: [],
            lens: [{ at, frames: 1, value: layouts[layout] }],
            camera: [
              {
                at,
                frames: 1,
                value: { cx: width / 2, cy: height / 2, zoom: 1 },
              },
            ],
            pointer: [],
            seen: [],
            presses: [],
            rings: [],
          };
          all.push(run);
        } else if (run.end < start + shot.frames) {
          run.end = start + shot.frames;
          run.lens.push({ at, frames: morph, value: layouts[layout] });
        }
        run.plates.push({ at, src: step.src, cut: step.cut });
        continue;
      }
      if (!run) throw new Error(`${key} moves before its first still`);
      if (step.do === "pointer") {
        const value = { x: step.x, y: step.y };
        // A pointer that is out of sight enters from below and to the right.
        if (!run.seen.at(-1)?.shown) {
          run.seen.push({ at, shown: true });
          run.pointer.push({
            at,
            frames: 0,
            value: { x: value.x + 190, y: value.y + 150 },
          });
        }
        run.pointer.push({ at, frames: step.frames, value });
      } else if (step.do === "press") run.presses.push(at);
      else if (step.do === "hide") {
        if (run.seen.at(-1)?.shown) run.seen.push({ at, shown: false });
      } else if (step.do === "ring") run.rings.push({ at, box: step.box });
      else {
        const { box, zoom, frames } = step;
        const { width, height } = run.view;
        run.camera.push({
          at,
          frames,
          value: {
            cx: box ? box.x + box.width / 2 : width / 2,
            cy: box ? box.y + box.height / 2 : height / 2,
            zoom,
          },
        });
      }
    }
  }
  return all;
}

export type Tile = {
  surface: number;
  lens: Box & { radius: number };
  opacity: number;
  scale: number;
  lift: number;
  touch: boolean;
  images: { src: string; opacity: number }[];
  image: Box;
  pointer?: Point & { opacity: number; press: number; ripple: number };
  ring?: Box & { opacity: number };
};

export function tile(run: Run, frame: number): Tile {
  const at = Math.min(frame, run.end - 1);
  const arrive = settle((frame - run.start) / enter);
  const leave = clamp((frame - run.end) / exit);
  const lens = follow(run.lens, at);
  const { cx, cy, zoom } = follow(run.camera, at);
  const drift = 1 + 0.018 * Math.min(1, (at - run.start) / 900);
  const scale =
    Math.max(lens.width / run.view.width, lens.height / run.view.height) *
    zoom *
    drift;
  const half = { x: lens.width / scale / 2, y: lens.height / scale / 2 };
  const x = clamp(cx, half.x, run.view.width - half.x);
  const y = clamp(cy, half.y, run.view.height - half.y);
  const image = {
    x: lens.width / 2 - x * scale,
    y: lens.height / 2 - y * scale,
    width: run.view.width * scale,
    height: run.view.height * scale,
  };
  const place = (point: Point) => ({
    x: image.x + point.x * scale,
    y: image.y + point.y * scale,
  });

  const now = reached(run.plates, at);
  const plate = run.plates[Math.max(0, now)];
  const before = run.plates[now - 1];
  const images = [{ src: plate.src, opacity: 1 }];
  const through = (at - plate.at + 1) / fade;
  if (before && !plate.cut && through < 1) {
    images[0].opacity = through;
    images.unshift({ src: before.src, opacity: 1 });
  }

  const shown: Tile = {
    surface: run.surface,
    lens,
    opacity: leave ? 1 - leave : clamp((frame - run.start + 1) / 12),
    scale: mix(0.965, 1, arrive) - 0.02 * leave,
    lift: 84 * (1 - arrive) - 26 * leave,
    touch: run.touch,
    images,
    image,
  };

  const seen = run.seen[reached(run.seen, at)];
  if (seen) {
    const press = run.presses.filter((n) => n <= at).at(-1);
    const since = press === undefined ? Number.POSITIVE_INFINITY : at - press;
    const change = clamp((at - seen.at) / 10);
    const opacity = seen.shown ? change : 1 - change;
    if (opacity > 0)
      shown.pointer = {
        ...place(follow(run.pointer, at)),
        opacity,
        press: since < 14 ? Math.sin((Math.PI * since) / 14) : 0,
        ripple: since < 30 ? since / 30 : 1,
      };
  }
  const mark = reached(run.rings, at);
  const box = run.rings[mark]?.box;
  if (box) {
    const grow = settle((at - run.rings[mark].at) / 26);
    const pad = mix(26, 8, grow);
    const corner = place(box);
    shown.ring = {
      x: corner.x - pad,
      y: corner.y - pad,
      width: box.width * scale + pad * 2,
      height: box.height * scale + pad * 2,
      opacity: clamp((at - run.rings[mark].at + 1) / 10),
    };
  }
  return shown;
}

export type FrameState = {
  /** Seconds into the current shot. Drives the drawn cards. */
  time: number;
  shot: number;
  seconds: number;
  tiles: Tile[];
  title?: { text: string; phone: boolean };
};

export function director(film: Film, take: Take) {
  const shots = timeline(film);
  const all = runs(film, take);
  return (frame: number): FrameState => {
    const shot = shots.findIndex(({ end }) => frame < end * fps);
    const { start, end, title } = shots[shot];
    const { layout } = take.shots[shot];
    return {
      shot,
      time: frame / fps - start,
      seconds: end - start,
      tiles: all
        .filter((run) => run.start <= frame && frame < run.end + exit)
        .map((run) => tile(run, frame)),
      // A wide window fills the picture and needs no title.
      ...(title &&
        layout !== "wide" && {
          title: { text: title, phone: layout === "phone" },
        }),
    };
  };
}
