// Content published by the local MCP client. The app supplies all viewer,
// comments, sharing, presentation and live-data behavior.
export const palette = `
:root { --paper:#f8f6ee; --ink:#193f31; --muted:#547061; --card:#fffef9; --line:#d5dfd4; --accent:#237653; }
@media(prefers-color-scheme:dark) {
 :root { --paper:#12251f; --ink:#eff7e9; --muted:#b3cab9; --card:#20372f; --line:#3f5d50; --accent:#99d9ad; }
}
body {margin:0; color:var(--ink); background:var(--paper); font:20px/1.45 system-ui,sans-serif}
h1 { margin:.12em 0; font: bold clamp(40px,6vw,78px)/1.1 Georgia,serif;letter-spacing:-.04em }
small { font:700 13px system-ui; letter-spacing:.14em; color:var(--muted); text-transform:uppercase }
`;

export function picnic({
  quantities = false,
  napkins = false,
  title = "Picnic",
} = {}) {
  const items = [
    ["Sandwiches", "6"],
    ["Blanket", "1"],
  ];
  if (napkins) items.push(["Napkins", "12"]);
  return `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width">
  <title>Picnic</title><style>${palette}
  main {width:min(88%,680px);margin:clamp(28px,8vh,78px) auto}
  header {position:relative; isolation:isolate; border-bottom:1px solid var(--line); padding-bottom:22px}
  svg {position:absolute;bottom:0;right:0;width:42%;max-height:160px;z-index:-1}
  p {color:var(--muted);margin:12px 0 0;font-size:17px}
  h2 {display:flex;justify-content:space-between;font-size:18px;margin:32px 0 12px}
  output {font-size:15px; color:var(--accent)}
  section {display:flex;align-items:center;gap:16px;padding:18px;border:1px solid var(--line);
    background:var(--card);border-radius:14px;margin:10px 0;font-weight:600}
  input {width:24px;height:24px;accent-color:var(--accent);cursor:pointer}
  input:checked + span {color:var(--muted); text-decoration:line-through}
  b {margin-left:auto;color:var(--muted)} @media(max-width:600px){svg{width:37%} p{max-width:55%}}
  </style><main><header><small>Saturday · Noon</small><h1>${title}</h1><p>River Park · West lawn</p>
  <svg viewBox="0 0 270 150" aria-hidden="true">
   <circle cx="158" cy="51" r="36" fill="#ffc169"/>
   <path d="M12 150Q85 -12 255 150" fill="#a8cb84"/><path d="M60 150Q171 34 270 150" fill="#4a9668"/>
   <path d="M13 150Q117 87 259 150" fill="#256851"/>
   <path d="M223 115V52" stroke="#483c2e" stroke-width="8"/><ellipse cx="223" cy="54" rx="22" ry="45" fill="#237358"/>
   <path d="M123 150L150 121L208 131L198 150" fill="#f3a264"/>
   <path d="M143 150L161 124M175 150L184 127M137 134L202 145" stroke="#fff3dc" stroke-width="5"/>
  </svg></header><h2>Checklist <output></output></h2>
  ${items
    .map(
      ([
        name,
        count,
      ]) => `<section><input type="checkbox" aria-label="Pack ${name}" disabled>
    <span>${name}</span>${quantities ? `<b>× ${count}</b>` : ""}</section>`,
    )
    .join("")}
  </main><script>
    openArtifacts.ready.then(async () => {
      const tasks = openArtifacts.db.collection("packing");
      const boxes = Array.from(document.querySelectorAll("input"));
      const render = async () => {
        const {items} = await tasks.list({});
        boxes.forEach((box, i) => { box.checked = items.some(item => item.id === "item" + i && item.data.packed); });
        document.querySelector("output").textContent = boxes.filter(box => box.checked).length + " of " + boxes.length + " packed";
      };
      await render();
      boxes.forEach((box, i) => {
        box.onchange = async () => { await tasks.set("item" + i, {packed: box.checked}); await render(); };
        box.disabled = false;
      });
    });
  </script></html>`;
}

export const map = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="510" viewBox="0 0 900 510">
 <rect width="900" height="510" fill="#ebf0d7"/>
 <path d="M0 50Q400 280 900 40" fill="none" stroke="#93cbd7" stroke-width="95"/>
 <path d="M215 0L295 510M0 360L900 260M680 0L460 510" fill="none" stroke="#fffcf5" stroke-width="29"/>
 <g fill="#68a577"><circle cx="125" cy="277" r="39"/><circle cx="80" cy="295" r="21"/><circle cx="647" cy="350" r="43"/><circle cx="702" cy="380" r="30"/></g>
 <circle cx="450" cy="255" r="16" stroke="#fff" stroke-width="5" fill="#e36141"/>
 <g font-family="system-ui" text-anchor="middle" fill="#1a4538"><text x="450" y="84" font-size="35" font-weight="bold">River Park</text>
 <text x="450" y="390" font-size="23">West lawn</text></g></svg>`;
