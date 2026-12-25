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
    { key: "desktop", seconds: 1, direction: "Move", voice: "Desktop." },
    { key: "phone", seconds: 1, direction: "Hold", voice: "Phone." },
  ],
};

it.skipIf(!available)(
  "keeps each picture for exactly one 60 Hz slot, across the splice",
  async () => {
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
      png("1-0000.png", "white", "1920x1080");
      png("small.png", "white", "586x1266");
      copyFileSync(file("0-0000.png"), file("poster.png"));
      const still = (name: string, count: number) =>
        Array<Buffer>(count).fill(readFileSync(file(name)));
      await encodeShot(cwd, 0, [
        ...still("0-0000.png", 1),
        ...still("0-0001.png", 59),
      ]);
      await encodeShot(cwd, 1, still("1-0000.png", 60));
      assemble(cwd, sample, file("out"));
      for (const name of ["video.mp4", "captions.en.vtt", "poster.png"])
        expect(readFileSync(file(`out/${name}`))).toEqual(
          readFileSync(file(name)),
        );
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
      expect(Math.min(...rgb(119, 0))).toBeGreaterThan(240);

      expect(() =>
        assemble(
          cwd,
          {
            ...sample,
            shots: [sample.shots[0], { ...sample.shots[1], seconds: 2 }],
          },
          file("out"),
        ),
      ).toThrow(/Expected 180 frames/);
      copyFileSync(file("small.png"), file("poster.png"));
      expect(() => assemble(cwd, sample, file("out"))).toThrow(
        /full-size poster/,
      );
      await expect(
        encodeShot(cwd, 2, [Buffer.from("not a picture")]),
      ).rejects.toThrow(/Shot 2 did not encode/);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  },
);
