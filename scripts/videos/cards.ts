import type { Film, FilmId, Shot } from "./storyboards.ts";

// Drawn cards: the few moments with no product on screen. An element with
// data-in rises at that second of the shot. data-out sends it off again.
// data-words staggers the words. data-move="x,y,scale" drifts it over the shot.

const mark = (ink: string, accent: string) =>
  `<svg class="mark" viewBox="0 0 32 32"><path data-in=".25" data-from="-7,-7" fill="${ink}" d="M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20z"/>
<path data-in=".25" data-from="7,7" fill="${ink}" d="M10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z"/>
<path data-in=".5" data-from="0,0" fill="${accent}" d="M22 2h5a3 3 0 0 1 3 3v5zM2 22v5a3 3 0 0 0 3 3h5z"/>
<path data-in=".65" data-from="0,0" fill="${accent}" d="M12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"/></svg>`;

const chat = [
  "I looked at all of the opening day messages and pulled the numbers together.",
  "First, some background on how I counted them, and what I left out.",
  "There were three places where people could order, so I checked each of them.",
  "A few names appear twice. I kept the later order when the two did not match.",
  "Cinnamon buns are in front, then sourdough, then lemon tarts and rye.",
  "You have 127 orders for Saturday.",
  "I can also break this down by pickup time if that would be more useful.",
  "Here is the same list again, sorted by name instead of by item.",
  "Next, a few options for the flyer in the window. I describe each one below.",
  "Option one has a rising sun. Option two is dark green, with a fern.",
  "Scroll up for the earlier version of the plan, which still has the old times.",
  "Let me know which parts to change and I will write the whole thing out again.",
  "Here is the updated plan in full, including the parts that did not change.",
  "I also noticed that the flour delivery is on Thursday, not on Wednesday.",
];

const hook = `<div class="chat" data-scroll="-760">${chat
  .map(
    (line, i) =>
      `<p class="${i % 7 === 3 ? "me" : ""} ${line.startsWith("You have") ? "found" : ""}">${line}</p>`,
  )
  .join("")}</div><div class="veil"></div>
<div class="center"><h1 data-words data-in=".35" data-out="2.35">Great work.</h1>
<h1 data-words data-in="2.6">Lost in the chat.</h1></div>`;

const name = `<div class="center stack">${mark("var(--t1)", "var(--accent)")}
<h2 data-in=".9">Open Artifacts</h2>
<p class="lead" data-in="1.2">Where humans and agents get their best work done.</p></div>`;

const formats = `<h1 class="top" data-words data-in=".1">Docs. Slides. Designs.</h1>
<div class="trio">${[
  ["doc", "Opening day plan"],
  ["deck", "Spring menu"],
  ["design", "Window flyers"],
]
  .map(
    ([id, label], i) =>
      `<figure data-in="${0.25 + i * 0.22}" data-far><div><img data-still="${id}" data-move="0,${[-26, 0, -18][i]},1.035"></div><figcaption>${label}</figcaption></figure>`,
  )
  .join("")}</div>`;

const close = `<div class="cobalt" data-grow><div class="center stack">
<h1 data-words data-in=".45">Bring your agents<br>to the same page.</h1>
<p class="address" data-in="1.5">${mark("#fff", "#9fb4f2")}<b>open-artifacts.com</b></p></div></div>`;

const prompt = `<div class="ask" data-in=".1"><small>New chat</small>
<p data-type=".7">Make a private page that shows our opening day orders. Send me the link.</p><i></i></div>`;

const intro = (film: Film) =>
  `<div class="cobalt" data-grow><div class="center stack">
<p class="eyebrow" data-in=".35">${mark("#fff", "#9fb4f2")}<b>Open Artifacts</b></p>
<h1 data-words data-in=".5">${film.title}</h1></div></div>`;

const outro = `<div class="center stack">${mark("var(--t1)", "var(--accent)")}
<h1 data-words data-in=".7">One memory.<br>Every agent.</h1></div>`;

/** The card for a shot, or nothing when the shot films the product. */
export function card(id: FilmId, film: Film, { key }: Shot): string {
  if (key === "intro") return intro(film);
  if (key === "outro") return outro;
  if (id === "setup" && key === "prompt") return prompt;
  if (id === "launch")
    return { hook, name, formats, close }[key as "hook"] ?? "";
  return "";
}

