import { isDangerousUrl } from "./dom-sanitizer.ts";

export interface SelectionTemplateInput {
  selectionText: string;
  pageTitle?: string;
  sourceUrl?: string;
  capturedAt?: string;
}

/**
 * Escapes HTML special characters to prevent XSS in text nodes and attributes.
 */
export function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Returns a safe http(s) URL string for href attribution, or null if unsafe/invalid.
 */
export function safeSourceHref(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || isDangerousUrl(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Wraps a selected text snippet in Open Artifacts' clean light/dark HTML
 * template with escaped content and source URL attribution.
 */
export function renderSelectionHtml(input: SelectionTemplateInput): string {
  const title = (input.pageTitle ?? "").trim() || "Captured Selection";
  const escapedTitle = escapeHtml(title);
  const safeHref = safeSourceHref(input.sourceUrl);
  const escapedDisplayUrl = input.sourceUrl ? escapeHtml(input.sourceUrl) : "";
  const timestamp = input.capturedAt ?? new Date().toISOString();
  const escapedTimestamp = escapeHtml(timestamp);

  const paragraphs = input.selectionText
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${escapeHtml(block).replaceAll("\n", "<br>")}</p>`)
    .join("\n      ");

  const bodyContent = paragraphs || `<p>${escapeHtml(input.selectionText)}</p>`;

  const sourceLine = safeHref
    ? `<a href="${escapeHtml(safeHref)}" rel="noopener noreferrer" target="_blank">${escapedDisplayUrl}</a>`
    : escapedDisplayUrl
      ? `<span>${escapedDisplayUrl}</span>`
      : "<span>Unknown source</span>";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${escapedTitle}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --surface: #f7f7f8;
      --fg: #141417;
      --muted: #62626c;
      --border: #e5e5ea;
      --accent: #2563eb;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111114;
        --surface: #1a1a1f;
        --fg: #f3f3f6;
        --muted: #9b9ba8;
        --border: #2a2a33;
        --accent: #60a5fa;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 2.5rem 1.25rem;
      background: var(--bg);
      color: var(--fg);
      font: 16px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    main {
      max-width: 720px;
      margin: 0 auto;
    }
    header {
      margin-bottom: 1.5rem;
      padding-bottom: 1rem;
      border-bottom: 1px solid var(--border);
    }
    h1 {
      margin: 0 0 0.5rem;
      font-size: 1.35rem;
      line-height: 1.3;
      letter-spacing: -0.01em;
    }
    .meta {
      font-size: 0.85rem;
      color: var(--muted);
      word-break: break-all;
    }
    .meta a {
      color: var(--accent);
      text-decoration: none;
    }
    .meta a:hover {
      text-decoration: underline;
    }
    blockquote {
      margin: 0;
      padding: 1.25rem 1.5rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-left: 3px solid var(--accent);
      border-radius: 8px;
    }
    blockquote p:first-child { margin-top: 0; }
    blockquote p:last-child { margin-bottom: 0; }
    footer {
      margin-top: 1.5rem;
      font-size: 0.8rem;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>${escapedTitle}</h1>
      <div class="meta">Source: ${sourceLine}</div>
    </header>
    <blockquote>
      ${bodyContent}
    </blockquote>
    <footer>Captured with Open Artifacts on ${escapedTimestamp}</footer>
  </main>
</body>
</html>
`;
}
