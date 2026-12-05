// #3313 Slice 2: Markdown to HTML for a hub site's markdown and doc pages.
// Lazy-imported by site/hub.ts so markdown-it loads only when a page renders.
// No Shiki (packages/render pulls 41 grammars): code is a plain <pre><code>.
import { isId, isSafeUrl } from "@oa/shared";
import MarkdownIt from "markdown-it";
import type StateBlock from "markdown-it/lib/rules_block/state_block.mjs";
import type StateCore from "markdown-it/lib/rules_core/state_core.mjs";

/** `::oa-embed[https://<origin>/a/<id>/full]` on a line of its own. */
const EMBED_LINE = /^::oa-embed\[([^\]\s]{1,300})\]\s*$/;
const EMBED_PATH = /^\/a\/([^/]+)\/full$/;

/**
 * The iframe src for an embed URL, or null. The origin must be one of
 * `origins` exactly and the path exactly /a/<16-char id>/full, with no query,
 * fragment or credentials: the frame is the instance's own viewer, which
 * keeps its double sandbox.
 */
export function embedSrc(
  raw: string,
  origins: readonly string[],
): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  if (!origins.includes(u.origin)) return null;
  const m = EMBED_PATH.exec(u.pathname);
  if (!m || !isId(m[1] as string)) return null;
  return `${u.origin}${u.pathname}`;
}

type RenderEnv = { base: string; origins: readonly string[] };

const ABSOLUTE = /^(?:[a-z][a-z0-9+.-]*:|\/|#|\?)/i;

/** A relative link or image path, resolved against the page's /<slug>/. */
function rebase(url: string, base: string): string {
  if (!url || ABSOLUTE.test(url)) return url;
  return base + url.replace(/^(?:\.\/)+/, "");
}

function embedRule(
  state: StateBlock,
  startLine: number,
  _endLine: number,
  silent: boolean,
): boolean {
  const start = state.bMarks[startLine] + state.tShift[startLine];
  const line = state.src.slice(start, state.eMarks[startLine]);
  const m = EMBED_LINE.exec(line);
  if (!m) return false;
  if (silent) return true;
  const token = state.push("oa_embed", "iframe", 0);
  token.content = m[1] as string;
  token.map = [startLine, startLine + 1];
  state.line = startLine + 1;
  return true;
}

function rebaseRule(state: StateCore): void {
  const { base } = state.env as RenderEnv;
  for (const block of state.tokens)
    for (const t of block.children ?? []) {
      if (t.type === "link_open") {
        const href = t.attrGet("href");
        if (href !== null) t.attrSet("href", rebase(href, base));
      } else if (t.type === "image") {
        const src = t.attrGet("src");
        if (src !== null) t.attrSet("src", rebase(src, base));
      }
    }
}

const md = new MarkdownIt({ html: false, linkify: true, typographer: false });
md.validateLink = isSafeUrl;
md.block.ruler.before("paragraph", "oa_embed", embedRule);
md.core.ruler.push("oa_rebase", rebaseRule);
md.renderer.rules.oa_embed = (tokens, idx, _opts, env: RenderEnv) => {
  const raw = tokens[idx]?.content ?? "";
  const src = embedSrc(raw, env.origins);
  // An embed that fails validation shows as its text, never as a frame.
  if (!src) return `<p>${md.utils.escapeHtml(`::oa-embed[${raw}]`)}</p>\n`;
  return `<iframe class="oa-embed" src="${md.utils.escapeHtml(src)}" loading="lazy" referrerpolicy="no-referrer" title="Embedded artifact"></iframe>\n`;
};
md.renderer.rules.fence = (tokens, idx) => {
  const t = tokens[idx];
  if (!t) return "";
  const lang = (t.info.trim().split(/\s+/)[0] ?? "").toLowerCase();
  const cls = /^[a-z0-9_+-]{1,32}$/.test(lang)
    ? ` class="language-${lang}"`
    : "";
  return `<pre><code${cls}>${md.utils.escapeHtml(t.content)}</code></pre>\n`;
};

/**
 * Markdown to HTML: raw HTML is escaped (html: false), only safe URL schemes
 * survive, relative links resolve against `/<slug>/`, and `::oa-embed` lines
 * become frames only for `origins`.
 */
export function renderMarkdown(
  text: string,
  slug: string,
  origins: readonly string[],
): string {
  const env: RenderEnv = { base: `/${slug}/`, origins };
  return md.render(text, env);
}
