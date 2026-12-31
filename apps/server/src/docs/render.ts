// A doc's rendered page (index.html of each version, #1100): static HTML from
// the schema's JSON, no scripts. Only schema nodes and marks are known; text
// and attributes are escaped, so a doc can't inject markup.
import {
  type AlertType,
  cleanChipMentionName,
  type DocJSON,
  formatSmartChipDate,
  isAllowedAlertType,
  isAllowedArtifactId,
  isAllowedExternalImageUrl,
  isAllowedFootnoteLabel,
  isAllowedHref,
  isAllowedIsoDate,
  isAllowedTableAlign,
  parseDocImageWidthPx,
} from "@oa/doc-schema";

const esc = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const ALERT_LABELS: Record<AlertType, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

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

// #4400 / #6161: an image is a figure whose src is either this doc's own
// private image route (when imageId is set — always wins over attrs.src) or a
// strictly validated external https:// URL (with referrerpolicy="no-referrer").
function renderDocImage(n: DocJSON, artifactId: string | null): string {
  const a = n.attrs ?? {};
  const imageId = typeof a.imageId === "string" ? a.imageId : "";
  let src: string | null = null;
  let isExternal = false;
  if (imageId) {
    if (!artifactId || !IMAGE_ID_RE.test(imageId)) return "";
    src = `/api/v1/artifacts/${encodeURIComponent(artifactId)}/doc/images/${imageId}`;
  } else if (isAllowedExternalImageUrl(a.src)) {
    src = a.src;
    isExternal = true;
  } else {
    return "";
  }
  const customPx = parseDocImageWidthPx(a.width);
  const widthAttr =
    customPx !== null
      ? ` data-width="${customPx}px" style="width:${customPx}px;max-width:100%"`
      : ` data-width="${IMAGE_WIDTHS.has(String(a.width)) ? String(a.width) : "fit"}"`;
  const alt = typeof a.alt === "string" ? a.alt : "";
  const caption = typeof a.caption === "string" ? a.caption : "";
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
  const refAttr = isExternal ? ' referrerpolicy="no-referrer"' : "";
  return `<figure${mark}${widthAttr}><img src="${esc(src)}" alt="${esc(alt)}"${refAttr}>${figcaption}</figure>`;
}

function renderTableCell(tag: "th" | "td", n: DocJSON): string {
  const a = n.attrs ?? {};
  const parts: string[] = [];
  const colspan = Number(a.colspan ?? 1);
  if (Number.isInteger(colspan) && colspan > 1 && colspan <= 100) {
    parts.push(` colspan="${colspan}"`);
  }
  const rowspan = Number(a.rowspan ?? 1);
  if (Number.isInteger(rowspan) && rowspan > 1 && rowspan <= 100) {
    parts.push(` rowspan="${rowspan}"`);
  }
  const align = a.textAlign;
  if (typeof align === "string" && isAllowedTableAlign(align)) {
    parts.push(` data-align="${align}" style="text-align:${align}"`);
  }
  return `<${tag}${parts.join("")}>${kids(n)}</${tag}>`;
}

function renderTable(n: DocJSON): string {
  const rows = n.content ?? [];
  const isHeaderRow = (r: DocJSON) =>
    (r.content?.length ?? 0) > 0 &&
    (r.content ?? []).every((c) => c.type === "tableHeader");
  let headCount = 0;
  while (headCount < rows.length && isHeaderRow(rows[headCount])) headCount++;
  const thead =
    headCount > 0
      ? `<thead>${rows.slice(0, headCount).map(node).join("")}</thead>`
      : "";
  const bodyRows = rows.slice(headCount);
  const tbody =
    bodyRows.length > 0 ? `<tbody>${bodyRows.map(node).join("")}</tbody>` : "";
  return `<div class="oa-table-wrap"><table>${thead}${tbody}</table></div>`;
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
    case "hardBreak":
      return "<br>";
    case "smartChip":
      return renderSmartChip(n);
    case "footnoteRef": {
      const raw = n.attrs?.label;
      if (!isAllowedFootnoteLabel(raw)) return "";
      const label = esc(raw);
      return `<sup class="oa-footnote-ref"><a href="#fn-${label}" id="fnref-${label}">${label}</a></sup>`;
    }
    case "footnoteDef": {
      const raw = n.attrs?.label;
      if (!isAllowedFootnoteLabel(raw)) return kids(n);
      const label = esc(raw);
      return `<div class="oa-footnote-def" id="fn-${label}" data-footnote-def="${label}"><span class="oa-footnote-label">${label}.</span><div class="oa-footnote-body">${kids(n)}</div></div>`;
    }
    case "paragraph":
      return `<p>${kids(n)}</p>`;
    case "heading": {
      const l = Math.min(6, Math.max(1, Number(n.attrs?.level ?? 1)));
      return `<h${l}>${kids(n)}</h${l}>`;
    }
    case "blockquote": {
      const alert = n.attrs?.alert;
      if (typeof alert === "string" && isAllowedAlertType(alert)) {
        return `<blockquote class="oa-alert oa-alert-${alert}" data-alert="${alert}"><p class="oa-alert-title">${ALERT_LABELS[alert]}</p>${kids(n)}</blockquote>`;
      }
      return `<blockquote>${kids(n)}</blockquote>`;
    }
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
      return `<li class="oa-task-item"><input type="checkbox" disabled${n.attrs?.checked ? " checked" : ""}> ${kids(n)}</li>`;
    case "table":
      return renderTable(n);
    case "tableRow":
      return `<tr>${kids(n)}</tr>`;
    case "tableHeader":
      return renderTableCell("th", n);
    case "tableCell":
      return renderTableCell("td", n);
    default:
      return kids(n);
  }
}

