// Release gate: fail if the built landing site still contains TODO fallbacks
// or unrendered {{ placeholders }}, or if a page doesn't declare UTF-8 first
// in <head> (the hero's glyphs turn to mojibake otherwise), or if the home
// page's "Sign up" buttons are missing or do not go to the hosted
// sign-up URL, or if a v10 landing dist is missing /pricing or /download.
// Usage: node check-landing-dist.ts [distDir] [--probe-signup] [--require-downloads]
// --probe-signup is a separate mode (release only): it requests the sign-up URL
// found in the built home page (not the env), follows redirects, and exits 1
// with an error annotation unless the final answer is 2xx, so the landing is
// not deployed while sign-ups are closed.
// --require-downloads fails unless download/index.html has at least one live
// https://downloads.open-artifacts.com/desktop/ installer download link
// (offline / pre-release builds omit this flag).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DESKTOP_DOWNLOADS_PREFIX,
  desktopTagVersion,
  installers,
  parseDesktopAssetDownloadUrl,
} from "../../packages/shared/dist/desktop-release.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const TEXT_EXT = new Set([
  ".html",
  ".txt",
  ".md",
  ".json",
  ".xml",
  ".js",
  ".mjs",
  ".css",
]);
const TOKENS = ["TODO", "{{", "OA-UNRELEASED"];
const SIGNUP_LABEL = "Sign up";
const NO_SIGNUP =
  'Sign up link without a sign-up URL (set HOSTED_SIGNUP_URL for the landing build; its href is "#pricing" or missing)';
const NO_BUTTONS =
  'no "Sign up" link on the home page (the sign-up buttons are gone)';
const LOGIN_LABEL = "Log in";
const NO_LOGIN_URL =
  "Log in link that does not point at the sign-up URL (it must be the same HOSTED_SIGNUP_URL as the Sign up buttons)";
const NO_LOGIN =
  'no "Log in" link in the home page header (it goes to the sign-up URL)';
const CHARSET = /<head[^>]*>\s*<meta charset="utf-8"\s*\/?>/i;
const MAX_LINES = 20;

// Case-sensitive WHATWG HTML5 named character references relevant to URLs and markup.
const NAMED_ENTITIES: Record<string, string> = {
  AMP: "&",
  GT: ">",
  LT: "<",
  NewLine: "\n",
  QUOT: '"',
  Tab: "\t",
  amp: "&",
  apos: "'",
  bsol: "\\",
  colon: ":",
  gt: ">",
  lt: "<",
  nbsp: "\u00a0",
  num: "#",
  percnt: "%",
  period: ".",
  quest: "?",
  quot: '"',
  sol: "/",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(?:#[xX]([0-9a-fA-F]+);?|#(\d+);?|([a-zA-Z][a-zA-Z0-9]*);)/g,
    (
      match,
      hex: string | undefined,
      dec: string | undefined,
      named: string | undefined,
    ) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      }
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      }
      if (named !== undefined && Object.hasOwn(NAMED_ENTITIES, named)) {
        return NAMED_ENTITIES[named] ?? match;
      }
      return match;
    },
  );
}

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

/**
 * Scans HTML for `<a ...>` start tags using a linear attribute tokenizer that
 * respects comments, `<script>`/`<style>` raw text elements, single/double
 * quotes, and exact attribute name boundaries (so `data-href` never matches
 * `href`). Attribute values are entity-decoded.
 */
