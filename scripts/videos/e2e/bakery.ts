import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

// One fictional story runs through all six films: Little Fern Bakery opens on
// Saturday. These are the pages its agents publish. The product around them
// (viewer, comments, live data, presenting, sharing) is always the real app.
const require = createRequire(
  new URL("../../../packages/ui/package.json", import.meta.url),
);
const face = (weight: number) =>
  `@font-face{font-family:Page;font-weight:${weight};src:url(data:font/woff2;base64,${readFileSync(
    require.resolve(
      `@fontsource/geist/files/geist-latin-${weight}-normal.woff2`,
    ),
  ).toString("base64")})}`;
// The page carries its own font, so it looks the same on any machine.
const fonts = face(400) + face(600);
const palette = `${fonts}
:root { color-scheme:light; --paper:#fbf6ec; --ink:#2c1d13; --muted:#7a6555; --card:#fffdf8; --line:#eadfcd;
  --bun:#c9552f; --butter:#eeb243; --fern:#3c7a57; --rye:#8a5a3c; --soft:#f6ebd9; }
@media (prefers-color-scheme:dark) {
 :root { color-scheme:dark; --paper:#1b1410; --ink:#f8ecdc; --muted:#bda793; --card:#281e17; --line:#43342a;
  --bun:#ec7d55; --butter:#f3c463; --fern:#74b991; --rye:#c79370; --soft:#33271e; }
}
* { box-sizing:border-box }
body { margin:0; color:var(--ink); background:var(--paper); font:17px/1.45 Page,sans-serif }
h1,h2 { font-weight:600; letter-spacing:-.045em; margin:0 }
small { font-size:14px; font-weight:600; letter-spacing:0; color:var(--muted) }`;

const fern = (
  fill: string,
) => `<path d="M0 0C-4-26-3-52 2-78" fill="none" stroke="${fill}" stroke-width="3.4" stroke-linecap="round"/>
${[-14, -28, -42, -56, -68]
  .map((y, i) => {
    const r = 21 - i * 3.6;
    return `<ellipse cx="${-r * 0.8}" cy="${y - 3}" rx="${r}" ry="5" transform="rotate(26 ${-r * 0.8} ${y - 3})" fill="${fill}"/>
<ellipse cx="${r * 0.8}" cy="${y - 3}" rx="${r}" ry="5" transform="rotate(-26 ${r * 0.8} ${y - 3})" fill="${fill}"/>`;
  })
  .join("")}`;

export const items = [
  { id: "buns", name: "Cinnamon buns", tray: 12, color: "bun" },
  { id: "sourdough", name: "Sourdough", tray: 6, color: "butter" },
  { id: "tarts", name: "Lemon tarts", tray: 12, color: "fern" },
  { id: "rye", name: "Rye loaves", tray: 6, color: "rye" },
] as const;
export const opening = { buns: 42, sourdough: 36, tarts: 27, rye: 22 };
export type Orders = Record<keyof typeof opening, number>;

