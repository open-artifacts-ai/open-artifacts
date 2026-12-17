import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { assemble, encodeShot } from "./media.ts";
import type { Film } from "./storyboards.ts";
import { captions, timeline } from "./timeline.ts";

// Keep the root test suite usable without the optional media binaries.
// The capture command itself always requires both and fails closed.
const encoders = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], {
  encoding: "utf8",
});
const available =
  encoders.stdout?.includes("libx264") &&
  spawnSync("ffprobe", ["-version"]).status === 0;
const sample: Film = {
  title: "Test",
  destinations: [],
  poster: "desktop",
  shots: [
    ["desktop", 1, "Move", "Desktop."],
    ["phone", 1, "Hold", "Phone."],
  ],
};

it.skipIf(!available)(
  "retains motion, holds and the phone cut at exact 60 Hz timestamps",
  () => {
    const cwd = mkdtempSync(join(tmpdir(), "oa-video-"));
    const file = (name: string) => join(cwd, name);
    try {
      const png = (name: string, color: string, size: string) =>
        execFileSync(
          "ffmpeg",
          [
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            `color=c=${color}:s=${size}`,
            "-frames:v",
            "1",
            "-threads",
            "1",
            name,
          ],
          { cwd },
        );
      png("0-0000.png", "red", "1920x1080");
      png("0-0001.png", "blue", "1920x1080");
      png("1-0000.png", "white", "586x1266");
      copyFileSync(file("0-0000.png"), file("poster.png"));
      encodeShot(cwd, 0, 60, "light");
      encodeShot(cwd, 1, 60, "dark");
      assemble(cwd, sample);
      const { stream, shots } = JSON.parse(
        readFileSync(file("timeline.json"), "utf8"),
      );
      expect(stream).toMatchObject({
        width: 1920,
        height: 1080,
        codec_name: "h264",
        pix_fmt: "yuv420p",
        nb_frames: "120",
        avg_frame_rate: "60/1",
      });
      expect(shots).toEqual(timeline(sample));
      expect(readFileSync(file("captions.en.vtt"), "utf8")).toBe(
        captions(sample),
      );

      // Decode, including across the splice. Header metadata alone could
      // hide a duplicate presentation timestamp or a dropped input frame.
      const decoded = JSON.parse(
        execFileSync(
          "ffprobe",
          [
            "-v",
            "error",
            "-threads",
            "2",
            "-show_entries",
            "frame=best_effort_timestamp_time",
            "-of",
            "json",
            "video.mp4",
          ],
          { cwd, encoding: "utf8" },
        ),
      );
      expect(decoded.frames).toHaveLength(120);
      for (const [i, frame] of decoded.frames.entries()) {
        expect(Number(frame.best_effort_timestamp_time)).toBeCloseTo(i / 60, 5);
      }
      const pixels = execFileSync(
        "ffmpeg",
        [
          "-v",
          "error",
          "-threads",
          "2",
          "-i",
          "video.mp4",
          "-vf",
          "scale=8:2:flags=neighbor",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "-",
        ],
        { cwd },
      );
      const rgb = (frame: number, x: number) => {
        const offset = (frame * 16 + x) * 3;
        return [...pixels.subarray(offset, offset + 3)];
      };
      expect(rgb(0, 4)[0]).toBeGreaterThan(240);
      expect(rgb(1, 4)[2]).toBeGreaterThan(240);
      expect(rgb(59, 4)[2]).toBeGreaterThan(240);
      expect(Math.min(...rgb(60, 4))).toBeGreaterThan(240);
      expect(Math.max(...rgb(119, 0))).toBeLessThan(40);

      expect(() =>
        assemble(cwd, {
          ...sample,
          shots: [sample.shots[0], ["long", 2, "Hold", "Longer."]],
        }),
      ).toThrow(/Expected 180 frames/);
      copyFileSync(file("1-0000.png"), file("poster.png"));
      expect(() => assemble(cwd, sample)).toThrow(/full-size poster/);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  },
);
