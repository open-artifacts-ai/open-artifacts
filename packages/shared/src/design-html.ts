import {
  DESIGN_ARTBOARD_MAX_SIZE,
  DESIGN_ARTBOARD_MIN_SIZE,
  DESIGN_HTML_ARTBOARD_MAX_BYTES,
  DESIGN_HTML_MAX_BOARDS,
  DESIGN_HTML_SHORTHAND_GAP,
  DESIGN_HTML_TOTAL_MAX_BYTES,
  DESIGN_POSITION_LIMIT,
  DesignHtmlPathSchema,
  designHtmlUniqueBytes,
} from "./design.js";

const MAX_BOARDS = DESIGN_HTML_MAX_BOARDS;
/** Auto layout keeps one row up to this many boards, then wraps. */
const ROW_FREE = 12;
const ROW_SIZE = 6;

export type DesignHtmlReason =
  | "design_html_no_artboards"
  | "design_html_too_many_artboards"
  | "design_html_nested_artboard"
  | "design_html_unclosed_artboard"
  | "design_html_invalid_artboard"
  | "design_html_too_large";

export class DesignHtmlError extends Error {
  constructor(
    readonly reason: DesignHtmlReason,
    message: string,
  ) {
    super(message);
    this.name = "DesignHtmlError";
  }
}

export type DesignHtmlShorthandBoard = {
  name: string;
  src: string;
  device: "desktop" | "mobile";
  position: { x: number; y: number };
  size: { width: number; height: number };
};

const RAW_TEXT = new Set(["script", "style", "textarea"]);
const HEAD_TAGS = new Set(["style", "link", "meta", "title"]);

const decode = (value: string) =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

/** End index (exclusive) of the tag that starts at `from`, honoring quoted attribute values. */
function tagEnd(html: string, from: number): number {
  let quote = "";
  for (let i = from; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i + 1;
  }
  return html.length;
}

function attributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const body = tag.replace(/^<\s*[a-zA-Z][a-zA-Z0-9-]*/, "");
  const pattern =
    /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of body.matchAll(pattern)) {
    const name = (match[1] ?? "").toLowerCase();
    if (!attrs.has(name))
      attrs.set(name, decode(match[2] ?? match[3] ?? match[4] ?? ""));
  }
  return attrs;
}

const bad = (message: string) =>
  new DesignHtmlError("design_html_invalid_artboard", message);

function integer(
  attrs: Map<string, string>,
  name: string,
  min: number,
  max: number,
  required: boolean,
): number | undefined {
  const raw = attrs.get(name);
  if (raw === undefined) {
    if (required) throw bad(`Each artboard needs ${name}.`);
    return undefined;
  }
  const value = /^-?\d+$/.test(raw.trim()) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < min || value > max)
    throw bad(`${name} must be a whole number from ${min} to ${max}.`);
  return value;
}

const slugOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56)
    .replace(/-+$/g, "") || "artboard";

type Section = { attrs: Map<string, string>; html: string };

/**
 * Splits shorthand HTML into HTML Artboard files without a DOM, so it runs on
 * Workers. Comments and raw text in script, style and textarea are skipped.
 */
