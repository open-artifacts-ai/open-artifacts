/**
 * Two-origin-safe live preview document builders for Edit Source (#4143 Slice 4).
 *
 * Security invariants:
 * - HTML preview documents are ALWAYS rendered inside an `<iframe sandbox="allow-scripts">`
 *   WITHOUT `allow-same-origin` or `allow-top-navigation*` (opaque "null" origin).
 * - Markdown preview documents escape 100% of raw HTML and are ALWAYS rendered inside
 *   an `<iframe sandbox="">` (opaque "null" origin AND completely scriptless).
 * - Untrusted HTML/CSS/JS is NEVER inserted into the app origin DOM.
 */

const escHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function safeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("#")) return trimmed;
  try {
    const u = new URL(trimmed, "https://preview.invalid");
    if (
      u.protocol === "https:" ||
      u.protocol === "http:" ||
      u.protocol === "mailto:"
    ) {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeRelativeHref(raw: string): string {
  return raw
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/^\.?\//, "");
}

/**
 * Builds an HTML `srcdoc` preview from the entry HTML source plus any edited
 * CSS files in a multi-file HTML bundle so CSS edits reflect live immediately
 * without executing anything on the app origin.
 */
export function buildHtmlPreviewDoc(
  entryHtml: string,
  editedCssFiles: ReadonlyMap<string, string>,
): string {
  if (editedCssFiles.size === 0) return entryHtml;

  const extraStyles: string[] = [];
  let html = entryHtml;

  // Replace matching relative `<link rel="stylesheet" href="...">` tags with inline `<style>`
  // so edits to bundle stylesheets reflect immediately in the opaque srcdoc preview.
  const matched = new Set<string>();
  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/\brel\s*=\s*["']?stylesheet["']?/i.test(tag)) return tag;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(
      tag,
    );
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "";
    const norm = normalizeRelativeHref(rawHref);
    const css = editedCssFiles.get(norm);
    if (css === undefined) return tag;
    matched.add(norm);
    // Neutralize any closing `</style` sequence inside CSS text.
    const safeCss = css.replace(/<\/style/gi, "<\\/style");
    return `<style data-oa-live-css="${escHtml(norm)}">\n${safeCss}\n</style>`;
  });

  for (const [path, css] of editedCssFiles) {
    if (matched.has(path)) continue;
    const safeCss = css.replace(/<\/style/gi, "<\\/style");
    extraStyles.push(
      `<style data-oa-live-css="${escHtml(path)}">\n${safeCss}\n</style>`,
    );
  }

  if (extraStyles.length === 0) return html;
  const block = extraStyles.join("\n");
  if (/<\/head>/i.test(html)) {
    // Use a callback function so `$&`, `` $` ``, `$'` in user CSS cannot expand surrounding HTML.
    return html.replace(/<\/head>/i, (headClose) => `${block}\n${headClose}`);
  }
  return `${block}\n${html}`;
}

function renderInlineMarkdown(raw: string): string {
  // Choose a collision-free placeholder marker before extracting inline code spans.
  let sentinel = "OACODESPAN";
  while (raw.includes(sentinel)) sentinel += "X";

  const codes: string[] = [];
  let text = raw.replace(/`([^`]+)`/g, (_m, code: string) => {
    const idx = codes.length;
    codes.push(`<code>${escHtml(code)}</code>`);
    return `${sentinel}${idx}END`;
  });

  text = escHtml(text);

  // Links: [label](href)
  text = text.replace(
    /\[([^\]]+)\]\(([^)]+)\)/g,
    (_m, label: string, href: string) => {
      const clean = safeHref(href);
      if (!clean) return label;
      return `<a href="${escHtml(clean)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    },
  );

  // Bold, italic, strikethrough (callbacks avoid replacement-string `$` interpolation)
  text = text.replace(
    /\*\*([^*]+)\*\*/g,
    (_m, inner: string) => `<strong>${inner}</strong>`,
  );
  text = text.replace(
    /__([^_]+)__/g,
    (_m, inner: string) => `<strong>${inner}</strong>`,
  );
  text = text.replace(
    /\*([^*]+)\*/g,
    (_m, inner: string) => `<em>${inner}</em>`,
  );
  text = text.replace(/_([^_]+)_/g, (_m, inner: string) => `<em>${inner}</em>`);
  text = text.replace(
    /~~([^~]+)~~/g,
    (_m, inner: string) => `<del>${inner}</del>`,
  );

  // Restore inline code spans
  text = text.replace(
    new RegExp(`${sentinel}(\\d+)END`, "g"),
    (_m, i: string) => codes[Number(i)] ?? "",
  );
  return text;
}

/**
 * Renders raw Markdown into a self-contained, 100%-HTML-escaped static preview
 * document for an `<iframe sandbox="">` (scriptless opaque origin).
 */
