import {
  ANCHOR_LIMITS,
  type ElementAnchor,
  elementAnchorSchema,
} from "@oa/shared";
import { type DefaultTreeAdapterTypes, parse } from "parse5";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { BLOCKS, normalizeText } from "./comment-anchor.js";

type Query = { heading: string } | { text: string };
const omitted = new Set([
  "head",
  "title",
  "script",
  "style",
  "template",
  "noscript",
  "iframe",
  "noembed",
  "noframes",
]);
const blocks = new Set(BLOCKS.split(", "));
const headingTag = /^h[1-6]$/;
// This resolver builds a DOM (including implied tbody/body nodes) to produce browser CSS paths.
const MAX_ELEMENT_HTML_BYTES = 256 * 1024;
function shortLabel(text: string): string {
  const clean = normalizeText(text.replace(/[<>\p{Cc}\p{Cf}]/gu, " "));
  return clean
    .slice(0, ANCHOR_LIMITS.elementLabel)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd();
}

export function findElement(
  html: string,
  query: Query,
  version: number,
): ElementAnchor | undefined {
  const byHeading = "heading" in query;
  const wanted = normalizeText(byHeading ? query.heading : query.text);
  let nearestHeading: string | undefined;
  let found: ElementAnchor | undefined;
  function visit(
    parent: DefaultTreeAdapterTypes.ParentNode,
    path: string,
  ): string {
    let text = "";
    const counts = new Map<string, number>();
    for (const child of parent.childNodes) {
      if ("value" in child) {
        text += child.value;
        continue;
      }
      if (!("tagName" in child)) continue;
      const tag = child.tagName;
      const index = (counts.get(tag) ?? 0) + 1;
      counts.set(tag, index);
      if (omitted.has(tag) || child.attrs.some((a) => a.name === "hidden"))
        continue;
      const next = path ? `${path} > ${tag}:nth-of-type(${index})` : tag;
      // Beyond the maximum path no descendant is addressable. Mark the ancestor
      // text incomplete so that dropping a subtree cannot create a false match.
      if (next.length > ANCHOR_LIMITS.path) {
        text += "\u0000";
        continue;
      }
      const hadMatch = !!found;
      const content = visit(child, next);
      const visible = normalizeText(content);
      const heading = headingTag.test(tag);
      const previousHeading = nearestHeading;
      if (heading) {
        nearestHeading = shortLabel(visible) || undefined;
        // A text match inside this heading uses the enclosing heading as its fallback.
        if (!hadMatch && found && nearestHeading)
          found.heading = nearestHeading;
      }
      if (
        !found &&
        tag !== "body" &&
        tag !== "html" &&
        (!byHeading || heading) &&
        visible === wanted
      ) {
        const checked = elementAnchorSchema.safeParse({
          kind: "element",
          version,
          path: next,
          label: shortLabel(`${heading ? "heading" : tag}: ${visible}`),
          heading: heading
            ? (previousHeading ?? nearestHeading)
            : nearestHeading,
          x: 0.5,
          y: 0.5,
        });
        if (checked.success) found = checked.data;
      }
      text += blocks.has(tag) ? ` ${content} ` : content;
    }
    return text;
  }
  visit(parse(html), "");
  return found;
}

export async function resolveElement(
  env: Pick<Env, "DB" | "FILES">,
  id: string,
  version: number,
  query: Query,
): Promise<ElementAnchor> {
  // page-read-ok: writer inside an authorized comment write
  const row = await env.DB.prepare(
    "select manifest, entry from versions where artifact_id = ? and version = ?",
  )
    .bind(id, version)
    .first<{ manifest: string; entry: string }>();
  const entries: { path: string; key: string; size?: number }[] = row
    ? JSON.parse(row.manifest)
    : [];
  const entry = entries.find((e) => e.path === row?.entry);
  const tooLarge = () =>
    new ApiError(
      "invalid_anchor",
      "HTML exceeds the 256 KiB element lookup limit",
    );
  if (entry && (entry.size ?? 0) > MAX_ELEMENT_HTML_BYTES) throw tooLarge();
  // page-read-ok: writer inside an authorized comment write
  const obj = entry && (await env.FILES.get(entry.key));
  if (obj && obj.size > MAX_ELEMENT_HTML_BYTES) throw tooLarge();
  const match = obj && findElement(await obj.text(), query, version);
  if (!match)
    throw new ApiError(
      "anchor_not_in_version",
      "No matching HTML element in that version",
    );
  return match;
}
