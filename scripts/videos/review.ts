import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { type FilmId, filmIds, films } from "./storyboards.ts";
import { captions, timecode, timeline } from "./timeline.ts";

// A portable review copy. Only pair the script with a render of this edit.
// The native track carries its own MIME type even on a static file server.
function available(id: FilmId) {
  return ["light", "dark"].filter((theme) => {
    const path = (name: string) => join("dist", theme, id, name);
    for (const name of [
      "poster.png",
      "video.mp4",
      "timeline.json",
      "captions.en.vtt",
    ]) {
      const file = statSync(path(name), { throwIfNoEntry: false });
      if (!file?.isFile() || !file.size) return false;
    }
    // An interrupted render must not prevent other finished cuts from shipping.
    let shots: unknown;
    try {
      shots = JSON.parse(readFileSync(path("timeline.json"), "utf8"))?.shots;
    } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
    if (JSON.stringify(shots) !== JSON.stringify(timeline(films[id])))
      return false;
    const track = path("captions.en.vtt");
    const expected = captions(films[id]);
    if (readFileSync(track, "utf8") === expected) return true;
    // Refresh existing renders only on request, and only for this exact edit.
    if (!process.argv.includes("--refresh-captions")) return false;
    writeFileSync(track, expected);
    return true;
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
const cuts = filmIds.map((id) => ({
  id,
  film: films[id],
  shots: timeline(films[id]),
  versions: available(id),
}));

const nav = cuts.map(
  ({ id, versions: [theme] }, i) =>
    `<button aria-controls="${id}" aria-pressed="${i === 0}">${theme ? `<img alt="" src="${theme}/${id}/poster.png">` : ""}<span>${labels[id]}</span></button>`,
);

function section(
  { id, film, shots, versions }: (typeof cuts)[number],
  i: number,
) {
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
  const rows = shots.map(
    ({ start, end, direction, voice }) => `
    <li data-end="${end}">
      ${first ? `<button data-seek="${start}" aria-label="Seek to ${timecode(start)}">${timecode(start)}</button>` : `<time>${timecode(start)}</time>`}
      <div>${escapeHtml(voice)}<small>${escapeHtml(direction)}</small></div>
    </li>`,
  );
  const save = (name: string, type: string, text: string) =>
    `<a download="${id}-${name}" href="data:${type};charset=utf-8,${encodeURIComponent(text)}">`;
  const script = shots
    .map(({ start, voice }) => `${timecode(start)}  ${voice}`)
    .join("\n");
  return `<section id="${id}" ${i ? "hidden" : ""}>
    <div class="preview">
      <p class="label">${i ? `Tutorial ${i}` : "Launch film"} · ${timecode(shots.at(-1)?.end ?? 0)} · ${shots.length} shots</p>
      <h2>${escapeHtml(film.title)}</h2>
      ${player}
      <p class="dest">${film.destinations.map((d) => (d === "/" ? "Landing hero" : escapeHtml(d))).join(" &nbsp;·&nbsp; ")}</p>
    </div>
    <div class="script"><div class="tools"><strong>Narration</strong>
      <label><input type="checkbox" checked> Shot directions</label>
    </div><ol>${rows.join("")}</ol>
    <p class="dest">Download ${save("script.txt", "text/plain", script)}the script</a> or ${save("captions.en.vtt", "text/vtt", captions(film))}the captions</a></p></div>
  </section>`;
}

const require = createRequire(
  new URL("../../packages/ui/package.json", import.meta.url),
);
const fonts = [400, 500, 600].map((weight) => {
  const file = require.resolve(
    `@fontsource/geist/files/geist-latin-${weight}-normal.woff2`,
  );
  return `@font-face{font-family:Geist;font-weight:${weight};src:url(data:font/woff2;base64,${readFileSync(file, "base64")})}`;
});
// The page that links here, for a copy published among other pages.
const parent = process.env.OA_VIDEO_PARENT;
mkdirSync("dist", { recursive: true });
const html = readFileSync(new URL("./review.html", import.meta.url), "utf8")
  .replace("/* fonts */", () => fonts.join("\n  "))
  .replace("<!-- parent -->", () =>
    parent
      ? `<p class="label"><a href="${escapeHtml(parent)}">← Overall status</a></p>`
      : "",
  )
  .replace("<!-- films -->", () => nav.join(""))
  .replace("<!-- cuts -->", () => cuts.map(section).join("\n"));
writeFileSync("dist/index.html", html);

// Hand the site only the cuts that passed the same checks as the review.
// The public URL is supplied separately, after the media has been published.
const landing = Object.fromEntries(
  cuts
    .filter(({ versions }) => versions.length)
    .map(({ id, film, shots, versions }) => [
      id,
      {
        title: film.title,
        themes: versions,
        cues: shots.map(({ start, end, voice }) => ({ start, end, voice })),
      },
    ]),
);
writeFileSync("dist/landing.json", JSON.stringify(landing, null, 2));
