import type { Film } from "./storyboards.ts";

export const fps = 60;
/** Every cut is 1080p. Takes are captured larger, so a push in stays sharp. */
export const output = { width: 1920, height: 1080 };
export const captureScale = 2.5;

export function timeline(film: Film) {
  let start = 0;
  return film.shots.map(({ key, seconds, direction, voice, title }) => {
    const end = start + seconds;
    const frames = seconds * fps;
    const shot = { key, start, end, frames, direction, voice, title };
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

function stamp(ms: number) {
  const fraction = String(ms % 1000).padStart(3, "0");
  return `00:${timecode(Math.floor(ms / 1000))}.${fraction}`;
}

export function captions(film: Film) {
  return `WEBVTT\n\n${timeline(film)
    .map(({ start, end, voice }, i, shots) => {
      // Chromium can show both cues when paused exactly at a shared boundary.
      const endMs =
        Math.round(end * 1000) - (end === shots[i + 1]?.start ? 1 : 0);
      const text = wrap(voice).replaceAll("&", "&amp;").replaceAll("<", "&lt;");
      return `${stamp(Math.round(start * 1000))} --> ${stamp(endMs)}\n${text}`;
    })
    .join("\n\n")}\n`;
}
