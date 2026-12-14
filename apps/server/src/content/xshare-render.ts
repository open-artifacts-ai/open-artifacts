import {
  checkEntry,
  IMAGE_CONTENT_TYPES,
  imageKind,
  inferFormat,
} from "@oa/shared";
import { escapeUTF8 as esc } from "entities";
import MarkdownIt from "markdown-it";
import { type DefaultTreeAdapterTypes, parse } from "parse5";
import { ApiError } from "../http/errors.js";
import { decodeBase64 } from "../util/base64.js";

type File = { path: string; type: string; size: number };
type Manifest = { entry: string; files: File[] };
type Read = (path: string) => Promise<Uint8Array>;
const reject = () => new ApiError("not_found", "Not found");
const MAX_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE = 4 * 1024 * 1024;
// Bound the in-memory parse tree separately from the transfer ceiling.
const MAX_MARKUP = 512 * 1024;
const MAX_NODES = 12000;
const MAX_IMAGES = 24;
const MAX_DEPTH = 64;
const md = new MarkdownIt({ html: false, linkify: false });

const tags = new Set(
  "article aside blockquote br caption code dd del div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i kbd li main mark ol p pre q s section small span strong sub sup table tbody td tfoot th thead tr u ul b".split(
    " ",
  ),
);
const unwrap = new Set([
  "html",
  "body",
  "a",
  "nav",
  "address",
  "time",
  "abbr",
  "center",
  "picture",
]);
const pathAllowed = (s: string) =>
  s.length <= 512 &&
  s
    .split("/")
    .every(
      (part) => part !== "." && part !== ".." && /^[A-Za-z0-9._-]+$/.test(part),
    );
