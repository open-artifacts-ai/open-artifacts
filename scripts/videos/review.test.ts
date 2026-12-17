import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { filmIds, films } from "./storyboards.ts";
import { captions, fps, timeline } from "./timeline.ts";

it("publishes all six scripts and offers playback only for matching cuts", () => {
  const cwd = mkdtempSync(join(tmpdir(), "oa-video-review-"));
  const file = (name: string) => join(cwd, "dist", name);
  const manifest = () => JSON.parse(readFileSync(file("landing.json"), "utf8"));
  const review = () => {
    execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        fileURLToPath(new URL("./review.ts", import.meta.url)),
      ],
      { cwd },
    );
    return readFileSync(file("index.html"), "utf8");
  };
  try {
    const scripts = review();
    expect(manifest()).toEqual({});
    for (const id of filmIds) expect(scripts).toContain(`<section id="${id}"`);
    expect(scripts.match(/<li data-end=/g)).toHaveLength(80);
    expect(scripts).not.toContain("<video");
    expect(scripts).toMatch(/:root\s*\{[^}]*--bg:[^}]*--ink:/);
    expect(scripts).toMatch(
      /prefers-color-scheme:\s*dark[^{]*\{\s*:root\s*\{[^}]*--bg:[^}]*--ink:/,
    );

    // One finished cut and one whose narration has since changed.
    for (const theme of ["light", "dark"]) {
      const dir = file(`${theme}/setup`);
      mkdirSync(dir, { recursive: true });
      for (const name of ["video.mp4", "poster.png"])
        writeFileSync(join(dir, name), "fixture");
      writeFileSync(
        join(dir, "timeline.json"),
        JSON.stringify({ shots: timeline(films.setup) }),
      );
      writeFileSync(
        join(dir, "captions.en.vtt"),
        theme === "light" ? captions(films.setup) : "old captions",
      );
    }
    const partial = review();
    expect(manifest()).toEqual({
      setup: {
        title: films.setup.title,
        themes: ["light"],
        cues: timeline(films.setup).map(({ start, end, voice }) => ({
          start,
          end,
          voice,
        })),
      },
    });
    expect(partial.match(/<video /g)).toHaveLength(1);
    expect(partial).toContain('src="light/setup/video.mp4"');
    expect(partial).toContain('poster="light/setup/poster.png"');
    expect(partial).toContain(encodeURIComponent(captions(films.setup)));
    const seeks = Array.from(partial.matchAll(/data-seek="([\d.]+)"/g), (m) =>
      Number(m[1]),
    );
    expect(seeks).toHaveLength(films.setup.shots.length);
    for (const [i, { start }] of timeline(films.setup).entries()) {
      expect(seeks[i]).toBeGreaterThan(start);
      expect(seeks[i]).toBeLessThan(start + 1 / fps);
    }
    expect(partial).not.toContain("<select>");
    writeFileSync(file("dark/setup/captions.en.vtt"), captions(films.setup));
    expect(review()).toContain('<option value="dark">Dark</option>');
    expect(manifest().setup.themes).toEqual(["light", "dark"]);
    const timelineFile = file("dark/setup/timeline.json");
    const complete = readFileSync(timelineFile);
    writeFileSync(timelineFile, "{");
    expect(review()).not.toContain("<select>");
    expect(manifest().setup.themes).toEqual(["light"]);
    writeFileSync(timelineFile, complete);
    writeFileSync(file("light/setup/poster.png"), "");
    writeFileSync(file("dark/setup/video.mp4"), "");
    expect(review()).not.toContain("<video");
    expect(manifest()).toEqual({});
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
