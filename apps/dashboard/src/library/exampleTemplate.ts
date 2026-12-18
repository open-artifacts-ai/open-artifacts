import {
  type PublishInput,
  SLIDES_MANIFEST_PATH,
  type SlidesManifest,
} from "@oa/shared";
import type { Theme } from "../viewer/useTheme";
import runtimeSource from "./exampleRuntime.js?raw";
import { type ExampleDef, exampleLabel } from "./inspirationData";

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const cloudBreakdown = `
  <div class="usage"><span>Workers · <span id="requests"></span></span><strong id="workers"></strong></div>
  <div class="usage"><span>D1 · <span id="rows"></span></span><strong id="d1"></strong></div>
  <div class="usage"><span>R2 · <span id="objects"></span></span><strong id="r2"></strong></div>`;

const cloudAssumptions = `
  <details class="muted">
    <summary>How this estimate works</summary>
    <p>Illustrative monthly costs in USD at December 2026 rates. Assumes steady traffic, a 30-day month, and all included usage available. Other operations and taxes are excluded.</p>
    <ul>
      <li>Workers Paid · 7 ms of CPU per request. $5 includes 10M requests and 30M CPU ms. Additional millions cost $0.30 and $0.02 respectively.</li>
      <li>D1 · One 100-byte row written per request across databases. $1 per million writes above 50M and $0.75 per GB above 5 GB.</li>
      <li>R2 Standard · One 100 kB upload per ten requests. $4.50 per million uploads above 1M and $0.015 per GB above 10 GB, rounded up to whole billing units.</li>
    </ul>
  </details>`;

function exampleBody(ex: ExampleDef): string {
  switch (ex.thumb) {
    case "checklist":
      return `<div class="row"><strong>Progress</strong><span id="prog" aria-live="polite"></span></div>
        ${ex.tasks
          .map(
            ([task, owner], i) =>
              `<label class="chk"><input type="checkbox"${i === 0 ? " checked" : ""}><span>${esc(task)}</span><small>${esc(owner)}</small></label>`,
          )
          .join("")}
        ${
          ex.poll
            ? `<fieldset><legend>${esc(ex.poll[0])}</legend>${ex.poll
                .slice(1)
                .map(
                  (option) =>
                    `<label><input type="radio" name="vote"> ${esc(option)}</label>`,
                )
                .join("")}</fieldset>`
            : ""
        }`;
    case "doc":
      return `<h2>Review questions</h2><ul>${ex.questions.map((q) => `<li>${esc(q)}</li>`).join("")}</ul>`;
    case "slides":
      // The player reads the stage and page indices. The native editor
      // updates #os-cur and #os-total when it changes the deck.
      return `<div class="os-frame" id="os-frame" data-osd-canvas>
        ${ex.slides
          .map(
            ([heading, text], i) =>
              `<section class="os-page" data-idx="${i}" data-slide-id="slide-${i + 1}"${i === 0 ? "" : " hidden"}><h2>${esc(heading)}</h2><p>${esc(text)}</p></section>`,
          )
          .join("")}
      </div>
      <div class="row nav"><button type="button" id="prev">Previous</button><span id="idx" aria-live="polite">Slide <span id="os-cur">1</span> of <span id="os-total">${ex.slides.length}</span></span><button type="button" id="next">Next</button></div>`;
    case "calc":
      return `<div class="calculator" data-model="${ex.model}">
        <div class="fields">${ex.sliders
          .map(
            ([label, value, min, max, step], i) =>
              `<label class="fld">${esc(label)} <strong id="slider-${i}-value">${value}</strong><input id="slider-${i}" type="range" min="${min}" max="${max}" step="${step}" value="${value}"></label>`,
          )
          .join("")}</div>
        ${ex.model === "eng" ? cloudBreakdown : ""}
        <div class="row kpi"><span>${esc(ex.metric)}</span><strong id="out" aria-live="polite"></strong></div>
        ${ex.model === "eng" ? cloudAssumptions : ""}
      </div>`;
  }
}

