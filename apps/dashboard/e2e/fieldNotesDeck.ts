// The design's own sample deck (#5257, DoR MB62YyoermQhqDNb v1), written the way
// a real deck is: a fixed 960x540 frame its player scales to fit, styled by CSS
// classes, grid, gradients and SVG. Shared by the mock, real and hosted suites.

const page = (
  cls: string,
  id: string,
  body: string,
  hidden: boolean,
  i: number,
) =>
  `<div class="os-page" data-idx="${i}"${hidden ? " hidden" : ""}><section class="${cls}" data-slide-id="${id}">${body}</section></div>`;

const ART = `<svg class="art" viewBox="0 0 420 420" aria-label="Tide lines"><circle cx="210" cy="210" r="209"/>${Array.from(
  { length: 18 },
  (_, i) =>
    `<path d="M${(4 + i * 1.6).toFixed(1)} ${215 + i * 7} Q115 ${74 + i * 12} 210 ${213 + i * 10} T${(416 - i * 1.6).toFixed(1)} ${215 + i * 7}"/>`,
).join("")}</svg>`;
const WAVE = `<svg class="wave" viewBox="0 0 860 208" aria-label="Drift lines">${Array.from(
  { length: 14 },
  (_, i) =>
    `<path d="M0 ${43 + i * 9} Q107 ${-34 + i * 9} 215 ${43 + i * 9} T430 ${43 + i * 9} T645 ${43 + i * 9} T860 ${43 + i * 9}"/>`,
).join("")}</svg>`;

const SLIDES = [
  {
    id: "tidal",
    title: "Tidal forms",
    text: "FIELD STUDIES / 01\nA coastal survey / North Atlantic",
    cls: "paper",
    body: `<p class="kicker">FIELD STUDIES / 01</p><h1 class="big">Tidal forms</h1><p class="foot">A coastal survey / North Atlantic</p>${ART}`,
  },
  {
    id: "drift",
    title: "Drift",
    text: "02 / MOVEMENT\n18 km",
    cls: "blue",
    body: `<p class="kicker">02 / MOVEMENT</p><div class="split"><h2 class="huge">Drift</h2><p class="fact">18 km</p></div>${WAVE}`,
  },
  {
    id: "beyond",
    title: "Beyond the shore",
    text: "03 / FIELD LOG\nLow tide 06:24",
    cls: "orange",
    body: `${ART}<p class="kicker">03 / FIELD LOG</p><h2 class="mid">Beyond the shore</h2><p class="foot">Low tide 06:24</p>`,
  },
  {
    id: "current",
    title: "Current",
    text: "04 / OBSERVATIONS\nReturn to the inlet in late summer.",
    cls: "green",
    body: `<p class="kicker">04 / OBSERVATIONS</p><h2 class="huge">Current</h2><i class="sun"></i><p class="foot">Return to the inlet in late summer.</p>`,
  },
];

export const FIELD_NOTES_MANIFEST = {
  schemaVersion: 1,
  assets: [] as never[],
  slides: SLIDES.map(({ id, title, text }) => ({
    id,
    title,
    text,
    alt: [] as never[],
  })),
};

export const FIELD_NOTES_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="oa-format" content="slides">
<title>Field notes</title>
<style>
  @layer reset { [hidden] { display: none !important; } }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: #0d0e10; overflow: hidden; }
  h1, h2, p { margin: 0; }
  .os-stage { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; }
  .os-frame { width: 960px; height: 540px; flex-shrink: 0; position: relative; overflow: hidden; transform-origin: center center; }
  .os-page { position: absolute; inset: 0; }
  .os-page[hidden] { display: none !important; }
  section { position: relative; width: 100%; height: 100%; overflow: hidden; color: #172420; font: 500 17px/1.22 Arial, sans-serif; }
  .paper { background: #f6f2e7; }
  .blue { background: linear-gradient(125deg, #162d90, #2353d5); color: white; }
  .orange { background: #e95b36; }
  .green { background: #142d28; color: white; }
  .kicker { position: absolute; left: 49px; top: 42px; word-spacing: .6em; }
  .foot { position: absolute; left: 51px; top: 460px; font-size: 22px; }
  h1, h2 { font-weight: 700; line-height: .99; letter-spacing: -.061em; }
  .big { position: absolute; left: 47px; top: 125px; width: 413px; font-size: 116px; }
  .split { position: absolute; inset: 99px 45px auto 42px; display: grid; grid-template-columns: 1fr 226px; align-items: center; }
  .huge { font-size: 150px; }
  .green .huge { position: absolute; left: 43px; top: 164px; font-size: 114px; color: #aadcaf; }
  .fact { font-size: 60px; font-weight: 700; color: #ffcb57; }
  .art { position: absolute; left: 485px; top: 53px; width: 425px; height: 425px; }
  .art circle { fill: #f24f2e; }
  .art path { fill: none; stroke: #142d28; stroke-width: 5; }
  .orange .art { left: -92px; top: 50px; width: 450px; height: 450px; }
  .orange .art circle { fill: #f4cf67; }
  .orange .kicker { left: 428px; }
  .orange .foot { left: 430px; }
  .mid { position: absolute; left: 425px; top: 193px; width: 495px; font-size: 92px; }
  .wave { position: absolute; left: 50px; top: 285px; width: 860px; height: 208px; }
  .wave path { fill: none; stroke: #b5dfcd; stroke-width: 5; }
  .sun { position: absolute; left: 719px; top: 175px; width: 157px; height: 157px; border-radius: 50%; background: #f9c859; }
</style>
</head>
<body>
<div class="os-stage"><div class="os-frame" id="os-frame" data-osd-canvas>
${SLIDES.map((s, i) => page(s.cls, s.id, s.body, i > 0, i)).join("\n")}
</div></div>
<script>
(() => {
  let idx = 0;
  let nonce = null;
  const pages = () => Array.from(document.querySelectorAll('.os-page'));
  const fit = () => {
    const k = Math.min(innerWidth / 960, innerHeight / 540);
    document.getElementById('os-frame').style.transform = 'scale(' + k + ')';
  };
  const show = (n) => {
    const all = pages();
    idx = Math.max(0, Math.min(all.length - 1, n));
    all.forEach((p, i) => p.toggleAttribute('hidden', i !== idx));
  };
  const report = () => nonce && parent.postMessage({ oa: 1, type: 'slides.state', protocol: 1, nonce, index: idx, count: pages().length, step: 0, steps: 0 }, '*');
  addEventListener('resize', fit);
  fit();
  addEventListener('message', (ev) => {
    const m = ev.data;
    if (!m || m.oa !== 1 || m.protocol !== 1) return;
    if (typeof m.nonce === 'string' && !nonce) nonce = m.nonce;
    if (m.nonce !== nonce) return;
    if (m.type === 'slides.next') show(idx + 1);
    else if (m.type === 'slides.previous') show(idx - 1);
    else if (m.type === 'slides.first') show(0);
    else if (m.type === 'slides.last') show(pages().length - 1);
    else if (m.type === 'slides.goto') show(m.index);
    else if (m.type !== 'slides.state') return;
    report();
  });
})();
</script>
</body>
</html>
`;

/** A native deck's stylesheet: the player's frame and nothing about the content. */
export const BOX_STYLE = `<style>
  html, body { margin: 0; height: 100%; overflow: hidden; }
  .os-stage { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; }
  .os-frame { width: 960px; height: 540px; flex-shrink: 0; position: relative; overflow: hidden; transform-origin: center center; }
  .os-page { position: absolute; inset: 0; }
  .os-page[hidden] { display: none !important; }
</style>`;