export function parseDesignHtmlShorthand(html: string): {
  boards: DesignHtmlShorthandBoard[];
  files: Record<string, string>;
} {
  const sections: Section[] = [];
  let head: string | undefined;
  const looseHead: string[] = [];
  let headStart = -1;
  let open: {
    attrs: Map<string, string>;
    start: number;
    depth: number;
  } | null = null;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    const next = html[lt + 1] ?? "";
    if (next === "!" || next === "?") {
      i = tagEnd(html, lt + 1);
      continue;
    }
    const closing = next === "/";
    const nameMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(
      html.slice(lt + (closing ? 2 : 1), lt + (closing ? 2 : 1) + 64),
    );
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    const name = nameMatch[0].toLowerCase();
    const end = tagEnd(html, lt + 1);
    const tag = html.slice(lt, end);
    if (closing) {
      i = end;
      if (name === "section" && open && --open.depth === 0) {
        sections.push({ attrs: open.attrs, html: html.slice(open.start, end) });
        open = null;
      } else if (name === "head" && !open && headStart >= 0) {
        head = html.slice(headStart, lt);
        headStart = -1;
      }
      continue;
    }
    if (name === "section") {
      const attrs = attributes(tag);
      const selfClosing = /\/\s*>$/.test(tag);
      if (open) {
        if (attrs.has("data-artboard"))
          throw new DesignHtmlError(
            "design_html_nested_artboard",
            "Artboards cannot be nested.",
          );
        if (!selfClosing) open.depth++;
      } else if (attrs.has("data-artboard")) {
        if (sections.length >= MAX_BOARDS)
          throw new DesignHtmlError(
            "design_html_too_many_artboards",
            `Use up to ${MAX_BOARDS} artboards.`,
          );
        open = { attrs, start: lt, depth: selfClosing ? 0 : 1 };
        if (selfClosing) {
          sections.push({ attrs, html: tag });
          open = null;
        }
      }
      i = end;
      continue;
    }
    if (name === "head" && !open) {
      headStart = end;
      i = end;
      continue;
    }
    if (RAW_TEXT.has(name)) {
      const close = new RegExp(`</${name}\\s*>`, "i");
      const rest = html.slice(end);
      const found = close.exec(rest);
      const stop = found ? end + found.index + found[0].length : html.length;
      if (!open && headStart < 0 && HEAD_TAGS.has(name))
        looseHead.push(html.slice(lt, stop));
      i = stop;
      continue;
    }
    if (!open && headStart < 0 && HEAD_TAGS.has(name)) {
      if (name === "title") {
        const found = /<\/title\s*>/i.exec(html.slice(end));
        const stop = found ? end + found.index + found[0].length : html.length;
        looseHead.push(html.slice(lt, stop));
        i = stop;
        continue;
      }
      looseHead.push(tag);
    }
    i = end;
  }
  if (open)
    throw new DesignHtmlError(
      "design_html_unclosed_artboard",
      "An artboard section is not closed.",
    );
  if (sections.length === 0)
    throw new DesignHtmlError(
      "design_html_no_artboards",
      "Add at least one <section data-artboard> block.",
    );
  const headHtml = head ?? looseHead.join("");
  const boards: DesignHtmlShorthandBoard[] = [];
  const files: Record<string, string> = {};
  const used = new Set<string>();
  for (const section of sections) {
    const { attrs } = section;
    const name = attrs.get("data-name")?.trim() ?? "";
    if (!name || name.length > 160)
      throw bad("Each artboard needs a data-name of 1 to 160 characters.");
    const width = integer(
      attrs,
      "data-width",
      DESIGN_ARTBOARD_MIN_SIZE,
      DESIGN_ARTBOARD_MAX_SIZE,
      true,
    ) as number;
    const height = integer(
      attrs,
      "data-height",
      DESIGN_ARTBOARD_MIN_SIZE,
      DESIGN_ARTBOARD_MAX_SIZE,
      true,
    ) as number;
    const x = integer(
      attrs,
      "data-x",
      -DESIGN_POSITION_LIMIT,
      DESIGN_POSITION_LIMIT,
      false,
    );
    const y = integer(
      attrs,
      "data-y",
      -DESIGN_POSITION_LIMIT,
      DESIGN_POSITION_LIMIT,
      false,
    );
    const deviceAttr = attrs.get("data-device");
    if (
      deviceAttr !== undefined &&
      deviceAttr !== "desktop" &&
      deviceAttr !== "mobile"
    )
      throw bad("data-device must be desktop or mobile.");
    const device = deviceAttr ?? (width <= 480 ? "mobile" : "desktop");
    const previous = boards[boards.length - 1];
    const index = boards.length;
    const wrapped = x === undefined && y === undefined && index >= ROW_FREE;
    let position: { x: number; y: number };
    if (wrapped) {
      // Past ROW_FREE boards, auto layout wraps into rows of ROW_SIZE.
      const rowIndex = Math.floor((index - ROW_FREE) / ROW_SIZE) + 1;
      const rowStart = ROW_FREE + (rowIndex - 1) * ROW_SIZE;
      const rowHeight = (from: number, to: number) =>
        Math.max(0, ...boards.slice(from, to).map((b) => b.size.height));
      let top = rowHeight(0, ROW_FREE) + DESIGN_HTML_SHORTHAND_GAP;
      for (let r = 1; r < rowIndex; r++) {
        const from = ROW_FREE + (r - 1) * ROW_SIZE;
        top += rowHeight(from, from + ROW_SIZE) + DESIGN_HTML_SHORTHAND_GAP;
      }
      const left = boards
        .slice(rowStart, index)
        .reduce((sum, b) => sum + b.size.width + DESIGN_HTML_SHORTHAND_GAP, 0);
      position = { x: left, y: top };
    } else {
      position = {
        x:
          x ??
          (previous
            ? previous.position.x +
              previous.size.width +
              DESIGN_HTML_SHORTHAND_GAP
            : 0),
        y: y ?? 0,
      };
    }
    if (Math.abs(position.x) > DESIGN_POSITION_LIMIT)
      throw bad(
        "An artboard falls outside the canvas. Set data-x and data-y to place it.",
      );
    const base = slugOf(name);
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
    used.add(slug);
    const src = `artboards/${slug}.html`;
    if (!DesignHtmlPathSchema.safeParse(src).success)
      throw bad("An artboard name does not make a valid file name.");
    const file = `<!doctype html><html><head>${headHtml}</head><body>${section.html}</body></html>`;
    if (new TextEncoder().encode(file).length > DESIGN_HTML_ARTBOARD_MAX_BYTES)
      throw new DesignHtmlError(
        "design_html_too_large",
        `${src} is over 128 KiB.`,
      );
    files[src] = file;
    boards.push({
      name,
      src,
      device: device as "desktop" | "mobile",
      position,
      size: { width, height },
    });
  }
  if (designHtmlUniqueBytes(files) > DESIGN_HTML_TOTAL_MAX_BYTES)
    throw new DesignHtmlError(
      "design_html_too_large",
      "HTML Artboard files must total at most 256 KiB.",
    );
  return { boards, files };
}