const CSS =
  ":root{color-scheme:light dark}body{max-width:46rem;margin:2rem auto;padding:0 1rem;font:16px/1.6 system-ui,sans-serif}h4{font-size:1rem;margin:1.5rem 0 .25rem}h5,h6{font-size:.875rem;margin:1.25rem 0 .25rem;color:#5f6670}pre{overflow-x:auto;padding:.75rem;background:#8881;border-radius:6px}code{font-family:ui-monospace,monospace}:not(pre)>code{padding:.1em .35em;border:1px solid #8883;border-radius:4px;background:#8881;font-size:.875em}blockquote{margin-left:0;padding-left:1rem;border-left:3px solid #8886}blockquote.oa-alert{padding:.75rem 1rem;border-radius:0 6px 6px 0;background:#8881}blockquote.oa-alert .oa-alert-title{margin:0 0 .25rem;font-size:.8rem;font-weight:600}blockquote.oa-alert-note{border-left-color:#2350d0;background:rgba(35,80,208,.06)}blockquote.oa-alert-note .oa-alert-title{color:#1d45b8}blockquote.oa-alert-tip{border-left-color:#157a3a;background:rgba(21,122,58,.06)}blockquote.oa-alert-tip .oa-alert-title{color:#157a3a}blockquote.oa-alert-important{border-left-color:#7c3aed;background:rgba(124,58,237,.06)}blockquote.oa-alert-important .oa-alert-title{color:#6d28d9}blockquote.oa-alert-warning{border-left-color:#b45309;background:rgba(180,83,9,.07)}blockquote.oa-alert-warning .oa-alert-title{color:#b45309}blockquote.oa-alert-caution{border-left-color:#be2f1c;background:rgba(190,47,28,.07)}blockquote.oa-alert-caution .oa-alert-title{color:#be2f1c}ul.tasks,li.oa-task-item{list-style:none}ul.tasks{padding-left:0}.oa-table-wrap{max-width:100%;overflow-x:auto;margin:.75rem 0 1.5rem}table{width:100%;border-collapse:collapse;font-size:.9rem;font-variant-numeric:tabular-nums}th{padding:8px 16px 8px 0;border-bottom:1px solid #8886;color:#5f6670;font-weight:500;text-align:left;vertical-align:top;white-space:nowrap}td{padding:9px 16px 9px 0;border-bottom:1px solid #8883;vertical-align:top}th:last-child,td:last-child{padding-right:0}th>p,td>p{margin:0}sup.oa-footnote-ref{font-size:.72em;line-height:0}sup.oa-footnote-ref a{padding:0 2px;text-decoration:none}.oa-footnote-def{display:flex;gap:.5rem;margin:.5rem 0;font-size:.875rem;color:#5f6670}.oa-footnote-def p{margin:0 0 .5rem}.oa-footnote-def p:last-child{margin-bottom:0}.oa-footnote-label{font-weight:500;font-variant-numeric:tabular-nums}img{max-width:100%}figure{margin:1.25rem auto;text-align:center;width:76%}figure[data-width=wide]{width:100%}figure[data-width=full]{width:100vw;max-width:100vw;margin-left:calc(50% - 50vw)}figure img{display:block;width:100%;height:auto;border-radius:6px}figcaption{margin-top:.4rem;font-size:.85em;color:#6b7280}@media(max-width:520px){figure{width:100%}}@media print{.oa-table-wrap{overflow:visible}tr{break-inside:avoid}figure{break-inside:avoid;width:100%!important;margin-left:0!important}figure img{max-width:100%}}ins.oa-sug-ins{background:#e3f3e8;color:#157a3a;text-decoration:none;border-bottom:1.5px solid #157a3a;padding:1px 3px;border-radius:3px}figure.oa-sug-fig-insert img{outline:2px solid #157a3a;outline-offset:2px}figure.oa-sug-fig-delete img{outline:2px dashed #be2f1c;outline-offset:2px;opacity:.62}del.oa-sug-del{background:#fbe7e3;color:#be2f1c;text-decoration:line-through;padding:1px 3px;border-radius:3px}.oa-chip{display:inline-flex;align-items:center;padding:1px 6px;border-radius:6px;border:1px solid #8884;font-size:.9em;text-decoration:none;color:inherit}.oa-chip-agent{background:#e7edfc;color:#1d45b8;border-color:#2350d04d}.oa-chip-date{font-family:ui-monospace,monospace;font-size:.85em}";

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
