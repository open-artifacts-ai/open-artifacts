import { isSafeUrl } from "@oa/shared";
import MarkdownIt from "markdown-it";
import imageRule from "markdown-it/lib/rules_inline/image.mjs";
import footnote from "markdown-it-footnote";
import taskLists from "markdown-it-task-lists";
import { COPY_BUTTON } from "./code";
import { escapeHtml, highlightSync, loadLanguages } from "./highlight";

export { isSafeUrl };

const md = new MarkdownIt({ html: false, linkify: true, typographer: false })
  .use(taskLists, { enabled: false, label: false })
  .use(footnote);
md.validateLink = isSafeUrl;

/**
 * #4263: a raster data: URL, and only this exact shape: lowercase scheme, one of
 * four raster types, `;base64,` and a padded base64 payload that matches in
 * full. Never svg+xml or text/html, whatever the case, whitespace or params.
 */
export const RASTER_DATA_URL =
  /^data:image\/(?:png|jpeg|gif|webp);base64,(?=[A-Za-z0-9+/])(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
let rasterDataImages = false;
// Only the image rule may accept a raster data: URL, and only when the page
// asked for it (oa-data-images). Links, references and autolinks keep isSafeUrl.
const imageValidate = (url: string): boolean =>
  isSafeUrl(url) || (rasterDataImages && RASTER_DATA_URL.test(url));
md.inline.ruler.at("image", (state, silent) => {
  const prev = state.md.validateLink;
  state.md.validateLink = imageValidate;
  try {
    return imageRule(state, silent);
  } finally {
    state.md.validateLink = prev;
  }
});

/** Fences above this, or past the per-document budget, render as escaped plain <pre>. */
export const FENCE_HIGHLIGHT_MAX_BYTES = 64 * 1024;
export const DOC_HIGHLIGHT_MAX_BYTES = 256 * 1024;
const utf8 = new TextEncoder();

interface Env {
  highlighted?: number;
  frontmatterEndLine?: number;
}

/**
 * Count leading YAML frontmatter lines (`---` ... `---` or `...`), matching
 * Slice 1's server-side Markdown inline-edit protection (#4143).
 */
function countFrontmatterLines(src: string): number {
  const lines = src.split(/\r\n?|\n/);
  if (lines.length < 2) return 0;
  const first = (lines[0] ?? "").startsWith("\uFEFF")
    ? (lines[0] ?? "").slice(1)
    : (lines[0] ?? "");
  if (!/^---[ \t]*$/.test(first)) return 0;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i] ?? "")) {
      return i + 1;
    }
  }
  return 0;
}

md.core.ruler.push("oa_inline_edit_locators", (state) => {
  const fmEnd = (state.env as Env | undefined)?.frontmatterEndLine ?? 0;
  let blockquoteDepth = 0;
  const listItemStack: Array<(typeof state.tokens)[number]> = [];
  let footnoteDepth = 0;
  let tableRowLine: number | null = null;

  for (const token of state.tokens) {
    if (token.type === "blockquote_open") {
      blockquoteDepth++;
      if (token.map && token.map[0] < fmEnd) {
        token.attrSet("data-oa-editable", "false");
      }
      continue;
    }
    if (token.type === "blockquote_close") {
      blockquoteDepth = Math.max(0, blockquoteDepth - 1);
      continue;
    }
    if (token.type === "footnote_block_open") {
      footnoteDepth++;
      token.attrSet("data-oa-editable", "false");
      continue;
    }
    if (token.type === "footnote_block_close") {
      footnoteDepth = Math.max(0, footnoteDepth - 1);
      continue;
    }
    if (token.type === "tr_open") {
      tableRowLine =
        token.map && token.map[0] >= fmEnd && token.map[1] - token.map[0] === 1
          ? token.map[0] + 1
          : null;
      continue;
    }
    if (token.type === "tr_close") {
      tableRowLine = null;
      continue;
    }
    if (token.type === "list_item_open") {
      listItemStack.push(token);
      if (token.map && token.map[0] < fmEnd) {
        token.attrSet("data-oa-editable", "false");
      } else if (
        footnoteDepth === 0 &&
        token.map &&
        token.map[1] - token.map[0] === 1
      ) {
        token.attrSet("data-oa-md-line", String(token.map[0] + 1));
        token.attrSet("data-oa-md-kind", "list_item");
      }
      continue;
    }
    if (token.type === "list_item_close") {
      listItemStack.pop();
      continue;
    }
    if (token.type === "heading_open") {
      if (token.map && token.map[0] < fmEnd) {
        token.attrSet("data-oa-editable", "false");
      } else if (
        footnoteDepth === 0 &&
        token.map &&
        token.map[1] - token.map[0] === 1
      ) {
        token.attrSet("data-oa-md-line", String(token.map[0] + 1));
        token.attrSet("data-oa-md-kind", "heading");
      }
      continue;
    }
    if (token.type === "paragraph_open") {
      if (token.map && token.map[0] < fmEnd) {
        token.attrSet("data-oa-editable", "false");
      } else if (
        footnoteDepth === 0 &&
        token.map &&
        token.map[1] - token.map[0] === 1
      ) {
        if (token.hidden) {
          // Tight list item: markdown-it hides <p>, so annotate the enclosing <li>.
          const li = listItemStack[listItemStack.length - 1];
          if (li && !li.attrGet("data-oa-md-line")) {
            li.attrSet("data-oa-md-line", String(token.map[0] + 1));
            li.attrSet("data-oa-md-kind", "list_item");
          }
        } else {
          token.attrSet("data-oa-md-line", String(token.map[0] + 1));
          token.attrSet(
            "data-oa-md-kind",
            blockquoteDepth > 0
              ? "blockquote"
              : listItemStack.length > 0
                ? "list_item"
                : "paragraph",
          );
        }
      }
      continue;
    }
    if (
      (token.type === "th_open" || token.type === "td_open") &&
      footnoteDepth === 0 &&
      tableRowLine !== null
    ) {
      token.attrSet("data-oa-md-line", String(tableRowLine));
      token.attrSet("data-oa-md-kind", "table_cell");
    }
  }
});