function scanAnchorStartTags(html: string): {
  index: number;
  endIndex: number;
  attrs: Map<string, string>;
}[] {
  const out: {
    index: number;
    endIndex: number;
    attrs: Map<string, string>;
  }[] = [];
  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    i = lt;

    // Skip HTML comments <!-- ... -->
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // Read tag name (only care about start tags)
    let j = i + 1;
    if (j >= len || !/[a-zA-Z]/.test(html[j] ?? "")) {
      i++;
      continue;
    }
    const nameStart = j;
    while (j < len && /[a-zA-Z0-9:-]/.test(html[j] ?? "")) j++;
    const tagName = html.slice(nameStart, j).toLowerCase();
    const afterName = html[j];
    if (
      afterName !== undefined &&
      afterName !== ">" &&
      afterName !== "/" &&
      !isAsciiWhitespace(afterName)
    ) {
      i = j;
      continue;
    }

    // Parse attributes up to the closing '>' (outside quotes)
    const attrs = new Map<string, string>();
    let k = j;
    while (k < len) {
      while (k < len && (isAsciiWhitespace(html[k]) || html[k] === "/")) k++;
      if (k >= len) break;
      if (html[k] === ">") {
        k++;
        break;
      }
      const attrStart = k;
      while (
        k < len &&
        !isAsciiWhitespace(html[k]) &&
        html[k] !== "=" &&
        html[k] !== ">" &&
        html[k] !== "/"
      ) {
        k++;
      }
      const attrName = html.slice(attrStart, k).toLowerCase();
      while (k < len && isAsciiWhitespace(html[k])) k++;
      let value = "";
      if (html[k] === "=") {
        k++;
        while (k < len && isAsciiWhitespace(html[k])) k++;
        const quote = html[k];
        if (quote === '"' || quote === "'") {
          k++;
          const valStart = k;
          const close = html.indexOf(quote, k);
          if (close === -1) {
            value = html.slice(valStart);
            k = len;
          } else {
            value = html.slice(valStart, close);
            k = close + 1;
          }
        } else {
          const valStart = k;
          while (k < len && !isAsciiWhitespace(html[k]) && html[k] !== ">") k++;
          value = html.slice(valStart, k);
        }
      }
      if (attrName && !attrs.has(attrName)) {
        attrs.set(attrName, decodeHtmlEntities(value));
      }
    }

    if (tagName === "a") {
      out.push({ index: i, endIndex: k, attrs });
    } else if (tagName === "script" || tagName === "style") {
      const closeRe = new RegExp(`</${tagName}\\s*>`, "gi");
      closeRe.lastIndex = k;
      const closeMatch = closeRe.exec(html);
      i = closeMatch ? closeMatch.index + closeMatch[0].length : len;
      continue;
    }
    i = k;
  }

  return out;
}

function hasClassToken(classAttr: string | undefined, token: string): boolean {
  if (!classAttr) return false;
  return classAttr.split(/[ \t\n\r\f]+/).includes(token);
}

function isLiveDesktopDownloadUrl(href: string | undefined): href is string {
  if (typeof href !== "string") return false;
  const parsed = parseDesktopAssetDownloadUrl(href);
  if (!parsed || parsed.prefix !== DESKTOP_DOWNLOADS_PREFIX) return false;
  const version = desktopTagVersion(parsed.tag);
  if (!version) return false;
  return installers.some(
    (item) => parsed.filename === `Open-Artifacts-${version}-${item.suffix}`,
  );
}

