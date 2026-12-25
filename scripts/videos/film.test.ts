import { expect, it } from "vitest";
import { director, follow, glide, layouts, type Take } from "./film.ts";
import type { Film } from "./storyboards.ts";

const film: Film = {
  title: "Test",
  destinations: [],
  poster: "one",
  shots: ["one", "two"].map((key) => ({
    key,
    seconds: 2,
    direction: "Hold",
    voice: "Hello.",
    title: key,
  })),
};
const view = { width: 1000, height: 800 };
const still = (at: number, src: string, surface = 1) =>
  ({ at, do: "plate", src, view, surface }) as const;
const take = (second = 1): Take => ({
  shots: [
    {
      key: "one",
      layout: "split",
      stills: {},
      steps: [
        still(0, "a.png"),
        { at: 10, do: "pointer", x: 500, y: 400, frames: 30 },
        still(60, "b.png"),
      ],
    },
    {
      key: "two",
      layout: "wide",
      stills: {},
      steps: [still(0, "c.png", second)],
    },
  ],
});

it("draws the same frame in any order", () => {
  const frame = director(film, take());
  const forward = Array.from({ length: 240 }, (_, n) => frame(n));
  const again = director(film, take());
  for (let n = 239; n >= 0; n--) expect(again(n)).toEqual(forward[n]);
});

it("moves one window between places and brings a new one in as another", () => {
  expect(director(film, take())(200).tiles).toHaveLength(1);
  // While one page leaves, the next is already arriving.
  expect(director(film, take(2))(122).tiles).toHaveLength(2);
  expect(director(film, take(2))(200).tiles).toHaveLength(1);
});

it("titles a shot unless its window fills the picture", () => {
  const frame = director(film, take());
  expect(frame(10)).toMatchObject({ shot: 0, title: { text: "one" } });
  expect(frame(130)).toMatchObject({ shot: 1 });
  expect(frame(130).title).toBeUndefined();
});

it("refuses a take that does not follow the script", () => {
  const wrong = take();
  wrong.shots[1].key = "other";
  expect(() => director(film, wrong)).toThrow(/is not two/);
});

it("changes course from the middle of a move without a jump", () => {
  const keys = [
    { at: 0, frames: 1, value: { x: 0 } },
    { at: 10, frames: 40, value: { x: 100 } },
    { at: 30, frames: 40, value: { x: 0 } },
  ];
  let last = 0;
  for (let n = 0; n < 80; n++) {
    const { x } = follow(keys, n);
    expect(Math.abs(x - last)).toBeLessThan(6);
    last = x;
  }
  expect(follow(keys, 30).x).toBeCloseTo(50, 5);
  expect(last).toBe(0);
  expect([glide(-1), glide(0.5), glide(2)]).toEqual([0, 0.5, 1]);
});

it("hides the pointer until its next move, then brings it in from the side", () => {
  const typed = take();
  typed.shots[0].steps = [
    still(0, "a.png"),
    { at: 0, do: "pointer", x: 300, y: 200, frames: 20 },
    { at: 40, do: "hide" },
    { at: 55, do: "hide" },
    { at: 80, do: "pointer", x: 600, y: 400, frames: 20 },
  ];
  const at = (n: number) => {
    const [{ pointer, image }] = director(film, typed)(n).tiles;
    return (
      pointer && {
        x: ((pointer.x - image.x) / image.width) * view.width,
        opacity: pointer.opacity,
      }
    );
  };
  expect(at(39)?.opacity).toBe(1);
  expect(at(45)?.opacity).toBe(0.5);
  for (const n of [50, 55, 60, 79]) expect(at(n)).toBeUndefined();
  // It comes back beside its new target, not from where it was hidden.
  expect(at(81)?.x).toBeGreaterThan(700);
  expect(at(110)?.x).toBeCloseTo(600, 5);
  expect(at(110)?.opacity).toBe(1);
});

it("hides a pointer on the very first frame", () => {
  const typed = take();
  typed.shots[0].steps = [
    still(0, "a.png"),
    { at: 0, do: "pointer", x: 300, y: 200, frames: 20 },
    { at: 0, do: "hide" },
  ];
  expect(director(film, typed)(30).tiles[0].pointer).toBeUndefined();
});

it("keeps every window inside the picture", () => {
  for (const { x, y, width, height } of Object.values(layouts)) {
    expect(Math.min(x, y)).toBeGreaterThanOrEqual(0);
    expect(x + width).toBeLessThanOrEqual(1920);
    expect(y + height).toBeLessThanOrEqual(1080);
  }
});
