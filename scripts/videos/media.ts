import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Film } from "./storyboards.ts";
import { captions, fps, scale, timeline, viewport } from "./timeline.ts";

export type Theme = "light" | "dark";
const width = viewport.width * scale;
const height = viewport.height * scale;

function encode(dir: string, args: string[]) {
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args], {
    cwd: dir,
  });
}

// Each numbered PNG occupies one 1/60 s slot, including intentional holds.
// Fit phone shots without stretching them. Pad the settled frame to the cue.
export function encodeShot(
  dir: string,
  index: number,
  frames: number,
  theme: Theme,
) {
  const matte = theme === "dark" ? "151718" : "f2f1ed";
  encode(dir, [
    "-framerate",
    String(fps),
    "-i",
    `${index}-%04d.png`,
    "-vf",
    `scale=-2:${height}:flags=lanczos:out_color_matrix=bt709,pad=${width}:${height}:(ow-iw)/2:0:0x${matte},setsar=1,tpad=stop_mode=clone:stop=${frames}`,
    "-frames:v",
    String(frames),
    "-an",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-colorspace",
    "bt709",
    "-crf",
    "15",
    "-preset",
    "veryfast",
    "-threads",
    "4",
    `${index}.mp4`,
  ]);
}

export function assemble(dir: string, film: Film) {
  const shots = timeline(film);
  const list = shots.map((_, i) => `file '${i}.mp4'\n`).join("");
  writeFileSync(join(dir, "cuts.txt"), list);
  encode(dir, [
    "-f",
    "concat",
    "-i",
    "cuts.txt",
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    "video.mp4",
  ]);
  const total = shots.reduce((n, shot) => n + shot.frames, 0);
  const {
    streams: [stream],
    packets,
  } = JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=codec_name,width,height,pix_fmt,color_space,r_frame_rate,avg_frame_rate,nb_frames,duration,time_base:packet=pts",
        "-of",
        "json",
        "video.mp4",
      ],
      { cwd: dir, encoding: "utf8" },
    ),
  );
  if (
    stream?.codec_name !== "h264" ||
    stream.width !== width ||
    stream.height !== height ||
    stream.pix_fmt !== "yuv420p" ||
    stream.color_space !== "bt709" ||
    stream.r_frame_rate !== `${fps}/1` ||
    stream.avg_frame_rate !== `${fps}/1` ||
    Number(stream.nb_frames) !== total ||
    Number(stream.duration) !== total / fps
  ) {
    throw new Error(
      `Expected ${total} frames at ${fps} fps, got ${JSON.stringify(stream)}`,
    );
  }
  // B-frames can arrive out of display order. Verify every presentation
  // timestamp in integer ticks, including both sides of each splice.
  const [num, den] = stream.time_base.split("/").map(Number);
  const ticks = (packets as { pts: number }[])
    .map((packet) => packet.pts)
    .sort((a, b) => a - b);
  if (
    ticks.length !== total ||
    ticks.some((pts, i) => pts * num * fps !== i * den)
  )
    throw new Error("Non-uniform video timestamps");
  const poster = readFileSync(join(dir, "poster.png"));
  if (poster.readUInt32BE(16) !== width || poster.readUInt32BE(20) !== height)
    throw new Error("Choose a full-size poster frame");
  writeFileSync(join(dir, "captions.en.vtt"), captions(film));
  writeFileSync(
    join(dir, "timeline.json"),
    JSON.stringify({ stream, shots }, null, 2),
  );
}