function* walk(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

// The refreshed home has two browser entry points (hero and close) and a
// Get started link in its top nav. The sticky bar also jumps to the close.
const refreshed = (body: string) =>
  /<html\b[^>]* data-landing="v10"/.test(body);
const browserLabel = "Open in your browser";

/** Links whose visible text is `label`, even with inner tags. */
function linksLabelled(body: string, label: string) {
  const out: { index: number; href: string | undefined }[] = [];
  for (const tag of scanAnchorStartTags(body)) {
    const close = body.indexOf("</a>", tag.endIndex);
    if (close === -1) continue;
    const text = decodeHtmlEntities(body.slice(tag.endIndex, close))
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (text !== label) continue;
    const rawHref = tag.attrs.get("href");
    out.push({
      index: tag.index,
      href: rawHref !== undefined ? rawHref.trim() : undefined,
    });
  }
  return out;
}

/** Anchor download buttons rendered on download/index.html. */
function downloadButtons(body: string) {
  const out: { index: number; href: string | undefined }[] = [];
  for (const tag of scanAnchorStartTags(body)) {
    if (!hasClassToken(tag.attrs.get("class"), "dl-button")) continue;
    out.push({
      index: tag.index,
      href: tag.attrs.get("href"),
    });
  }
  return out;
}

/** Live R2 installer download URLs found in the built download page. */
export function downloadLinksInDist(dist: string): string[] {
  const file = join(dist, "download/index.html");
  if (!existsSync(file)) return [];
  const body = readFileSync(file, "utf8");
  return downloadButtons(body)
    .map((l) => l.href)
    .filter(isLiveDesktopDownloadUrl);
}

export function scan(
  dist: string,
  options: { requireDownloads?: boolean } = {},
): { file: string; line: number; token: string }[] {
  const hits: { file: string; line: number; token: string }[] = [];
  for (const file of walk(dist)) {
    if (!TEXT_EXT.has(extname(file).toLowerCase())) continue;
    const buf = readFileSync(file);
    if (buf.includes(0)) continue; // binary
    const body = buf.toString("utf8");
    if (extname(file).toLowerCase() === ".html" && !CHARSET.test(body))
      hits.push({ file, line: 1, token: "missing charset" });
    body.split("\n").forEach((text, i) => {
      for (const token of TOKENS)
        if (text.includes(token)) hits.push({ file, line: i + 1, token });
    });
    // Every "Sign up" button must go to the hosted sign-up URL, which
    // the build gets from HOSTED_SIGNUP_URL. Without it the link falls back to
    // the pricing table. The home page must have them at all.
    if (extname(file).toLowerCase() === ".html") {
      const v10 = file === join(dist, "index.html") && refreshed(body);
      const links = linksLabelled(body, v10 ? browserLabel : SIGNUP_LABEL);
      const lineOf = (index: number) => body.slice(0, index).split("\n").length;
      const dead = (href: string | undefined) =>
        !href || href === "#pricing" || href === "#";
      for (const l of links)
        if (dead(l.href))
          hits.push({ file, line: lineOf(l.index), token: NO_SIGNUP });
      if (file === join(dist, "download/index.html")) {
        for (const l of downloadButtons(body))
          if (!isLiveDesktopDownloadUrl(l.href))
            hits.push({
              file,
              line: lineOf(l.index),
              token: `download link without a live ${DESKTOP_DOWNLOADS_PREFIX} URL`,
            });
      }
      if (file === join(dist, "pricing/index.html")) {
        const expectedSignup = signupUrlInDist(dist);
        const signups = linksLabelled(body, SIGNUP_LABEL);
        const starts = linksLabelled(body, "Get started").filter(
          (l) => l.href !== "#get",
        );
        const browsers = linksLabelled(body, browserLabel);
        const pricingUrl = expectedSignup ?? signups[0]?.href;
        if (
          !pricingUrl?.startsWith("https://") ||
          signups.length === 0 ||
          starts.length === 0 ||
          browsers.length === 0 ||
          !signups.every((l) => l.href === pricingUrl) ||
          !starts.every((l) => l.href === pricingUrl) ||
          !browsers.every((l) => l.href === pricingUrl)
        ) {
          hits.push({
            file,
            line: 1,
            token:
              "pricing/index.html Sign up, Get started, and Open in your browser links must point to the same live https:// hosted sign-up URL",
          });
        }
      }
      if (file === join(dist, "index.html")) {
        if (v10) {
          const url = links[0]?.href;
          const starts = linksLabelled(body, "Get started").filter(
            (l) => l.href !== "#get",
          );
          if (
            links.length !== 2 ||
            !url?.startsWith("https://") ||
            links[1]?.href !== url ||
            starts.length !== 1 ||
            starts[0]?.href !== url
          )
            hits.push({
              file,
              line: 1,
              token:
                "Get started and both browser links must point to the same hosted sign-up URL",
            });
          const pricingPage = join(dist, "pricing/index.html");
          if (!existsSync(pricingPage))
            hits.push({
              file: pricingPage,
              line: 1,
              token: "missing pricing/index.html in v10 landing dist",
            });
          const downloadPage = join(dist, "download/index.html");
          if (!existsSync(downloadPage))
            hits.push({
              file: downloadPage,
              line: 1,
              token: "missing download/index.html in v10 landing dist",
            });
          continue;
        }
        if (links.length === 0) hits.push({ file, line: 1, token: NO_BUTTONS });
        // The header's "Log in" goes to the same sign-up URL, and is there
        // whenever the buttons have one.
        const logins = linksLabelled(body, LOGIN_LABEL);
        const url = links.find((l) => !dead(l.href))?.href;
        for (const l of logins)
          if (dead(l.href) || (url && l.href !== url))
            hits.push({ file, line: lineOf(l.index), token: NO_LOGIN_URL });
        if (url && logins.length === 0)
          hits.push({ file, line: 1, token: NO_LOGIN });
      }
    }
  }
  if (options.requireDownloads && downloadLinksInDist(dist).length === 0) {
    hits.push({
      file: join(dist, "download/index.html"),
      line: 1,
      token: "no live desktop download links in download/index.html",
    });
  }
  return hits;
}

/** The sign-up URL the built home page links to (first live Sign up). */
export function signupUrlInDist(dist: string): string | undefined {
  const file = join(dist, "index.html");
  if (!existsSync(file)) return undefined;
  const body = readFileSync(file, "utf8");
  return linksLabelled(
    body,
    refreshed(body) ? browserLabel : SIGNUP_LABEL,
  ).find((l) => l.href && l.href !== "#pricing" && l.href !== "#")?.href;
}

/**
 * Is the sign-up URL live? It must end on a 2xx after redirects. `detail` says
 * why not, as "sign-up URL <url> answers <status>". `fetchFn` is injectable.
 */
export async function probeSignup(
  url: string | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<{ live: true } | { live: false; detail: string }> {
  const u = url?.trim();
  if (!u)
    return {
      live: false,
      detail:
        "no sign-up URL was found in the built home page, so there is nothing to probe",
    };
  try {
    // Follow redirects: what counts is where a visitor ends up, and that
    // final page must answer 2xx.
    const res = await fetchFn(u, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status >= 200 && res.status < 300) return { live: true };
    return { live: false, detail: `sign-up URL ${u} answers ${res.status}` };
  } catch (e) {
    return {
      live: false,
      detail: `sign-up URL ${u} could not be reached (${e instanceof Error ? e.message : String(e)})`,
    };
  }
}

/**
 * Probe mode: exit 1 with an error annotation unless the sign-up URL is live,
 * so the landing job fails red (and so does not deploy) while sign-ups are
 * closed. The release itself is unaffected: the hosted deploys do not wait on
 * the landing job.
 */
export async function probeMain(
  dist: string,
  fetchFn: typeof fetch = fetch,
): Promise<number> {
  // The URL probed is the one the built page actually links to, not the env.
  const r = await probeSignup(signupUrlInDist(dist), fetchFn);
  if (r.live) {
    console.log("ok: the sign-up URL is live");
    return 0;
  }
  console.log(`::error::Landing not deployed: ${r.detail}`);
  return 1;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const probe = args.includes("--probe-signup");
  const requireDownloads = args.includes("--require-downloads");
  const dist = resolve(
    args.find((a) => !a.startsWith("--")) ?? join(root, "apps/landing/dist"),
  );
  if (!existsSync(dist) || !statSync(dist).isDirectory()) {
    console.error(`::error::landing dist not found: ${dist}`);
    return 2;
  }
  if (probe) return probeMain(dist);
  const hits = scan(dist, { requireDownloads });
  if (hits.length === 0) {
    if (
      !requireDownloads &&
      existsSync(join(dist, "download/index.html")) &&
      downloadLinksInDist(dist).length === 0
    ) {
      console.log(
        "::warning::download/index.html has no live desktop download links (pass --require-downloads to require them)",
      );
    }
    console.log("ok: landing dist clean");
    return 0;
  }
  for (const h of hits.slice(0, MAX_LINES))
    console.log(
      `::error file=${h.file}::landing not release-ready: found "${h.token}" in ${h.file}:${h.line}`,
    );
  if (hits.length > MAX_LINES)
    console.log(`... and ${hits.length - MAX_LINES} more`);
  const files = new Set(hits.map((h) => h.file)).size;
  console.log(
    `::error::Landing deploy skipped: ${hits.length} ${TOKENS.join(" / ")} / missing charset / sign-up link hit(s) in ${files} file(s). The release is already created; fix the landing, then re-run this workflow via workflow_dispatch with the tag.`,
  );
  return 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exit(await main());
}