const notice = "<p>A static preview isn’t available for this page.</p>";
const documentStart = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>:root{color-scheme:light dark}body{max-width:76ch;padding:1.2rem;margin:auto;font:1rem/1.6 system-ui;overflow-wrap:anywhere}pre{white-space:pre-wrap}pre,blockquote{padding:1em;background:rgba(127,127,127,.1)}blockquote{margin-inline:0;border-left:3px solid gray}table{border-collapse:collapse;display:block;overflow:auto}td,th{padding:.35em .6em;border:1px solid gray}img{max-width:100%;height:auto}h1,h2,h3{line-height:1.2}</style></head><body>`;
const page = (body: string) => `${documentStart}${body}</body></html>`;

function raster(path: string, type: string, bytes: Uint8Array): string | null {
  const kind = imageKind(path);
  if (
    !kind ||
    kind === "svg" ||
    bytes.length > MAX_IMAGE ||
    checkEntry(path, "image", bytes, false, type)
  )
    return null;
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return `data:${IMAGE_CONTENT_TYPES[kind]};base64,${btoa(binary)}`;
}

function inlineImage(source: string) {
  const match =
    /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(
      source,
    );
  if (!match) return null;
  const bytes = decodeBase64(match[2]);
  return bytes ? raster(`file.${match[1]}`, `image/${match[1]}`, bytes) : null;
}

/** Never echo a URL or request a supplied host. No pinned egress exists on H1
 * yet, so external media fails closed even when a user has granted consent. */
async function image(
  source: string,
  entry: string,
  files: Map<string, File>,
  read: Read,
) {
  if (source.startsWith("data:")) return inlineImage(source);
  const local = source.replace(/^\.\//, "");
  if (!pathAllowed(local)) return null;
  const path = entry.slice(0, entry.lastIndexOf("/") + 1) + local;
  const file = files.get(path);
  const kind = imageKind(path);
  if (!file || !kind || kind === "svg" || file.size > MAX_IMAGE) return null;
  return raster(path, file.type, await read(path));
}

/** Build only inert HTML. Never serialize attacker-supplied tags, attributes,
 * styles, foreign namespaces, comments or raw-text elements. */
async function staticBody(
  markup: string,
  entry: string,
  files: Map<string, File>,
  read: Read,
) {
  if (
    markup.length > 2 * MAX_MARKUP ||
    markup.split("<", MAX_NODES + 1).length > MAX_NODES
  )
    return notice;
  let visible = false;
  let count = 0;
  let images = 0;
  const out: string[] = [];
  const visit = async (
    node: DefaultTreeAdapterTypes.ChildNode,
    depth: number,
  ): Promise<void> => {
    if (++count > MAX_NODES || depth > MAX_DEPTH) throw reject();
    if ("value" in node && node.nodeName === "#text") {
      if (node.value.trim()) visible = true;
      out.push(esc(node.value));
      return;
    }
    if (
      !("tagName" in node) ||
      node.namespaceURI !== "http://www.w3.org/1999/xhtml"
    )
      return;
    const tag = node.tagName;
    if (tag === "img") {
      const attr = (name: string) =>
        node.attrs.find((a) => a.name === name)?.value ?? "";
      const src =
        ++images <= MAX_IMAGES
          ? await image(attr("src"), entry, files, read)
          : null;
      const alt = esc(attr("alt"));
      out.push(src ? `<img alt="${alt}" src="${src}">` : alt);
      if (src || alt.trim()) visible = true;
      return;
    }
    const emit = tags.has(tag);
    if (!emit && !unwrap.has(tag)) return;
    if (emit) out.push(`<${tag}>`);
    for (const child of node.childNodes) await visit(child, depth + 1);
    if (emit && tag !== "hr" && tag !== "br") out.push(`</${tag}>`);
  };
  for (const node of parse(markup).childNodes) await visit(node, 0);
  return visible ? out.join("") : notice;
}

export async function renderStatic(
  manifest: Manifest,
  load: Read,
): Promise<string> {
  const { entry } = manifest;
  const files = new Map<string, File>();
  let total = 0;
  for (const f of manifest.files) {
    if (
      !pathAllowed(f.path) ||
      files.has(f.path) ||
      !Number.isSafeInteger(f.size) ||
      f.size < 0 ||
      f.size > MAX_BYTES - total
    )
      throw reject();
    total += f.size;
    files.set(f.path, f);
  }
  const main = files.get(entry);
  if (!main) throw reject();
  let remaining = MAX_BYTES;
  const read = async (path: string) => {
    const file = files.get(path);
    if (!file || file.size > remaining) throw reject();
    remaining -= file.size;
    const bytes = await load(path);
    if (bytes.length !== file.size) throw reject();
    return bytes;
  };
  const format = inferFormat(entry);
  const type = main.type.split(";")[0]?.trim().toLowerCase();
  if (format === "image" || type.startsWith("image/")) {
    if (
      main.size > MAX_IMAGE ||
      !imageKind(entry) ||
      imageKind(entry) === "svg"
    )
      return page(notice);
    const src = raster(entry, main.type, await read(entry));
    if (!src) return page(notice);
    return page(
      /^pdf-preview-[a-f0-9]{32}\.webp$/i.test(entry)
        ? `<figure><img src="${src}" alt="First page"><figcaption>PDF preview</figcaption></figure>`
        : `<img src="${src}" alt="Shared image">`,
    );
  }
  // Never send an active PDF or a script-based viewer into this sandbox.
  if (format === "pdf" || type === "application/pdf")
    return page(
      "<p>This PDF needs a static preview before it can open here.</p>",
    );
  if (main.size > MAX_MARKUP) return page(notice);
  const bytes = await read(entry);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return page(notice);
  }
  if (!text.trim() || text.includes("\0")) return page(notice);
  if (format === "markdown" || type === "text/markdown")
    return page(await staticBody(md.render(text), entry, files, read));
  if (format === "html" || type === "text/html")
    return page(await staticBody(text, entry, files, read));
  return page(`<pre><code>${esc(text)}</code></pre>`);
}
