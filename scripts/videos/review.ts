import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FilmId, filmIds, films } from "./storyboards.ts";
import { captions, timecode, timeline } from "./timeline.ts";

// A portable review copy. Only pair the script with a render of this edit.
// The native track carries its own MIME type even on a static file server.
function available(id: FilmId) {
  return ["light", "dark"].filter((theme) => {
    const path = (name: string) => join("dist", theme, id, name);
    if (
      !["poster.png", "video.mp4", "timeline.json", "captions.en.vtt"].every(
        (name) => existsSync(path(name)),
      )
    )
      return false;
    const { shots } = JSON.parse(readFileSync(path("timeline.json"), "utf8"));
    return (
      JSON.stringify(shots) === JSON.stringify(timeline(films[id])) &&
      readFileSync(path("captions.en.vtt"), "utf8") === captions(films[id])
    );
  });
}

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;");
const labels: Record<FilmId, string> = {
  launch: "Launch",
  setup: "First run",
  comments: "Comments",
  formats: "Formats",
  memory: "Memory",
  sharing: "Sharing",
};
const nav = filmIds.map(
  (id, i) =>
    `<button aria-controls="${id}" aria-pressed="${i === 0}">${labels[id]}</button>`,
);

function section(id: FilmId, i: number) {
  const film = films[id];
  const shots = timeline(film);
  const versions = available(id);
  const first = versions[0];
  const player = first
    ? `
    <video aria-label="${escapeHtml(film.title)}" width="1920" height="1080" controls playsinline preload="none"
      poster="${first}/${id}/poster.png" src="${first}/${id}/video.mp4">
      <track default kind="captions" label="English" srclang="en"
        src="data:text/vtt;charset=utf-8,${encodeURIComponent(captions(film))}">
    </video>
    <div class="tools"><span>1080p · 60 fps · English CC</span>
      ${versions.length === 2 ? '<label>Footage <select><option value="light">Light</option><option value="dark">Dark</option></select></label>' : first}
    </div>`
    : `<p>Script and shot list · ${
        shots
          .map(({ voice }) => voice)
          .join(" ")
          .split(/\s+/).length
      } words</p>`;
  // At an exact WebVTT boundary Chromium can keep the previous caption
  // visible too. Seek 1 ms into the first frame, leaving cue times intact.
  const rows = shots.map(
    ({ start, end, direction, voice }) => `
    <li data-end="${end}">
      ${first ? `<button data-seek="${start + 0.001}" aria-label="Seek to ${timecode(start)}">${timecode(start)}</button>` : `<time>${timecode(start)}</time>`}
      <div>${escapeHtml(voice)}<small>${escapeHtml(direction)}</small></div>
    </li>`,
  );
  return `<section id="${id}" ${i ? "hidden" : ""}>
    <div class="preview">
      <p class="label">${i ? `Tutorial 0${i}` : "Launch film"} · ${timecode(shots.at(-1)?.end ?? 0)} · ${shots.length} shots</p>
      <h2>${escapeHtml(film.title)}</h2>
      ${player}
      <p class="dest">${film.destinations.map((d) => (d === "/" ? "Landing hero" : escapeHtml(d))).join(" &nbsp;·&nbsp; ")}</p>
    </div>
    <div class="script"><div class="tools"><strong>Narration</strong>
      <label><input type="checkbox" checked> Shot directions</label>
    </div><ol>${rows.join("")}</ol></div>
  </section>`;
}

mkdirSync("dist", { recursive: true });
const html = readFileSync(new URL("./review.html", import.meta.url), "utf8")
  .replace("<!-- films -->", () => nav.join(""))
  .replace("<!-- cuts -->", () => filmIds.map(section).join("\n"));
writeFileSync("dist/index.html", html);
