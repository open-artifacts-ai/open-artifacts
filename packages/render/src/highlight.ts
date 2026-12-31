import type { HighlighterCore, LanguageRegistration } from "shiki/core";
import { createHighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { shikiThemes } from "./shiki-themes";

type Loader = () => Promise<{ default: LanguageRegistration[] }>;

/** Each grammar is its own lazy chunk; nothing loads until a block needs it. */
const LOADERS: Record<string, Loader> = {
  c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"),
  csharp: () => import("@shikijs/langs/csharp"),
  css: () => import("@shikijs/langs/css"),
  dart: () => import("@shikijs/langs/dart"),
  diff: () => import("@shikijs/langs/diff"),
  dockerfile: () => import("@shikijs/langs/dockerfile"),
  elixir: () => import("@shikijs/langs/elixir"),
  go: () => import("@shikijs/langs/go"),
  graphql: () => import("@shikijs/langs/graphql"),
  hcl: () => import("@shikijs/langs/hcl"),
  html: () => import("@shikijs/langs/html"),
  ini: () => import("@shikijs/langs/ini"),
  java: () => import("@shikijs/langs/java"),
  javascript: () => import("@shikijs/langs/javascript"),
  json: () => import("@shikijs/langs/json"),
  jsonc: () => import("@shikijs/langs/jsonc"),
  jsx: () => import("@shikijs/langs/jsx"),
  kotlin: () => import("@shikijs/langs/kotlin"),
  lua: () => import("@shikijs/langs/lua"),
  makefile: () => import("@shikijs/langs/makefile"),
  markdown: () => import("@shikijs/langs/markdown"),
  mdx: () => import("@shikijs/langs/mdx"),
  php: () => import("@shikijs/langs/php"),
  python: () => import("@shikijs/langs/python"),
  r: () => import("@shikijs/langs/r"),
  ruby: () => import("@shikijs/langs/ruby"),
  rust: () => import("@shikijs/langs/rust"),
  scss: () => import("@shikijs/langs/scss"),
  shellscript: () => import("@shikijs/langs/shellscript"),
  shellsession: () => import("@shikijs/langs/shellsession"),
  sql: () => import("@shikijs/langs/sql"),
  svelte: () => import("@shikijs/langs/svelte"),
  swift: () => import("@shikijs/langs/swift"),
  toml: () => import("@shikijs/langs/toml"),
  tsx: () => import("@shikijs/langs/tsx"),
  typescript: () => import("@shikijs/langs/typescript"),
  vue: () => import("@shikijs/langs/vue"),
  xml: () => import("@shikijs/langs/xml"),
  yaml: () => import("@shikijs/langs/yaml"),
  zig: () => import("@shikijs/langs/zig"),
};

const ALIASES: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  node: "javascript",
  py: "python",
  python3: "python",
  golang: "go",
  rs: "rust",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  shell: "shellscript",
  console: "shellsession",
  yml: "yaml",
  md: "markdown",
  rb: "ruby",
  kt: "kotlin",
  kts: "kotlin",
  cs: "csharp",
  "c#": "csharp",
  "c++": "cpp",
  h: "c",
  hpp: "cpp",
  cc: "cpp",
  gql: "graphql",
  docker: "dockerfile",
  make: "makefile",
  mk: "makefile",
  tf: "hcl",
  terraform: "hcl",
  ex: "elixir",
  exs: "elixir",
  svg: "xml",
  htm: "html",
  patch: "diff",
  toml: "toml",
};

/** Canonical grammar id for a fence/file language, or null when unsupported. */
export function resolveLang(lang: string): string | null {
  const l = lang.trim().toLowerCase();
  const id = Object.hasOwn(ALIASES, l) ? (ALIASES[l] as string) : l;
  return Object.hasOwn(LOADERS, id) ? id : null;
}

const DISPLAY: Record<string, string> = {
  c: "C",
  cpp: "C++",
  csharp: "C#",
  css: "CSS",
  graphql: "GraphQL",
  hcl: "HCL",
  html: "HTML",
  ini: "INI",
  javascript: "JavaScript",
  json: "JSON",
  jsonc: "JSONC",
  jsx: "JSX",
  mdx: "MDX",
  php: "PHP",
  scss: "SCSS",
  shellscript: "Shell",
  shellsession: "Shell",
  sql: "SQL",
  toml: "TOML",
  tsx: "TSX",
  typescript: "TypeScript",
  xml: "XML",
  yaml: "YAML",
};

export function displayLang(lang: string): string {
  const id = resolveLang(lang);
  if (!id) return lang ? lang : "Text";
  return Object.hasOwn(DISPLAY, id)
    ? (DISPLAY[id] as string)
    : id.charAt(0).toUpperCase() + id.slice(1);
}

