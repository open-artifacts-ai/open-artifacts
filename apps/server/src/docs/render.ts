// A doc's rendered page (index.html of each version, #1100): static HTML from
// the schema's JSON, no scripts. Only schema nodes and marks are known; text
// and attributes are escaped, so a doc can't inject markup.
import {
  cleanChipMentionName,
  type DocJSON,
  formatSmartChipDate,
  isAllowedArtifactId,
  isAllowedHref,
  isAllowedIsoDate,
  parseDocImageWidthPx,
} from "@oa/doc-schema";

const esc = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

type Mark = NonNullable<DocJSON["marks"]>[number];

function text(n: DocJSON): string {
  let out = esc(n.text ?? "");
  // Marks open in schema order (link, bold, italic, strike, code): the first
  // listed is outermost.
  const marks = [...(n.marks ?? [])].reverse();
  for (const m of marks) out = wrapMark(m, out);
  return out;
}

function wrapMark(m: Mark, inner: string): string {
  switch (m.type) {
    case "bold":
      return `<strong>${inner}</strong>`;
    case "italic":
      return `<em>${inner}</em>`;
    case "strike":
      return `<s>${inner}</s>`;
    case "code":
      return `<code>${inner}</code>`;
    case "link": {
      // A raw Yjs update can carry any href: only allowed ones become links.
      const raw = m.attrs?.href;
      if (!isAllowedHref(raw)) return inner;
      const href = esc(raw);
      const title = m.attrs?.title
        ? ` title="${esc(String(m.attrs.title))}"`
        : "";
      return `<a href="${href}"${title} rel="noopener noreferrer">${inner}</a>`;
    }
    case "suggestionInsert":
      return `<ins class="oa-sug-ins">${inner}</ins>`;
    case "suggestionDelete":
      return `<del class="oa-sug-del">${inner}</del>`;
    default:
      return inner;
  }
}

const kids = (n: DocJSON) => (n.content ?? []).map(node).join("");

function renderSmartChip(n: DocJSON): string {
  const attrs = n.attrs ?? {};
  const kind = attrs.kind;
  const rawLabel = typeof attrs.label === "string" ? attrs.label.trim() : "";
  let inner: string;
  if (kind === "agent") {
    const name = cleanChipMentionName(
      rawLabel ||
        (typeof attrs.agentKey === "string" ? attrs.agentKey : "Agent"),
    );
    inner = `<span class="oa-chip oa-chip-agent">@${esc(name || "Agent")}</span>`;
  } else if (kind === "person") {
    const name = cleanChipMentionName(
      rawLabel || (typeof attrs.handle === "string" ? attrs.handle : "Person"),
    );
    inner = `<span class="oa-chip oa-chip-person">@${esc(name || "Person")}</span>`;
  } else if (kind === "artifact") {
    const title =
      rawLabel ||
      (typeof attrs.artifactId === "string" ? attrs.artifactId : "Artifact");
    const artifactId =
      typeof attrs.artifactId === "string" &&
      isAllowedArtifactId(attrs.artifactId)
        ? attrs.artifactId
        : null;
    inner = artifactId
      ? `<a class="oa-chip oa-chip-art" href="/a/${esc(encodeURIComponent(artifactId))}">${esc(title)}</a>`
      : `<span class="oa-chip oa-chip-art">${esc(title)}</span>`;
  } else if (kind === "date") {
    const iso =
      typeof attrs.date === "string" && isAllowedIsoDate(attrs.date)
        ? attrs.date
        : null;
    inner = iso
      ? `<time class="oa-chip oa-chip-date" datetime="${esc(iso)}">${esc(formatSmartChipDate(iso))}</time>`
      : `<span class="oa-chip oa-chip-date">${esc(rawLabel)}</span>`;
  } else {
    inner = `<span class="oa-chip">${esc(rawLabel)}</span>`;
  }
  let out = inner;
  if (attrs.suggestionType === "insert") {
    out = `<ins class="oa-sug-ins">${out}</ins>`;
  } else if (attrs.suggestionType === "delete") {
    out = `<del class="oa-sug-del">${out}</del>`;
  }
  const marks = [...(n.marks ?? [])].reverse();
  for (const m of marks) out = wrapMark(m, out);
  return out;
}

const IMAGE_ID_RE = /^[\w-]{1,64}$/;
const IMAGE_WIDTHS = new Set(["fit", "wide", "full"]);