/** The live order board. `trays` is the change the owner asks for. */
export function orders({
  trays = false,
  title = "Opening day orders",
}: {
  trays?: boolean;
  title?: string;
} = {}) {
  return `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width">
<title>${title}</title><style>${palette}
main { width:min(92%,860px); margin:clamp(18px,4.4vh,40px) auto }
header { display:flex; justify-content:space-between; align-items:flex-end; gap:20px }
h1 { font-size:clamp(33px,4.6vw,50px); line-height:1.05; margin-top:5px }
header svg { width:78px; height:84px; flex:none }
.top { display:grid; grid-template-columns:1.1fr 1fr 1fr; gap:14px; margin:22px 0 14px }
.stat,.bars { background:var(--card); border:1px solid var(--line); border-radius:18px; padding:16px 20px }
.stat b { display:block; font:600 42px/1.1 Page,sans-serif; letter-spacing:-.03em; margin-top:3px; font-variant-numeric:lining-nums tabular-nums }
.stat.main { background:var(--bun); border-color:var(--bun); color:#fff }
.stat.main small { color:#fff }
.live { display:inline-block; width:8px; height:8px; border-radius:9px; background:#fff; margin-right:7px; vertical-align:1px }
.row { display:grid; grid-template-columns:158px 1fr 44px ${trays ? "112px" : ""}; gap:14px; align-items:center; padding:9px 0; font-weight:600 }
.row span:first-child { white-space:nowrap }
.row + .row { border-top:1px solid var(--line) }
.track { height:22px; border-radius:8px; background:var(--soft); overflow:hidden }
.track i { display:block; height:100%; border-radius:8px }
.row output { text-align:right; font-variant-numeric:tabular-nums }
.tray { justify-self:end; display:flex; gap:8px; align-items:center; font-size:14px; padding:3px 11px 3px 9px; border-radius:99px; background:var(--soft); white-space:nowrap }
.tray input { width:16px; height:16px; margin:0; accent-color:var(--fern) }
@media (max-width:640px) {
 header svg { display:none } .top { grid-template-columns:1fr 1fr } .top .stat:last-child { display:none }
 .row { grid-template-columns:136px 1fr 34px } .tray { display:none } .stat { padding:13px 16px } .stat b { font-size:35px }
}
@media (min-width:641px) and (min-height:700px) { .row { padding:17px 0 } .track { height:28px } .stat { padding:20px 22px } }
</style><main><header><div><small>Little Fern Bakery</small><h1>${title}</h1></div>
<svg viewBox="-42 -86 84 92" aria-hidden="true">${fern("var(--fern)")}</svg></header>
<div class="top">
 <div class="stat main"><small><span class="live"></span>Orders so far</small><b id="total">0</b></div>
 <div class="stat"><small>Pickup</small><b>Saturday</b></div>
 <div class="stat"><small>Doors open</small><b>8:00</b></div>
</div>
<div class="bars">${items
    .map(
      ({
        id,
        name,
        color,
        tray,
      }) => `<div class="row" data-item="${id}" data-tray="${tray}"><span>${name}</span>
 <span class="track"><i style="width:0;background:var(--${color})"></i></span><output>0</output>${trays ? `<label class="tray"><input type="checkbox" aria-label="${name} baked"><span></span></label>` : ""}</div>`,
    )
    .join("")}</div></main><script>
openArtifacts.ready.then(async () => {
  const board = openArtifacts.db.collection("orders");
  const ticks = document.querySelectorAll(".tray input");
  const show = async () => {
    const { items } = await board.list({});
    const baked = items.find((item) => item.id === "baked")?.data ?? {};
    ticks.forEach((tick, i) => { tick.checked = Boolean(baked[i]); });
    const counts = items.find((item) => item.id === "counts")?.data;
    if (!counts) return;
    let total = 0;
    for (const row of document.querySelectorAll(".row")) {
      const count = counts[row.dataset.item];
      total += count;
      row.querySelector("output").textContent = count;
      row.querySelector("i").style.width = count / 0.6 + "%";
      const trays = Math.ceil(count / row.dataset.tray);
      const tray = row.querySelector(".tray span");
      if (tray) tray.textContent = trays + " trays";
    }
    document.querySelector("#total").textContent = total;
    document.body.dataset.total = total;
  };
  await show();
  board.subscribe(show);
  ticks.forEach((tick) => {
    tick.onchange = () => board.set("baked", Object.fromEntries([...ticks].map((tick, i) => [i, tick.checked])));
  });
});
</script></html>`;
}

