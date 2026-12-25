import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const GET_STARTED_MD = fileURLToPath(
  new URL(
    "../../../apps/landing/src/content/docs/get-started.md",
    import.meta.url,
  ),
);

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderInline(text: string): string {
  // Tokenize links, bold, and inline code without letting raw HTML through.
  const pattern = /\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g;
  let out = "";
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    out += escapeHtml(text.slice(last, index));
    if (match[1] !== undefined && match[2] !== undefined) {
      const href = /^(?:\/(?!\/)|https?:\/\/|#)/.test(match[2])
        ? match[2]
        : "#";
      out += `<a href="${escapeHtml(href)}">${escapeHtml(match[1])}</a>`;
    } else if (match[3] !== undefined) {
      out += `<strong>${escapeHtml(match[3])}</strong>`;
    } else if (match[4] !== undefined) {
      out += `<code>${escapeHtml(match[4])}</code>`;
    }
    last = index + match[0].length;
  }
  return out + escapeHtml(text.slice(last));
}

export function renderGuideHtml(markdown: string): string {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const frontmatter = fmMatch?.[1] ?? "";
  const body = fmMatch ? markdown.slice(fmMatch[0].length) : markdown;
  const field = (name: string) =>
    frontmatter.match(new RegExp(`^${name}:\\s*(.+)$`, "m"))?.[1]?.trim() ?? "";
  const title = field("title") || "Get started";
  const description = field("description");

  const blocks = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim()
    .split(/\r?\n\s*\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean);

  const htmlBlocks = blocks.map((block) => {
    if (block.startsWith("## ")) {
      return `<h2>${renderInline(block.slice(3).trim())}</h2>`;
    }
    if (block.startsWith("### ")) {
      return `<h3>${renderInline(block.slice(4).trim())}</h3>`;
    }
    if (block.startsWith("> ")) {
      const quote = block
        .split(/\r?\n/)
        .map((line) => line.replace(/^>\s?/, ""))
        .join(" ");
      return `<blockquote><p>${renderInline(quote)}</p></blockquote>`;
    }
    return `<p>${renderInline(block.replace(/\r?\n/g, " "))}</p>`;
  });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} | Open Artifacts docs</title>
<style>
  :root {
    --bg: #ffffff;
    --surface: #f7f7f5;
    --ink: #14161a;
    --muted: #5a606c;
    --border: #e4e5e9;
    --accent: #1d4ed8;
    --quote-bg: #f4f6fb;
    --quote-bar: #2563eb;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111317;
      --surface: #181b21;
      --ink: #f3f5f8;
      --muted: #a3aab8;
      --border: #2a2f3a;
      --accent: #7aa2ff;
      --quote-bg: #171d2b;
      --quote-bar: #608dff;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font: 400 17px/1.6 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  header {
    border-bottom: 1px solid var(--border);
    background: var(--surface);
    padding: 14px 32px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 14px;
    font-weight: 600;
  }
  header span { color: var(--muted); font-weight: 500; }
  main {
    max-width: 760px;
    margin: 40px auto 72px;
    padding: 0 32px;
  }
  h1 {
    margin: 0 0 12px;
    font-size: 38px;
    line-height: 1.15;
    letter-spacing: -0.025em;
  }
  .lede {
    margin: 0 0 32px;
    font-size: 19px;
    color: var(--muted);
  }
  h2 {
    margin: 32px 0 10px;
    font-size: 22px;
    line-height: 1.25;
    letter-spacing: -0.015em;
  }
  p { margin: 0 0 14px; }
  a {
    color: var(--accent);
    font-weight: 500;
    text-underline-offset: 3px;
  }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.9em;
    background: var(--surface);
    border: 1px solid var(--border);
    padding: 1px 6px;
    border-radius: 5px;
  }
  blockquote {
    margin: 18px 0 22px;
    padding: 16px 20px;
    background: var(--quote-bg);
    border-left: 3px solid var(--quote-bar);
    border-radius: 0 10px 10px 0;
  }
  blockquote p {
    margin: 0;
    font-size: 18px;
    font-weight: 500;
  }
</style>
</head>
<body>
<header>
  <div>Open Artifacts <span>/ Docs</span></div>
  <span>Getting started</span>
</header>
<main>
  <article class="prose">
    <h1>${escapeHtml(title)}</h1>
    ${description ? `<p class="lede">${escapeHtml(description)}</p>` : ""}
    ${htmlBlocks.join("\n    ")}
  </article>
</main>
</body>
</html>`;
}

export function renderGetStartedGuide(): string {
  return renderGuideHtml(readFileSync(GET_STARTED_MD, "utf8"));
}