let highlighter: HighlighterCore | null = null;
let creating: Promise<HighlighterCore> | null = null;
const loading = new Map<string, Promise<void>>();

async function getHighlighter(): Promise<HighlighterCore> {
  creating ??= createHighlighterCore({
    themes: [shikiThemes.light, shikiThemes.dark],
    langs: [],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  }).then((h) => {
    highlighter = h;
    return h;
  });
  return creating;
}

/** Load the highlighter and the given languages; unknown names are skipped. */
export async function loadLanguages(langs: Iterable<string>): Promise<void> {
  const h = await getHighlighter();
  const ids = new Set<string>();
  for (const l of langs) {
    const id = resolveLang(l);
    if (id) ids.add(id);
  }
  await Promise.all(
    [...ids].map((id) => {
      let p = loading.get(id);
      if (!p) {
        const loader = LOADERS[id] as Loader;
        p = loader()
          .then((m) => h.loadLanguage(...m.default))
          .catch((err) => {
            loading.delete(id);
            throw err;
          });
        loading.set(id, p);
      }
      return p.catch(() => undefined);
    }),
  );
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Unhighlighted fallback with the same .line structure as shiki. */
export function plainHtml(src: string): string {
  const lines = src.replace(/\n$/, "").split("\n");
  const body = lines
    .map((l) => `<span class="line">${escapeHtml(l)}</span>`)
    .join("\n");
  return `<pre class="shiki" tabindex="0"><code>${body}</code></pre>`;
}

/** Whether Shiki has finished loading the grammar for `lang`. */
export function isLanguageLoaded(lang: string): boolean {
  const id = resolveLang(lang);
  return Boolean(
    highlighter && id && highlighter.getLoadedLanguages().includes(id),
  );
}

/** A token span within a code string, mapped to a CSS token class. */
export interface HighlightSpan {
  from: number;
  to: number;
  cls: string;
}

/**
 * Exact 1-to-1 map from oa-light hex colors (`shiki-themes.ts`) to CSS token
 * classes whose custom properties switch instantaneously between light & dark.
 */
const LIGHT_COLOR_TO_CLASS: Record<string, string> = {
  "#5f6670": "tok-c",
  "#454c56": "tok-p",
  "#1d45b8": "tok-k",
  "#157a3a": "tok-s",
  "#8a5a00": "tok-n",
  "#6a3fa5": "tok-f",
  "#0e6b73": "tok-t",
  "#b02a1a": "tok-tag",
};

/**
 * Synchronously tokenize `src` into relative offset spans when `lang`'s grammar
 * is loaded; returns `null` if the grammar is not loaded yet or unsupported.
 */
export function tokenizeSync(
  src: string,
  lang: string,
): HighlightSpan[] | null {
  const id = resolveLang(lang);
  if (!highlighter || !id || !highlighter.getLoadedLanguages().includes(id)) {
    return null;
  }
  if (!src) return [];
  try {
    const { tokens } = highlighter.codeToTokens(src, {
      lang: id,
      tokenizeMaxLineLength: 1000,
      theme: shikiThemes.light.name as string,
    });
    const spans: HighlightSpan[] = [];
    for (const line of tokens) {
      for (const t of line) {
        const len = t.content.length;
        if (len === 0) continue;
        const from = t.offset;
        const to = from + len;
        if (from < 0 || to > src.length) continue;
        const colorKey = t.color ? t.color.toLowerCase() : "";
        const base =
          colorKey && Object.hasOwn(LIGHT_COLOR_TO_CLASS, colorKey)
            ? LIGHT_COLOR_TO_CLASS[colorKey]
            : undefined;
        const style = t.fontStyle ?? 0;
        const parts: string[] = [];
        if (base) parts.push(base);
        if (style & 1 && base !== "tok-c") parts.push("tok-i");
        if (style & 2) parts.push("tok-b");
        if (parts.length === 0) continue;
        const cls = parts.join(" ");
        const prev = spans[spans.length - 1];
        if (prev && prev.to === from && prev.cls === cls) {
          prev.to = to;
        } else {
          spans.push({ from, to, cls });
        }
      }
    }
    return spans;
  } catch {
    return [];
  }
}

/** Synchronous highlight: uses shiki when the grammar is already loaded, else plainHtml. */
export function highlightSync(src: string, lang: string): string {
  const id = resolveLang(lang);
  const code = src.replace(/\n$/, "");
  if (!highlighter || !id || !highlighter.getLoadedLanguages().includes(id))
    return plainHtml(code);
  try {
    return highlighter.codeToHtml(code, {
      lang: id,
      // Long lines are quadratic in the tokenizer; past this they stay plain.
      tokenizeMaxLineLength: 1000,
      themes: {
        light: shikiThemes.light.name as string,
        dark: shikiThemes.dark.name as string,
      },
    });
  } catch {
    return plainHtml(code);
  }
}