export const css = `
:root { --page:#e9ecf0; --surface:#fff; --t1:#15181c; --t2:#454c56; --t3:#7b838f; --line:#d5d9e0; --accent:#2350d0; --accent-soft:#e7edfc;
 --shadow:0 2px 4px rgba(21,24,28,.05),0 40px 80px -30px rgba(21,24,28,.34) }
:root[data-theme=dark] { --page:#0b0d0f; --surface:#1c1f23; --t1:#e9ebee; --t2:#b7bdc6; --t3:#7f8793; --line:#33383f; --accent:#7f9cff; --accent-soft:#1f2a4a;
 --shadow:0 2px 4px rgba(0,0,0,.5),0 40px 90px -30px #000; --line:#3a414b; --bezel:#2b3038 }
* { box-sizing:border-box; margin:0 }
body { width:1920px; height:1080px; overflow:hidden; background:var(--page); color:var(--t1); font-family:Geist; -webkit-font-smoothing:antialiased }
#tiles,#card,#over { position:absolute; inset:0 }
.tile { position:absolute; overflow:hidden; background:var(--surface); box-shadow:var(--shadow) }
.tile img { position:absolute; max-width:none }
.tile::after { content:""; position:absolute; inset:0; border-radius:inherit; border:1.5px solid var(--line) }
.tile.phone { overflow:visible }
.tile.phone .glass { position:absolute; inset:0; border-radius:inherit; overflow:hidden }
.tile.phone::after { inset:-13px; border:13px solid var(--bezel,#15181c); border-radius:74px; box-shadow:0 0 0 2px #4a505a }
.glass { position:absolute; inset:0; border-radius:inherit; overflow:hidden }
.ring { position:absolute; border:4px solid var(--accent); border-radius:16px; box-shadow:0 0 0 7px color-mix(in srgb,var(--accent) 20%,transparent) }
.pointer { position:absolute; left:0; top:0; width:0; height:0 }
.pointer svg { position:absolute; left:-3px; top:-3px; width:46px; height:54px; filter:drop-shadow(0 4px 7px #0006); transform-origin:4px 4px }
.pointer i { position:absolute; left:-44px; top:-44px; width:88px; height:88px; border-radius:50%; border:5px solid var(--accent) }
.touch svg { display:none }
.touch b { position:absolute; left:-31px; top:-31px; width:62px; height:62px; border-radius:50%; background:#2350d055; border:3px solid #fff; box-shadow:0 3px 12px #0005 }
#title { position:absolute; left:92px; width:530px; top:0; height:1000px; display:flex; align-items:center }
#title.phone { left:190px; width:820px }
h1 { font-weight:600; letter-spacing:-.045em; line-height:1.02; text-wrap:balance }
#title h1 { font-size:86px } #title.phone h1 { font-size:128px }
.w { display:inline-block; overflow:hidden; vertical-align:top; padding:.06em .06em .16em 0; margin:-.06em 0 -.16em; white-space:pre }
.w span { display:inline-block }
#brand { position:absolute; left:92px; top:84px; font-size:27px; font-weight:500; color:var(--t2); letter-spacing:-.01em }
#ticks { display:flex; gap:7px; margin-top:22px } #ticks i { width:34px; height:5px; border-radius:9px; background:var(--line); overflow:hidden } #ticks b { display:block; height:100%; background:var(--accent); border-radius:9px }
.center { position:absolute; inset:0 0 60px; display:grid; place-content:center; place-items:center; text-align:center } .center > * { grid-area:1/1 }
.center.stack > * { grid-area:auto }
.center h1 { font-size:168px } .center h2 { font-size:104px; font-weight:600; letter-spacing:-.045em; margin-top:34px } .lead { font-size:44px; color:var(--t2); letter-spacing:-.02em; margin-top:14px }
.mark { width:188px; height:188px; overflow:visible }
.chat { position:absolute; left:330px; width:1260px; top:210px; font-size:33px; line-height:1.5; color:var(--t3) }
.chat p { margin-bottom:34px; width:max-content; max-width:1120px } .chat .me { margin-left:auto; background:var(--surface); border-radius:26px; padding:20px 30px }
.chat .found { color:var(--t1); font-weight:600; background:var(--accent-soft); border-radius:14px; padding:8px 20px; margin-left:-20px }
.veil { position:absolute; inset:0; background:radial-gradient(ellipse 62% 34% at 50% 47%,var(--page) 30%,transparent 100%),linear-gradient(var(--page),transparent 24%,transparent 72%,var(--page)) }
.top { position:absolute; top:84px; width:100%; text-align:center; font-size:104px }
.trio { position:absolute; left:60px; right:60px; top:262px; display:grid; grid-template-columns:repeat(3,1fr); gap:30px }
.trio figure > div { height:570px; border-radius:24px; overflow:hidden; background:var(--surface); border:1.5px solid var(--line); box-shadow:var(--shadow) } .trio img { width:100%; height:106%; object-fit:cover; object-position:top; display:block }
.trio figcaption { text-align:center; font-size:29px; font-weight:500; color:var(--t2); margin-top:22px; letter-spacing:-.015em }
.cobalt { position:absolute; inset:28px; border-radius:40px; background:#2350d0; color:#fff; overflow:hidden }
.cobalt .center h1 { font-size:150px; max-width:1560px } .cobalt .center { inset:0 0 40px }
.eyebrow,.address { display:flex; align-items:center; gap:18px; font-size:36px; font-weight:500; letter-spacing:-.015em; margin-bottom:38px } .address { margin:64px 0 0; font-size:46px } .eyebrow b,.address b { font-weight:500 }
.eyebrow .mark { width:46px; height:46px } .address .mark { width:56px; height:56px }
.ask { position:absolute; left:664px; top:300px; width:1160px; min-height:400px; background:var(--surface); border:1.5px solid var(--line); border-radius:32px; padding:44px 54px; box-shadow:var(--shadow) } .ask small { font-size:26px; color:var(--t3); font-weight:500 } .ask p { font-size:52px; line-height:1.32; letter-spacing:-.025em; margin-top:26px; min-height:206px; width:1040px }
.ask i { position:absolute; right:36px; bottom:34px; width:68px; height:68px; border-radius:50%; background:var(--accent) }
.ask i::after { content:""; position:absolute; left:24px; top:22px; width:18px; height:18px; border:solid var(--surface); border-width:5px 0 0 5px; transform:rotate(45deg) translate(3px,3px) }
`;