/** Two window flyers: Design artboards, and the pictures on the phone Ask. */
export function flyer(kind: "sunrise" | "garden") {
  const sunrise = kind === "sunrise";
  const [paper, ink, accent] = sunrise
    ? ["#f7d9a0", "#4a1f12", "#d4552b"]
    : ["#123c2b", "#f6ecd2", "#e9b44c"];
  const rays = Array.from(
    { length: 13 },
    (_, i) =>
      `<path d="M300 560L${300 + 620 * Math.cos((Math.PI * (i * 2)) / 25 + Math.PI)} ${560 + 620 * Math.sin((Math.PI * (i * 2)) / 25 + Math.PI)}L${300 + 620 * Math.cos((Math.PI * (i * 2 + 1)) / 25 + Math.PI)} ${560 + 620 * Math.sin((Math.PI * (i * 2 + 1)) / 25 + Math.PI)}Z" fill="#f0bd6a"/>`,
  ).join("");
  const art = sunrise
    ? `${rays}<circle cx="300" cy="560" r="176" fill="${accent}"/>
 <path d="M0 560H600V800H0Z" fill="${ink}"/>
 <g fill="none" stroke="#f7d9a0" stroke-width="13" stroke-linecap="round"><path d="M300 476c36 0 62 26 62 58s-26 56-60 56-54-22-54-48 20-44 46-44 38 16 38 36-14 30-32 30"/></g>`
    : `<circle cx="300" cy="500" r="190" fill="#1d5a41"/>
 <g transform="translate(300 690) scale(4.1)">${fern(accent)}</g>
 <g transform="translate(150 720) rotate(-24) scale(2.6)">${fern("#5fa27f")}</g>
 <g transform="translate(450 720) rotate(24) scale(2.6)">${fern("#5fa27f")}</g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800" viewBox="0 0 600 800">
 <style>${fonts}</style><rect width="600" height="800" fill="${paper}"/>${art}
 <g text-anchor="middle" fill="${ink}" font-family="Page,sans-serif">
  <text x="300" y="112" font-size="30" letter-spacing="0" font-weight="600">Little Fern Bakery</text>
  <text x="300" y="200" font-size="84" font-weight="600" letter-spacing="-5">We open</text>
  <text x="300" y="282" font-size="84" font-weight="600" letter-spacing="-5">Saturday</text>
  <text x="300" y="${sunrise ? 716 : 752}" font-size="29" fill="#f6ecd2">Warm buns from 8:00</text></g></svg>`;
}

export const artboards = (["sunrise", "garden"] as const)
  .map(
    (
      kind,
    ) => `<section data-artboard data-name="${kind === "sunrise" ? "Sunrise" : "Garden"} flyer" data-width="600" data-height="800">
<style>${fonts}body{margin:0}svg{display:block}</style>${flyer(kind).replace(/<style>.*?<\/style>/, "")}</section>`,
  )
  .join("\n");

export const plan = `# Opening day plan

Doors open at 8:00 on Saturday. The first tray of buns comes out at 7:30.

## Before we open

- Collect the flour delivery on Thursday
- Put the flyer in the window
- Set up the pickup table by the door

## On the day

Sam runs the oven.`;

const deckSlides = [
  {
    id: "cover",
    title: "Our first spring menu",
    text: "Four bakes, one small oven",
    alt: [],
  },
  {
    id: "menu",
    title: "Start with the buns",
    text: "One in three early orders is a cinnamon bun",
    alt: [],
  },
];