export function buildExampleHtml(
  ex: ExampleDef,
  runtimeUrl: string,
  theme?: Theme,
): string {
  const title = esc(ex.title);
  const body = exampleBody(ex);
  // A slow script fetch must not leave the first click without a handler.
  const card =
    ex.thumb === "doc"
      ? `<div class="card">${body}</div>`
      : `<fieldset class="card" disabled aria-label="${title}">${body}</fieldset>`;
  return `<!doctype html>
<html lang="en"${theme ? ` data-theme="${theme}"` : ""}>
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  :root{color-scheme:light dark;--bg:#f8f9fb;--fg:#111318;--muted:#5b6472;--card:#fff;--border:#e2e6ee;--accent:#2563eb;}
  @media(prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#0f1117;--fg:#f1f3f7;--muted:#9aa3b2;--card:#171a22;--border:#262b36;--accent:#60a5fa;}}
  :root[data-theme="light"]{color-scheme:light;}
  :root[data-theme="dark"]{color-scheme:dark;--bg:#0f1117;--fg:#f1f3f7;--muted:#9aa3b2;--card:#171a22;--border:#262b36;--accent:#60a5fa;}
  body{margin:0;padding:24px 20px;font:15px/1.5 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg);}
  main{max-width:720px;margin:0 auto;}
  .badge{display:inline-block;font-size:12px;font-weight:600;padding:2px 10px;border-radius:999px;border:1px solid var(--border);color:var(--muted);margin-bottom:8px;}
  h1,h2,p,ul{margin:0;} h1{font-size:26px;line-height:1.25;} h2{font-size:20px;}
  .lead{margin:6px 0 16px;color:var(--muted);} ul{padding-left:20px;} li+li,details p,details ul,.os-page p{margin-top:8px;}
  .card,.calculator{display:flex;flex-direction:column;gap:12px;}
  .card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:20px;}
  .row,.usage{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px;}
  #prog,.fld strong{font-weight:600;color:var(--accent);}
  .chk{display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--border);border-radius:8px;cursor:pointer;}
  .chk small{margin-left:auto;color:var(--muted);} .chk input:checked+span{color:var(--muted);text-decoration:line-through;}
  input{accent-color:var(--accent);} fieldset{margin:0;padding:0;border:0;min-width:0;} fieldset label{display:block;cursor:pointer;}
  .fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));gap:14px;}
  .fld{font-size:13px;font-weight:600;} .fld input{display:block;box-sizing:border-box;width:100%;margin:8px 0 0;}
  .kpi{padding-top:10px;border-top:1px solid var(--border);} .kpi strong{font-size:24px;color:var(--accent);}
  .muted,#idx,small{color:var(--muted);font-size:13px;} summary{cursor:pointer;}
  .os-page{min-height:120px;} button{padding:7px 12px;border-radius:8px;border:1px solid var(--border);background:var(--card);color:var(--fg);cursor:pointer;}
  @media(max-width:480px){body{padding:14px 12px;font-size:14px;}h1{font-size:21px;}.card{padding:12px;}.chk{gap:6px;}.nav button{padding:7px 8px;}}
</style>
</head>
<body>
<main>
  <span class="badge">${esc(exampleLabel(ex))} · Open Artifacts Template</span>
  <h1>${title}</h1>
  <p class="lead">${esc(ex.desc)}</p>
  ${card}
</main>
${ex.thumb === "doc" ? "" : `<script src="${esc(runtimeUrl)}"></script>`}
</body>
</html>`;
}

/** Copies own their script so they work independently of the dashboard build. */
export function examplePublishInput(ex: ExampleDef): PublishInput {
  const { title } = ex;
  if (ex.thumb === "doc") {
    return {
      format: ex.format,
      title,
      content: `## Overview\n\n${ex.desc}\n\n## Review questions\n\n${ex.questions.map((q) => `- ${q}`).join("\n")}`,
    };
  }
  const entry = "index.html";
  const files = {
    [entry]: buildExampleHtml(ex, "example.js"),
    "example.js": runtimeSource,
  };
  if (ex.thumb === "slides" && ex.format === "slides") {
    const manifest: SlidesManifest = {
      schemaVersion: 1,
      assets: ["example.js"],
      slides: ex.slides.map(([heading, text], i) => ({
        id: `slide-${i + 1}`,
        title: heading,
        text,
        alt: [],
      })),
    };
    return {
      title,
      format: "slides",
      entry,
      files: { ...files, [SLIDES_MANIFEST_PATH]: JSON.stringify(manifest) },
    };
  }
  return { title, format: "html", entry, files };
}
