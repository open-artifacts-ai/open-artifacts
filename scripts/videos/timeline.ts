import type { Film } from "./storyboards.ts";

export const fps = 60;
export const viewport = { width: 1280, height: 720 };
export const scale = 1.5;

// Half a second of eased motion. Quantize cumulative time so the clock
// advances exactly 500 ms despite Playwright's integer millisecond ticks.
const tick = (n: number) => Math.floor((n * 1000) / fps);
export const motion = Array.from({ length: fps / 2 }, (_, n) => {
  const t = (n + 1) / (fps / 2);
  return { progress: t * t * (3 - 2 * t), ms: tick(n + 1) - tick(n) };
});

export function timeline(film: Film) {
  let start = 0;
  return film.shots.map(([key, seconds, direction, voice]) => {
    const end = start + seconds;
    const shot = { key, start, end, frames: seconds * fps, direction, voice };
    start = end;
    return shot;
  });
}

export function timecode(s: number) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}

// Prefer a phrase boundary, then a balanced pair of lines.
function wrap(text: string) {
  if (text.length <= 42) return text;
  const score = (i: number) =>
    Math.abs(text.length / 2 - i) - (/[.,?!]/.test(text[i - 1]) ? 8 : 0);
  const [cut] = [...text.matchAll(/ /g)]
    .map((match) => match.index)
    .filter((i) => i <= 42 && text.length - i - 1 <= 42)
    .sort((a, b) => score(a) - score(b));
  if (!cut) throw new Error(`Rephrase this caption to fit two lines: ${text}`);
  return `${text.slice(0, cut)}\n${text.slice(cut + 1)}`;
}

// Keep captions clear of bottom controls and the mobile Ask options.
const captionAtTop = new Set([
  "create",
  "handoff",
  "connect",
  "ready",
  "deck",
  "present",
  "presenter",
  "global",
  "phone",
  "sheet",
  "choice",
  "receipt",
]);

function stamp(ms: number) {
  const fraction = String(ms % 1000).padStart(3, "0");
  return `00:${timecode(Math.floor(ms / 1000))}.${fraction}`;
}

export function captions(film: Film) {
  return `WEBVTT\n\n${timeline(film)
    .map(({ start, end, voice, key }, i, shots) => {
      // Chromium can show both cues when paused exactly at a shared boundary.
      const endMs =
        Math.round(end * 1000) - (end === shots[i + 1]?.start ? 1 : 0);
      const position = captionAtTop.has(key) ? " line:6%" : "";
      const text = wrap(voice).replaceAll("&", "&amp;").replaceAll("<", "&lt;");
      return `${stamp(Math.round(start * 1000))} --> ${stamp(endMs)}${position}\n${text}`;
    })
    .join("\n\n")}\n`;
}
