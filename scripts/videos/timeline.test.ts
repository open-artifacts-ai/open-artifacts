import { describe, expect, it } from "vitest";
import { type FilmId, filmIds, films } from "./storyboards.ts";
import {
  captions,
  fps,
  motion,
  scale,
  timecode,
  timeline,
  viewport,
} from "./timeline.ts";

const runtimes: Record<FilmId, number> = {
  launch: 85,
  setup: 60,
  comments: 60,
  formats: 60,
  memory: 75,
  sharing: 60,
};

describe("launch films", () => {
  it("covers the hero and every tutorial placement in #4943", () => {
    expect(filmIds).toHaveLength(6);
    expect(filmIds.flatMap((id) => films[id].destinations).sort()).toEqual([
      "/",
      "/docs/agent-bus",
      "/docs/asks-and-comments",
      "/docs/formats",
      "/docs/get-started",
      "/docs/memory",
      "/docs/sharing",
      "/download",
      "Social",
    ]);
  });

  it("samples half a second of smooth motion at 1080p60", () => {
    expect([viewport.width * scale, viewport.height * scale, fps]).toEqual([
      1920, 1080, 60,
    ]);
    expect(motion).toHaveLength(30);
    let elapsed = 0;
    for (const [i, { progress, ms }] of motion.entries()) {
      elapsed += ms;
      expect([16, 17]).toContain(ms);
      expect(elapsed).toBe(Math.floor(((i + 1) * 1000) / fps));
      expect(progress).toBeGreaterThan(motion[i - 1]?.progress ?? 0);
    }
    expect(elapsed).toBe(500);
    expect(motion.at(-1)?.progress).toBe(1);
  });

  it.each(filmIds)(
    "%s has a continuous edit, poster and one readable cue per shot",
    (id) => {
      const film = films[id];
      const shots = timeline(film);
      const keys = new Set(shots.map((shot) => shot.key));
      expect(keys.size).toBe(shots.length);
      expect(keys).toContain(film.poster);
      expect(shots.at(-1)?.end).toBe(runtimes[id]);
      const [header, ...cues] = captions(film).trim().split("\n\n");
      expect(header).toBe("WEBVTT");
      expect(cues).toHaveLength(shots.length);
      for (const [
        i,
        { start, end, frames, key, direction, voice },
      ] of shots.entries()) {
        expect(key).toMatch(/^[a-z-]+$/);
        expect(direction.trim()).not.toBe("");
        expect(start).toBe(shots[i - 1]?.end ?? 0);
        expect(frames).toBe((end - start) * 60);
        expect(Number.isInteger(frames)).toBe(true);
        const [stamp, ...lines] = cues[i].split("\n");
        expect(stamp.replace(/ line:6%$/, "")).toBe(
          `00:${timecode(start)}.000 --> 00:${timecode(end)}.000`,
        );
        expect(lines.join(" ")).toBe(voice);
        expect(lines.length).toBeLessThanOrEqual(2);
        for (const line of lines) {
          expect(line.length).toBeGreaterThan(0);
          expect(line.length).toBeLessThanOrEqual(42);
        }
        expect(voice.length / (end - start)).toBeLessThanOrEqual(15);
      }
    },
  );

  it("keeps the caption above the mobile decision and Desktop controls", () => {
    const track = captions(films.launch);
    expect(track).toContain("00:00:10.000 --> 00:00:15.000 line:6%");
    expect(track).toContain("00:01:15.000 --> 00:01:20.000 line:6%");
  });

  it("crosses the minute and refuses an unreadable cue", () => {
    expect(timecode(59)).toBe("00:59");
    expect(timecode(60)).toBe("01:00");
    expect(timecode(85)).toBe("01:25");
    expect(() =>
      captions({ ...films.setup, shots: [["bad", 5, "Hold", "x".repeat(43)]] }),
    ).toThrow(/two lines/);
  });
});