// #4400: an image is a figure whose src is the doc's own private image route.
function renderDocImage(n: DocJSON, artifactId: string | null): string {
  const a = n.attrs ?? {};
  const imageId = typeof a.imageId === "string" ? a.imageId : "";
  if (!artifactId || !IMAGE_ID_RE.test(imageId)) return "";
  const customPx = parseDocImageWidthPx(a.width);
  const widthAttr =
    customPx !== null
      ? ` data-width="${customPx}px" style="width:${customPx}px;max-width:100%"`
      : ` data-width="${IMAGE_WIDTHS.has(String(a.width)) ? String(a.width) : "fit"}"`;
  const alt = typeof a.alt === "string" ? a.alt : "";
  const caption = typeof a.caption === "string" ? a.caption : "";
  const src = `/api/v1/artifacts/${encodeURIComponent(artifactId)}/doc/images/${imageId}`;
  // A pending suggestion shows as one (#4400 S3): an inserted or deleted
  // figure is marked, a caption change shows the old caption struck and the
  // proposed one added.
  const sug = a.suggestionType;
  const pending =
    sug === "caption" && typeof a.pendingCaption === "string"
      ? a.pendingCaption
      : null;
  const figcaption =
    pending !== null
      ? `<figcaption>${caption ? `<del class="oa-sug-del">${esc(caption)}</del> ` : ""}${pending ? `<ins class="oa-sug-ins">${esc(pending)}</ins>` : ""}</figcaption>`
      : caption
        ? `<figcaption>${esc(caption)}</figcaption>`
        : "";
  const mark =
    sug === "insert" || sug === "delete"
      ? ` class="oa-sug-fig oa-sug-fig-${sug}" data-suggestion="${sug}"`
      : "";
  return `<figure${mark}${widthAttr}><img src="${esc(src)}" alt="${esc(alt)}">${figcaption}</figure>`;
}

// The id of the artifact being rendered, for image URLs (set per render: the
// walk is synchronous).
let renderArtifactId: string | null = null;

function node(n: DocJSON): string {
  switch (n.type) {
    case "docImage":
      return renderDocImage(n, renderArtifactId);
    case "text":
      return text(n);
    case "smartChip":
      return renderSmartChip(n);
    case "paragraph":
      return `<p>${kids(n)}</p>`;
    case "heading": {
      const l = Math.min(3, Math.max(1, Number(n.attrs?.level ?? 1)));
      return `<h${l}>${kids(n)}</h${l}>`;
    }
    case "blockquote":
      return `<blockquote>${kids(n)}</blockquote>`;
    case "codeBlock": {
      const lang = n.attrs?.language
        ? ` class="language-${esc(String(n.attrs.language))}"`
        : "";
      return `<pre><code${lang}>${kids(n)}</code></pre>`;
    }
    case "horizontalRule":
      return "<hr>";
    case "bulletList":
      return `<ul>${kids(n)}</ul>`;
    case "orderedList": {
      const start = Number(n.attrs?.start ?? 1);
      return `<ol${start !== 1 ? ` start="${start}"` : ""}>${kids(n)}</ol>`;
    }
    case "listItem":
      return `<li>${kids(n)}</li>`;
    case "taskList":
      return `<ul class="tasks">${kids(n)}</ul>`;
    case "taskItem":
      return `<li><input type="checkbox" disabled${n.attrs?.checked ? " checked" : ""}> ${kids(n)}</li>`;
    default:
      return kids(n);
  }
}

const CSS =
  ":root{color-scheme:light dark}body{max-width:46rem;margin:2rem auto;padding:0 1rem;font:16px/1.6 system-ui,sans-serif}pre{overflow-x:auto;padding:.75rem;background:#8881;border-radius:6px}code{font-family:ui-monospace,monospace}blockquote{margin-left:0;padding-left:1rem;border-left:3px solid #8886}ul.tasks{list-style:none;padding-left:0}img{max-width:100%}figure{margin:1.25rem auto;text-align:center;width:76%}figure[data-width=wide]{width:100%}figure[data-width=full]{width:100vw;max-width:100vw;margin-left:calc(50% - 50vw)}figure img{display:block;width:100%;height:auto;border-radius:6px}figcaption{margin-top:.4rem;font-size:.85em;color:#6b7280}@media(max-width:520px){figure{width:100%}}@media print{figure{break-inside:avoid;width:100%!important;margin-left:0!important}figure img{max-width:100%}}ins.oa-sug-ins{background:#e3f3e8;color:#157a3a;text-decoration:none;border-bottom:1.5px solid #157a3a;padding:1px 3px;border-radius:3px}figure.oa-sug-fig-insert img{outline:2px solid #157a3a;outline-offset:2px}figure.oa-sug-fig-delete img{outline:2px dashed #be2f1c;outline-offset:2px;opacity:.62}del.oa-sug-del{background:#fbe7e3;color:#be2f1c;text-decoration:line-through;padding:1px 3px;border-radius:3px}.oa-chip{display:inline-flex;align-items:center;padding:1px 6px;border-radius:6px;border:1px solid #8884;font-size:.9em;text-decoration:none;color:inherit}.oa-chip-agent{background:#e7edfc;color:#1d45b8;border-color:#2350d04d}.oa-chip-date{font-family:ui-monospace,monospace;font-size:.85em}";

/** The doc as one standalone HTML page. */
export function docToHtml(
  json: DocJSON,
  title: string,
  artifactId: string | null = null,
): string {
  renderArtifactId = artifactId;
  try {
    return renderPage(json, title);
  } finally {
    renderArtifactId = null;
  }
}

function renderPage(json: DocJSON, title: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body>${kids(json)}</body></html>`;
}