export const deck = {
  notes: "Pause here. Hand round the buns before the next slide.",
  slides: deckSlides,
  files: {
    "slides.json": JSON.stringify({
      schemaVersion: 1,
      assets: [],
      slides: deckSlides,
    }),
    "index.html": `<!doctype html><meta charset="utf-8"><style>${palette}
 .os-page { position:absolute; inset:0; overflow:hidden; background:#f7d9a0; color:#4a1f12 }
 .os-page[hidden] { display:none } .os-page:nth-child(2) { background:#123c2b; color:#f6ecd2 }
 main { position:absolute; left:7vw; top:22vh; width:52vw } h1 { font-size:7.6vw; line-height:1 } p { font-size:2.5vw; margin:3vh 0 0 }
 small { font-size:1.35vw; color:inherit; opacity:.75 } svg { position:absolute; right:3vw; bottom:0; height:min(92vh,38vw) }
</style><div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>${deckSlides
      .map(
        ({ id, title, text }, i) =>
          `<div class="os-page" data-idx="${i}" ${i ? "hidden" : ""}><main data-slide-id="${id}"><small>Little Fern Bakery</small><h1>${title}</h1><p>${text}</p></main>
 ${
   i
     ? `<svg viewBox="-70 -110 140 120">${fern("#e9b44c")}</svg>`
     : `<svg viewBox="0 0 300 400"><circle cx="190" cy="250" r="130" fill="#d4552b"/><g fill="none" stroke="#f7d9a0" stroke-width="15" stroke-linecap="round"><path d="M190 168c52 0 88 38 88 84s-38 80-86 80-78-32-78-70 30-64 66-64 56 24 56 52-20 44-46 44"/></g></svg>`
 }</div>`,
      )
      .join("")}
</div></div><span id="os-cur" hidden>1</span><script>
 addEventListener("keydown", ({ key }) => {
  if (key !== "ArrowRight" && key !== "ArrowLeft") return;
  const index = Number(key === "ArrowRight");
  document.querySelectorAll(".os-page").forEach((el, i) => { el.hidden = i !== index; });
  document.querySelector("#os-cur").textContent = String(index + 1);
 });
</script>`,
  },
};

export const agreement = `<!doctype html><html lang="en"><title>Market stall agreement</title><style>${palette}
 main { width:min(88%,700px); margin:7vh auto; background:var(--card); border:1px solid var(--line); border-radius:18px; padding:44px 52px }
 h1 { font-size:42px; margin:6px 0 20px } p { margin:0 0 14px } hr { border:0; border-top:1px solid var(--line); margin:30px 0 }
 .sign { display:flex; gap:40px } .sign p { flex:1; border-top:2px solid var(--ink); padding-top:8px; margin-top:44px; font-size:14px; color:var(--muted) }
</style><main><small>Little Fern Bakery</small><h1>Market stall agreement</h1>
<p>Little Fern Bakery will run one stall on Saturday from 8:00 to noon.</p>
<p>The bakery brings its own table and leaves the space as it found it.</p>
<div class="sign"><p>Stall holder signature</p><p>Market organizer signature</p></div></main></html>`;

/** The market stall from above, for dropping a pin. */
export const stall = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="700" viewBox="0 0 1000 700">
<style>${fonts}</style><rect width="1000" height="700" fill="#efe3cd"/><path d="M0 560H1000V700H0Z" fill="#dccdb1"/>
<g fill="#c9552f"><rect x="180" y="110" width="640" height="150" rx="16"/></g>
<g fill="#fbf6ec">${[0, 1, 2, 3].map((i) => `<rect x="${220 + i * 160}" y="110" width="80" height="150"/>`).join("")}</g>
<rect x="200" y="300" width="600" height="96" rx="14" fill="#8a5a3c"/>
<g fill="#eeb243">${[0, 1, 2, 3, 4, 5, 6].map((i) => `<circle cx="${262 + i * 79}" cy="348" r="25"/>`).join("")}</g>
<rect x="395" y="440" width="210" height="76" rx="14" fill="#fbf6ec" stroke="#8a5a3c" stroke-width="5" stroke-dasharray="14 12"/>
<g fill="#3c7a57"><circle cx="112" cy="220" r="48"/><circle cx="890" cy="220" r="48"/><circle cx="112" cy="390" r="38"/><circle cx="890" cy="390" r="38"/></g>
<g font-family="Page,sans-serif" font-weight="600" text-anchor="middle" fill="#2c1d13"><text x="500" y="64" font-size="36">Our stall on Saturday</text><text x="500" y="642" font-size="27">Queue starts here</text></g></svg>`;