export function buildMarkdownPreviewDoc(
  markdown: string,
  theme: "light" | "dark",
): string {
  // Normalize CR/CRLF and Unicode line/paragraph separators (U+2028/U+2029) so
  // JS `.` regexes never fail on an unsplit line containing Unicode line breaks.
  const lines = markdown.replace(/\r\n?|\u2028|\u2029/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;

  // Optional YAML frontmatter at top of file
  if (lines[0]?.trim() === "---") {
    let end = -1;
    for (let j = 1; j < lines.length; j++) {
      const l = lines[j]?.trim();
      if (l === "---" || l === "...") {
        end = j;
        break;
      }
    }
    if (end > 0) {
      const fm = lines.slice(1, end).join("\n");
      out.push(`<pre class="oa-fm"><code>${escHtml(fm)}</code></pre>`);
      i = end + 1;
    }
  }

  while (i < lines.length) {
    const prevI = i;
    const line = lines[i] ?? "";

    // Blank line
    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(line.trimStart());
    if (fence?.[1]) {
      const marker = fence[1];
      const lang = (fence[2] ?? "").trim();
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const cur = lines[i] ?? "";
        if (cur.trimStart().startsWith(marker) && cur.trim() === marker) {
          i++;
          break;
        }
        body.push(cur);
        i++;
      }
      out.push(
        `<pre class="oa-code"${lang ? ` data-lang="${escHtml(lang)}"` : ""}><code>${escHtml(body.join("\n"))}</code></pre>`,
      );
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      out.push("<hr />");
      i++;
      continue;
    }

    // ATX Heading
    const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (heading?.[1]) {
      const level = heading[1].length;
      const content = (heading[2] ?? "").replace(/\s+#+\s*$/, "");
      out.push(`<h${level}>${renderInlineMarkdown(content)}</h${level}>`);
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
        quoteLines.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
        i++;
      }
      out.push(
        `<blockquote>${quoteLines.map((q) => `<p>${renderInlineMarkdown(q)}</p>`).join("")}</blockquote>`,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""));
        i++;
      }
      out.push(
        `<ul>${items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join("")}</ul>`,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+[.)]\s+/, ""));
        i++;
      }
      out.push(
        `<ol>${items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join("")}</ol>`,
      );
      continue;
    }

    // Pipe table (header + separator row)
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(lines[i + 1] ?? "")
    ) {
      const splitRow = (row: string) =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((cell) => cell.trim());
      const headers = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").includes("|")) {
        rows.push(splitRow(lines[i] ?? ""));
        i++;
      }
      out.push(
        `<table><thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${renderInlineMarkdown(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`,
      );
      continue;
    }

    // Paragraph (collect consecutive plain lines)
    const para: string[] = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i] ?? "") &&
      !/^\s{0,3}#{1,6}\s+/.test(lines[i] ?? "") &&
      !/^\s*>\s?/.test(lines[i] ?? "") &&
      !/^\s*[-*+]\s+/.test(lines[i] ?? "") &&
      !/^\s*\d+[.)]\s+/.test(lines[i] ?? "") &&
      !/^(`{3,}|~{3,})/.test((lines[i] ?? "").trimStart())
    ) {
      para.push(lines[i] ?? "");
      i++;
    }
    if (para.length > 0) {
      out.push(`<p>${renderInlineMarkdown(para.join(" "))}</p>`);
    }
    if (i === prevI) {
      // Explicit forward-progress guard: never hang the tab on any unexpected line.
      out.push(`<p>${renderInlineMarkdown(line)}</p>`);
      i++;
    }
  }

  const isDark = theme === "dark";
  return `<!doctype html>
<html lang="en" data-theme="${isDark ? "dark" : "light"}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  :root {
    color-scheme: ${isDark ? "dark" : "light"};
    --bg: ${isDark ? "#131518" : "#eef0f3"};
    --surface: ${isDark ? "#1c1f23" : "#ffffff"};
    --surface-2: ${isDark ? "#212429" : "#f6f7f9"};
    --divider: ${isDark ? "#2c3037" : "#e0e3e8"};
    --text: ${isDark ? "#e9ebee" : "#15181c"};
    --text-2: ${isDark ? "#b7bdc6" : "#454c56"};
    --muted: ${isDark ? "#9097a1" : "#5f6670"};
    --accent: ${isDark ? "#a3b8ff" : "#1d45b8"};
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font: 14px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  article {
    max-width: 760px;
    margin: 16px auto;
    padding: 20px 22px;
    background: var(--surface);
    border: 1px solid var(--divider);
    border-radius: 8px;
    overflow-wrap: anywhere;
  }
  h1, h2, h3, h4, h5, h6 { margin: 1.1em 0 0.45em; line-height: 1.25; font-weight: 600; }
  h1:first-child, h2:first-child, p:first-child { margin-top: 0; }
  h1 { font-size: 20px; }
  h2 { font-size: 16.5px; }
  h3 { font-size: 14.5px; }
  p { margin: 0 0 0.85em; color: var(--text-2); }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  code { font: 12.5px/1.5 ui-monospace, "SF Mono", Menlo, monospace; background: var(--surface-2); padding: 1px 5px; border-radius: 4px; color: var(--text); }
  pre { margin: 0 0 1em; padding: 11px 13px; background: var(--surface-2); border: 1px solid var(--divider); border-radius: 6px; overflow-x: auto; }
  pre code { background: transparent; padding: 0; }
  pre.oa-fm { font-size: 11.5px; color: var(--muted); }
  blockquote { margin: 0 0 1em; padding: 2px 0 2px 12px; border-left: 3px solid var(--divider); color: var(--text-2); }
  blockquote p:last-child { margin-bottom: 0; }
  ul, ol { margin: 0 0 0.9em; padding-left: 1.4em; color: var(--text-2); }
  li { margin: 0.25em 0; }
  hr { border: 0; border-top: 1px solid var(--divider); margin: 16px 0; }
  table { width: 100%; border-collapse: collapse; margin: 0 0 1em; font-size: 13px; }
  th, td { border: 1px solid var(--divider); padding: 6px 9px; text-align: left; }
  th { background: var(--surface-2); font-weight: 600; }
</style>
</head>
<body><article>${out.join("\n")}</article></body>
</html>`;
}