md.renderer.rules.fence = (tokens, idx, _options, env: Env) => {
  const token = tokens[idx];
  if (!token) return "";
  const lang = (token.info.trim().split(/\s+/)[0] ?? "").toLowerCase();
  if (lang === "mermaid")
    return `<pre class="mermaid">${escapeHtml(token.content)}</pre>\n`;
  const langAttr = lang ? ` data-lang="${escapeHtml(lang)}"` : "";
  const bytes = utf8.encode(token.content).length;
  const used = env.highlighted ?? 0;
  let body: string;
  if (
    bytes > FENCE_HIGHLIGHT_MAX_BYTES ||
    used + bytes > DOC_HIGHLIGHT_MAX_BYTES
  )
    body = `<pre><code>${escapeHtml(token.content)}</code></pre>`;
  else {
    env.highlighted = used + bytes;
    body = highlightSync(token.content, lang);
  }
  return `<div class="oa-codeblock"${langAttr} data-oa-editable="false">${body}${COPY_BUTTON}</div>\n`;
};

const defaultLinkOpen =
  md.renderer.rules.link_open ??
  ((tokens, idx, options, _env, self) =>
    self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const href = token?.attrGet("href") ?? "";
  if (token && /^(https?:)?\/\//i.test(href)) {
    token.attrSet("target", "_blank");
    token.attrSet("rel", "noopener noreferrer");
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

/** Languages used by fenced code blocks in `src`. */
export function fenceLanguages(src: string): string[] {
  const langs = new Set<string>();
  for (const t of md.parse(src, {}))
    if (t.type === "fence") {
      const lang = t.info.trim().split(/\s+/)[0];
      if (lang && lang !== "mermaid") langs.add(lang);
    }
  return [...langs];
}

/** Load shiki and the fence grammars so renderMarkdown can highlight synchronously. */
export async function prepareMarkdown(src: string): Promise<void> {
  await loadLanguages(fenceLanguages(src));
}

/**
 * Markdown to .oa-doc HTML. Raw HTML is escaped and unsafe URLs are dropped.
 * Fences are highlighted when prepareMarkdown has loaded their grammar.
 */
export function renderMarkdown(
  src: string,
  opts: { rasterDataImages?: boolean } = {},
): string {
  const env: Env = { frontmatterEndLine: countFrontmatterLines(src) };
  rasterDataImages = opts.rasterDataImages === true;
  try {
    return `<article class="oa-doc">${md.render(src, env)}</article>`;
  } finally {
    rasterDataImages = false;
  }
}

/**
 * A Markdown entry in a subdirectory (docs/readme.md) is shown from the bundle
 * root, so its relative image paths (![a](img.png)) would resolve against the
 * root. Point each at the entry's own directory instead. Absolute, scheme,
 * protocol-relative and fragment URLs are left alone.
 */
export function resolveRelativeImages(
  root: ParentNode,
  entryUrl: string,
): void {
  for (const img of root.querySelectorAll("img[src]")) {
    const src = img.getAttribute("src") ?? "";
    if (src === "" || /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(src)) continue;
    img.setAttribute("src", new URL(src, entryUrl).href);
  }
}
