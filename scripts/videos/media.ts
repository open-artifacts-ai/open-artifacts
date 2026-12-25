import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Film } from "./storyboards.ts";
import { captions, fps, output, timeline } from "./timeline.ts";

export type Theme = "light" | "dark";
const { width, height } = output;

function encode(dir: string, args: string[]) {
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args], {
    cwd: dir,
  });
}

/** Encodes one shot. Each PNG from `images` fills exactly one 1/60 s slot. */
export async function encodeShot(
  dir: string,
  index: number,
  images: AsyncIterable<Buffer> | Iterable<Buffer>,
) {
  const ffmpeg = spawn(
    "ffmpeg",
    // biome-ignore format: one flag and its value per line
    [
      "-v", "error", "-y",
      "-f", "image2pipe", "-c:v", "png", "-framerate", String(fps), "-i", "-",
      "-vf", "scale=out_color_matrix=bt709:out_range=tv,setsar=1",
      "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
      "-crf", "20", "-preset", "medium", "-g", String(fps * 2), "-threads", "3",
      `${index}.mp4`,
    ],
    { cwd: dir, stdio: ["pipe", "ignore", "pipe"] },
  );
  let problem = "";
  ffmpeg.stderr.on("data", (chunk) => {
    problem += chunk;
  });
  // A failed encoder closes its input. Report its own message, not EPIPE.
  ffmpeg.stdin.on("error", () => undefined);
  const closed = once(ffmpeg, "close");
  for await (const image of images) {
    if (ffmpeg.exitCode !== null) break;
    if (!ffmpeg.stdin.write(image))
      await Promise.race([once(ffmpeg.stdin, "drain"), closed]);
  }
  ffmpeg.stdin.end();
  const [code] = await closed;
  if (code !== 0) throw new Error(`Shot ${index} did not encode: ${problem}`);
}

/** Joins the shots, checks the result and copies the finished cut to `out`. */
export function assemble(dir: string, film: Film, out: string) {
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
  mkdirSync(out, { recursive: true });
  for (const name of [
    "video.mp4",
    "captions.en.vtt",
    "poster.png",
    "timeline.json",
  ])
    copyFileSync(join(dir, name), join(out, name));
}
