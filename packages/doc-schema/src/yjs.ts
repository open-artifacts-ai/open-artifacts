import type { AttributeSpec, Node as PMNode } from "prosemirror-model";
import {
  prosemirrorToYXmlFragment,
  yXmlFragmentToProseMirrorRootNode,
} from "y-prosemirror";
import * as Y from "yjs";
import { isAllowedFrontmatter } from "./frontmatter.ts";
import { type DocJSON, toDocNode } from "./json.ts";
import { docSchema } from "./schema.ts";

/** The Y.Doc field that holds a doc: Tiptap Collaboration's default. */
export const DOC_FRAGMENT = "default";

/** The Y.Doc map that holds hidden document metadata such as raw YAML frontmatter (#6161). */
export const DOC_META_MAP = "oa_meta";
export const DOC_FRONTMATTER_KEY = "frontmatter";

/** The doc's fragment in a Y.Doc, created if missing. */
export function docFragment(ydoc: Y.Doc): Y.XmlFragment {
  return ydoc.getXmlFragment(DOC_FRAGMENT);
}

/**
 * Sync document-level YAML frontmatter into `ydoc`'s hidden metadata map.
 * Leaves `ydoc.share` untouched when `frontmatter` is null and no metadata map
 * exists yet so existing docs without frontmatter carry zero extra Yjs state.
 */
export function syncDocFrontmatter(
  ydoc: Y.Doc,
  frontmatter: string | null,
): void {
  if (!isAllowedFrontmatter(frontmatter)) {
    throw new RangeError("Invalid doc frontmatter");
  }
  if (frontmatter !== null) {
    const meta = ydoc.getMap(DOC_META_MAP);
    if (meta.get(DOC_FRONTMATTER_KEY) !== frontmatter) {
      meta.set(DOC_FRONTMATTER_KEY, frontmatter);
    }
  } else if (ydoc.share.has(DOC_META_MAP)) {
    const meta = ydoc.getMap(DOC_META_MAP);
    if (meta.has(DOC_FRONTMATTER_KEY)) {
      meta.delete(DOC_FRONTMATTER_KEY);
    }
  }
}

/** Read document-level YAML frontmatter from `ydoc` without mutating `ydoc.share`. */
export function readDocFrontmatter(ydoc: Y.Doc): string | null {
  if (!ydoc.share.has(DOC_META_MAP)) return null;
  const raw = ydoc.getMap(DOC_META_MAP).get(DOC_FRONTMATTER_KEY);
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string" && isAllowedFrontmatter(raw)) return raw;
  throw new DocUnreadableError({
    reason: "schema_check_failed",
    detail: "invalid_doc_frontmatter",
    nodeName: "doc",
    attrKey: "frontmatter",
    attrValueType: valueType(raw),
  });
}

/**
 * Write a doc into an empty Y.XmlFragment, for a doc's first content (an
 * import or a new doc). Refuses a fragment that already has content: later
 * edits go through Yjs transactions so collaborators' changes merge.
 */
export function docToYXmlFragment(
  doc: PMNode | DocJSON,
  fragment: Y.XmlFragment,
): Y.XmlFragment {
  if (fragment.length > 0) {
    throw new Error("docToYXmlFragment needs an empty fragment");
  }
  const node = toDocNode(doc);
  const res = prosemirrorToYXmlFragment(node, fragment);
  if (fragment.doc) {
    const fm =
      typeof node.attrs.frontmatter === "string"
        ? node.attrs.frontmatter
        : null;
    syncDocFrontmatter(fragment.doc, fm);
  }
  return res;
}

export const DOC_UNREADABLE_MESSAGE =
  "The doc has content the schema can't read. Nothing was changed.";

export type DocUnreadableReason =
  | "yjs_element_deleted"
  | "schema_check_failed"
  | "empty_text_node"
  | "canonical_mismatch"
  | "read_error";

/**
 * Privacy-safe structural summary of why a Y.XmlFragment could not be read
 * against `docSchema`. Carries only schema/element/mark/attr names, JS value
 * types, and structural counts — NEVER document prose or attribute values.
 */
export interface DocUnreadableDiagnostic {
  reason: DocUnreadableReason;
  detail: string;
  nodeName?: string;
  markName?: string;
  attrKey?: string;
  attrValueType?: string;
}

/** Thrown by `yXmlFragmentToDoc` when a Y.XmlFragment cannot be read losslessly. */
export class DocUnreadableError extends Error {
  readonly code = "doc_unreadable" as const;
  readonly diagnostic: DocUnreadableDiagnostic;

  constructor(diagnostic: DocUnreadableDiagnostic, options?: ErrorOptions) {
    super(DOC_UNREADABLE_MESSAGE, options);
    this.name = "DocUnreadableError";
    this.diagnostic = diagnostic;
  }
}

export function isDocUnreadableError(err: unknown): err is DocUnreadableError {
  return (
    err instanceof DocUnreadableError ||
    (err instanceof Error &&
      err.name === "DocUnreadableError" &&
      "diagnostic" in err)
  );
}

/**
 * Read a Y.XmlFragment as a doc node checked against the schema.
 *
 * y-prosemirror deletes any Y element it cannot build against the schema
 * (createNodeFromYElement and createTextNodesFromYText catch the error and
 * call `_item.delete`). So the live fragment is never read: it is copied into
 * a fresh Y.Doc, and if the read deleted anything in the copy this throws,
 * leaving the live doc untouched.
 */
export function yXmlFragmentToDoc(fragment: Y.XmlFragment): PMNode {
  if (fragment.length === 0) {
    const frontmatter = fragment.doc ? readDocFrontmatter(fragment.doc) : null;
    const empty = docSchema.topNodeType.createAndFill(
      frontmatter !== null ? { frontmatter } : null,
    );
    if (!empty) throw new Error("Could not build an empty doc");
    empty.check();
    return empty;
  }
  const source = fragment.doc;
  if (!source) {
    throw new Error(
      "yXmlFragmentToDoc needs a fragment that belongs to a Y.Doc",
    );
  }
  let key: string | null = null;
  for (const [name, type] of source.share) {
    if ((type as unknown) === fragment) key = name;
  }
  if (key === null) {
    throw new Error(
      "yXmlFragmentToDoc: the fragment is not a top-level field of its Y.Doc",
    );
  }
  const frontmatter = readDocFrontmatter(source);
  const copy = new Y.Doc();
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(source));
    const copied = copy.getXmlFragment(key);
    // Deduplicate identical hashed+bare mark pairs (e.g. concurrent `code` and
    // legacy browser `code--LpaW+ak5` with identical attrs) on the disposable
    // copy BEFORE y-prosemirror reads it, because y-prosemirror passes both to
    // schema.text() without deduplicating and node.check() rejects [code, code].
    // Conflicting attrs on the same mark type are left untouched and refused.
    dedupeIdenticalHashedMarks(copied);
    let deleted = false;
    copy.on("afterTransaction", (tr: Y.Transaction) => {
      if (tr.deleteSet.clients.size > 0) deleted = true;
    });
    const rawNode = yXmlFragmentToProseMirrorRootNode(copied, docSchema);
    if (deleted) {
      throw new DocUnreadableError(diagnoseFragment(fragment));
    }
    const node =
      frontmatter !== null
        ? docSchema.topNodeType.create({ frontmatter }, rawNode.content)
        : rawNode;
    try {
      node.check();
    } catch (e) {
      throw new DocUnreadableError(
        diagnoseSchemaCheck(fragment) ?? {
          reason: "schema_check_failed",
          detail: "prosemirror_node_check_failed",
        },
        { cause: e },
      );
    }
    // y-prosemirror also drops things without deleting them (embeds, unknown
    // attributes). Writing the node back must give the same content.
    node.descendants((n) => {
      if (n.isText && (typeof n.text !== "string" || n.text === "")) {
        throw new DocUnreadableError({
          reason: "empty_text_node",
          detail: "empty_or_non_string_text_node",
        });
      }
    });
    const back = scratch.getXmlFragment("check");
    prosemirrorToYXmlFragment(node, back);
    const copiedTree = canonicalTree(copied);
    const backTree = canonicalTree(back);
    if (JSON.stringify(backTree) !== JSON.stringify(copiedTree)) {
      throw new DocUnreadableError(diffCanonical(copiedTree, backTree));
    }
    return node;
  } catch (e) {
    if (e instanceof DocUnreadableError) throw e;
    throw new DocUnreadableError(
      {
        reason: "read_error",
        detail: e instanceof Error ? safeErrorName(e.name) : typeof e,
      },
      { cause: e },
    );
  } finally {
    copy.destroy();
    scratch.destroy();
  }
}

// Attributes Tiptap's own extensions add to what the doc writes (link target,
// rel and class; null/undefined-valued element attributes; default decimal
// orderedList type "1" or ""). They carry no content in docSchema.
const TIPTAP_MARK_EXTRAS = new Set(["target", "rel", "class"]);
const HARMLESS_ORDERED_LIST_TYPES = new Set(["", "1"]);

// y-prosemirror appends `--<8 base64 chars>` to mark keys when a client schema
// configures a mark without self-exclusion (e.g. legacy Tiptap `code` with
// `excludes: ""`). `yXmlFragmentToProseMirrorRootNode` strips this suffix via
// `yattr2markname`, so `canonicalTree` normalizes it when lossless.
const HASHED_MARK_RE = /^(.+)--[a-zA-Z0-9+/=]{8}$/;

const UNKNOWN_TOKEN = "<unknown>";

const KNOWN_NODE_NAMES: ReadonlySet<string> = new Set([
  "doc",
  ...Object.keys(docSchema.nodes),
]);
const KNOWN_MARK_NAMES: ReadonlySet<string> = new Set(
  Object.keys(docSchema.marks),
);
const KNOWN_ATTR_KEYS: ReadonlySet<string> = (() => {
  const keys = new Set<string>();
  for (const nodeType of Object.values(docSchema.nodes)) {
    for (const k of Object.keys(nodeType.spec.attrs ?? {})) keys.add(k);
  }
  for (const markType of Object.values(docSchema.marks)) {
    for (const k of Object.keys(markType.spec.attrs ?? {})) keys.add(k);
  }
  return keys;
})();
const KNOWN_ERROR_NAMES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "ReferenceError",
]);

function safeNodeName(raw: string): string {
  return KNOWN_NODE_NAMES.has(raw) ? raw : UNKNOWN_TOKEN;
}

function safeMarkName(raw: string): string {
  if (KNOWN_MARK_NAMES.has(raw)) return raw;
  const m = HASHED_MARK_RE.exec(raw);
  if (m && KNOWN_MARK_NAMES.has(m[1])) {
    return `${m[1]}--<hash>`;
  }
  return UNKNOWN_TOKEN;
}

function safeAttrKey(raw: string): string {
  return KNOWN_ATTR_KEYS.has(raw) ? raw : UNKNOWN_TOKEN;
}

function safeErrorName(raw: string): string {
  return KNOWN_ERROR_NAMES.has(raw) ? raw : UNKNOWN_TOKEN;
}

function valueType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Remove redundant `mark--<hash>` format keys on any Y.XmlText run that already
 * carries an identical mark under its bare name (or another hashed key with
 * identical normalized attrs). Conflicting attrs are left intact so validation
 * still refuses them.
 *
 * Used both on the disposable read copy in `yXmlFragmentToDoc` and inside write
 * transactions before `y-prosemirror`'s `updateYFragment` (whose
 * `equalYTextPText` counts raw Yjs attribute keys against ProseMirror marks and
 * can otherwise skip writing a new mark when a duplicate hashed key inflates
 * the key count).
 */
export function dedupeIdenticalHashedMarks(fragment: Y.XmlFragment): void {
  const visit = (list: unknown[]): void => {
    for (const child of list) {
      if (child instanceof Y.XmlElement) {
        visit(child.toArray());
      } else if (child instanceof Y.XmlText) {
        const deltas = child.toDelta() as {
          insert: unknown;
          attributes?: Record<string, unknown>;
        }[];
        const ops: { retain: number; attributes?: Record<string, unknown> }[] =
          [];
        let changed = false;
        for (const d of deltas) {
          const len = typeof d.insert === "string" ? d.insert.length : 1;
          if (!d.attributes) {
            ops.push({ retain: len });
            continue;
          }
          const entries = Object.entries(d.attributes);
          const hasHashed = entries.some(([k]) => HASHED_MARK_RE.test(k));
          if (!hasHashed) {
            ops.push({ retain: len });
            continue;
          }
          const seenByBare = new Map<string, string>();
          const clear: Record<string, null> = {};
          // Prefer bare keys first so a matching hashed key is the one removed.
          for (const [k, v] of entries) {
            if (v === null || v === undefined || HASHED_MARK_RE.test(k))
              continue;
            if (!(k in docSchema.marks)) continue;
            const markSpec = docSchema.marks[k]?.spec.attrs;
            const stripped = stripTiptap(v, true);
            const clean = JSON.stringify(
              sorted(
                isPlainObject(stripped)
                  ? stripSchemaDefaults(stripped, markSpec)
                  : stripped,
              ),
            );
            seenByBare.set(k, clean);
          }
          for (const [k, v] of entries) {
            if (v === null || v === undefined) continue;
            const m = HASHED_MARK_RE.exec(k);
            if (!m || !(m[1] in docSchema.marks)) continue;
            const bare = m[1];
            const markSpec = docSchema.marks[bare]?.spec.attrs;
            const stripped = stripTiptap(v, true);
            const clean = JSON.stringify(
              sorted(
                isPlainObject(stripped)
                  ? stripSchemaDefaults(stripped, markSpec)
                  : stripped,
              ),
            );
            const prev = seenByBare.get(bare);
            if (prev === clean) {
              clear[k] = null;
              changed = true;
            } else if (prev === undefined) {
              seenByBare.set(bare, clean);
            }
          }
          ops.push(
            Object.keys(clear).length > 0
              ? { retain: len, attributes: clear }
              : { retain: len },
          );
        }
        if (changed) {
          child.applyDelta(ops);
        }
      }
    }
  };
  visit(fragment.toArray());
}

function stripTiptap(value: unknown, inMark = false): unknown {
  if (Array.isArray(value)) return value.map((v) => stripTiptap(v, inMark));
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([k, v]) =>
            v !== null &&
            v !== undefined &&
            !(inMark && TIPTAP_MARK_EXTRAS.has(k)),
        )
        .map(([k, v]) => [k, stripTiptap(v, inMark)]),
    );
  }
  return value;
}

function stripSchemaDefaults(
  attrs: Record<string, unknown>,
  specAttrs: Record<string, AttributeSpec> | undefined,
  nodeName?: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined) continue;
    if (
      nodeName === "orderedList" &&
      k === "type" &&
      typeof v === "string" &&
      HARMLESS_ORDERED_LIST_TYPES.has(v)
    ) {
      continue;
    }
    const spec = specAttrs?.[k];
    if (spec && spec.default !== undefined && v === spec.default) continue;
    out[k] = v;
  }
  return out;
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sorted(v)]),
    );
  }
  return value;
}

type CanonicalRun = { insert: unknown; attributes?: Record<string, unknown> };
type CanonicalNode =
  | {
      kind: "element";
      name: string;
      attrs: Record<string, unknown>;
      children: CanonicalNode[];
    }
  | { kind: "text"; runs: CanonicalRun[] }
  | { kind: "other"; valueType: string };

function normalizeMarkAttrs(
  rawAttrs: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!rawAttrs) return undefined;
  const normalized: Record<string, unknown> = {};
  let collisionSeq = 0;
  for (const [rawKey, rawVal] of Object.entries(rawAttrs)) {
    if (rawVal === null || rawVal === undefined) continue;
    const m = HASHED_MARK_RE.exec(rawKey);
    const bare = m && m[1] in docSchema.marks ? m[1] : rawKey;
    const markSpec = docSchema.marks[bare]?.spec.attrs;
    const stripped = stripTiptap(rawVal, true);
    const cleanVal = sorted(
      isPlainObject(stripped)
        ? stripSchemaDefaults(stripped, markSpec)
        : stripped,
    );
    if (bare in normalized) {
      if (JSON.stringify(normalized[bare]) === JSON.stringify(cleanVal)) {
        // Identical duplicate (e.g. concurrent `code` and `code--<hash>`): lossless.
        continue;
      }
      // Conflicting duplicate mark on the same run: preserve distinctly so
      // canonical comparison still rejects silent loss.
      const distinctKey =
        bare !== rawKey ? rawKey : `${rawKey}__dup${++collisionSeq}`;
      normalized[distinctKey] = cleanVal;
    } else {
      normalized[bare] = cleanVal;
    }
  }
  if (Object.keys(normalized).length === 0) return undefined;
  return sorted(normalized) as Record<string, unknown>;
}

// A structural form of a Y tree: elements with attributes, text deltas with
// embeds and formats. Two trees with the same form hold the same content.
function canonicalTree(fragment: Y.XmlFragment): CanonicalNode[] {
  type Run = { insert: unknown; attributes?: Record<string, unknown> };
  // Consecutive Y.XmlText siblings read as one run of text (an empty one as
  // nothing), and adjacent inserts with equal formats are one insert.
  const children = (list: unknown[]): CanonicalNode[] => {
    const out: CanonicalNode[] = [];
    let runs: CanonicalRun[] = [];
    const flush = () => {
      if (runs.length > 0) out.push({ kind: "text", runs });
      runs = [];
    };
    for (const node of list) {
      if (node instanceof Y.XmlText) {
        for (const d of node.toDelta() as Run[]) {
          const attributes = normalizeMarkAttrs(d.attributes);
          const last = runs[runs.length - 1];
          if (
            last &&
            typeof last.insert === "string" &&
            typeof d.insert === "string" &&
            JSON.stringify(last.attributes) === JSON.stringify(attributes)
          ) {
            last.insert += d.insert;
          } else {
            runs.push(
              attributes === undefined
                ? { insert: d.insert }
                : { insert: d.insert, attributes },
            );
          }
        }
      } else {
        flush();
        out.push(walk(node));
      }
    }
    flush();
    return out;
  };
  const walk = (node: unknown): CanonicalNode => {
    if (node instanceof Y.XmlElement) {
      const name = node.nodeName;
      const specAttrs = docSchema.nodes[name]?.spec.attrs;
      const rawAttrs = stripTiptap(node.getAttributes(), false);
      const attrs = sorted(
        isPlainObject(rawAttrs)
          ? stripSchemaDefaults(rawAttrs, specAttrs, name)
          : {},
      ) as Record<string, unknown>;
      return {
        kind: "element",
        name,
        attrs,
        children: children(node.toArray()),
      };
    }
    return { kind: "other", valueType: valueType(node) };
  };
  return children(fragment.toArray());
}

/** Find the first privacy-safe structural difference between `copied` and `back`. */
function diffCanonical(
  copied: CanonicalNode[],
  back: CanonicalNode[],
  parentName = "doc",
): DocUnreadableDiagnostic {
  const min = Math.min(copied.length, back.length);
  for (let i = 0; i < min; i++) {
    const c = copied[i];
    const b = back[i];
    if (c.kind !== b.kind) {
      return {
        reason: "canonical_mismatch",
        detail: `child_kind_mismatch(copied=${c.kind},back=${b.kind})`,
        nodeName: safeNodeName(parentName),
      };
    }
    if (c.kind === "other" && b.kind === "other") {
      if (c.valueType !== b.valueType) {
        return {
          reason: "canonical_mismatch",
          detail: "unexpected_yjs_child",
          nodeName: safeNodeName(parentName),
          attrValueType: c.valueType,
        };
      }
      continue;
    }
    if (c.kind === "text" && b.kind === "text") {
      const diff = diffRuns(c.runs, b.runs, parentName);
      if (diff) return diff;
      continue;
    }
    if (c.kind === "element" && b.kind === "element") {
      if (c.name !== b.name) {
        return {
          reason: "canonical_mismatch",
          detail: `element_name_mismatch(copied=${safeNodeName(c.name)},back=${safeNodeName(b.name)})`,
          nodeName: safeNodeName(c.name),
        };
      }
      const attrDiff = diffAttrMap(c.attrs, b.attrs, c.name, undefined);
      if (attrDiff) return attrDiff;
      if (JSON.stringify(c.children) !== JSON.stringify(b.children)) {
        return diffCanonical(c.children, b.children, c.name);
      }
    }
  }
  if (copied.length !== back.length) {
    return {
      reason: "canonical_mismatch",
      detail: `children_count_mismatch(copied=${copied.length},back=${back.length})`,
      nodeName: safeNodeName(parentName),
    };
  }
  return {
    reason: "canonical_mismatch",
    detail: "structural_mismatch",
    nodeName: safeNodeName(parentName),
  };
}

function diffRuns(
  copied: CanonicalRun[],
  back: CanonicalRun[],
  parentName: string,
): DocUnreadableDiagnostic | null {
  for (const run of copied) {
    if (typeof run.insert !== "string") {
      return {
        reason: "canonical_mismatch",
        detail: "text_embed_not_supported",
        nodeName: safeNodeName(parentName),
        attrValueType: valueType(run.insert),
      };
    }
  }
  const min = Math.min(copied.length, back.length);
  for (let i = 0; i < min; i++) {
    const c = copied[i];
    const b = back[i];
    const cMarks = c.attributes ?? {};
    const bMarks = b.attributes ?? {};
    const keys = new Set([...Object.keys(cMarks), ...Object.keys(bMarks)]);
    for (const k of [...keys].sort()) {
      const hasC = k in cMarks;
      const hasB = k in bMarks;
      if (hasC !== hasB) {
        return {
          reason: "canonical_mismatch",
          detail: hasC ? "mark_dropped_on_read" : "mark_added_on_read",
          nodeName: safeNodeName(parentName),
          markName: safeMarkName(k),
        };
      }
      if (JSON.stringify(cMarks[k]) !== JSON.stringify(bMarks[k])) {
        if (isPlainObject(cMarks[k]) && isPlainObject(bMarks[k])) {
          const d = diffAttrMap(cMarks[k], bMarks[k], parentName, k);
          if (d) return d;
        }
        return {
          reason: "canonical_mismatch",
          detail: "mark_value_mismatch",
          nodeName: safeNodeName(parentName),
          markName: safeMarkName(k),
          attrValueType: valueType(cMarks[k]),
        };
      }
    }
    const cLen = typeof c.insert === "string" ? c.insert.length : -1;
    const bLen = typeof b.insert === "string" ? b.insert.length : -1;
    if (cLen !== bLen) {
      return {
        reason: "canonical_mismatch",
        detail: `text_run_length_mismatch(copied=${cLen},back=${bLen})`,
        nodeName: safeNodeName(parentName),
      };
    }
  }
  if (copied.length !== back.length) {
    return {
      reason: "canonical_mismatch",
      detail: `text_runs_count_mismatch(copied=${copied.length},back=${back.length})`,
      nodeName: safeNodeName(parentName),
    };
  }
  return null;
}

function diffAttrMap(
  copied: Record<string, unknown>,
  back: Record<string, unknown>,
  nodeName: string,
  markName: string | undefined,
): DocUnreadableDiagnostic | null {
  const keys = new Set([...Object.keys(copied), ...Object.keys(back)]);
  for (const k of [...keys].sort()) {
    const hasC = k in copied;
    const hasB = k in back;
    if (hasC !== hasB) {
      return {
        reason: "canonical_mismatch",
        detail: markName
          ? hasC
            ? "unknown_or_dropped_mark_attr"
            : "unexpected_back_mark_attr"
          : hasC
            ? "unknown_or_dropped_element_attr"
            : "unexpected_back_element_attr",
        nodeName: safeNodeName(nodeName),
        ...(markName ? { markName: safeMarkName(markName) } : {}),
        attrKey: safeAttrKey(k),
        attrValueType: valueType(hasC ? copied[k] : back[k]),
      };
    }
    if (JSON.stringify(copied[k]) !== JSON.stringify(back[k])) {
      return {
        reason: "canonical_mismatch",
        detail: markName
          ? "mark_attr_value_mismatch"
          : "element_attr_value_mismatch",
        nodeName: safeNodeName(nodeName),
        ...(markName ? { markName: safeMarkName(markName) } : {}),
        attrKey: safeAttrKey(k),
        attrValueType: valueType(copied[k]),
      };
    }
  }
  return null;
}

/**
 * Validate a single ProseMirror attribute spec against a raw value without
 * ever surfacing the value itself.
 */
function attrSpecAccepts(spec: AttributeSpec, value: unknown): boolean {
  const v = spec.validate;
  if (!v) return true;
  if (typeof v === "function") {
    try {
      v(value);
      return true;
    } catch {
      return false;
    }
  }
  if (typeof v === "string") {
    const allowed = v.split("|");
    const actual = value === null ? "null" : typeof value;
    return allowed.includes(actual);
  }
  return true;
}

/**
 * Read-only structural inspection of a Y.XmlFragment after y-prosemirror
 * deleted an unreadable element or text run. Never inspects or logs prose.
 */
function diagnoseFragment(fragment: Y.XmlFragment): DocUnreadableDiagnostic {
  const visitChildren = (
    items: unknown[],
    parentName: string,
  ): DocUnreadableDiagnostic | null => {
    for (const child of items) {
      if (child instanceof Y.XmlText) {
        if (parentName === "doc") {
          return {
            reason: "yjs_element_deleted",
            detail: "text_under_root",
            nodeName: "doc",
          };
        }
        const parentType = docSchema.nodes[parentName];
        for (const d of child.toDelta() as {
          insert: unknown;
          attributes?: Record<string, unknown>;
        }[]) {
          if (typeof d.insert !== "string" || d.insert === "") {
            return {
              reason: "yjs_element_deleted",
              detail: "invalid_text_delta",
              nodeName: safeNodeName(parentName),
              attrValueType: valueType(d.insert),
            };
          }
          if (!d.attributes) continue;
          for (const [rawKey, rawVal] of Object.entries(d.attributes)) {
            if (rawVal === null || rawVal === undefined) continue;
            const m = HASHED_MARK_RE.exec(rawKey);
            const markName = m ? m[1] : rawKey;
            const markType = docSchema.marks[markName];
            if (!markType) {
              return {
                reason: "yjs_element_deleted",
                detail: "unknown_mark",
                nodeName: safeNodeName(parentName),
                markName: safeMarkName(rawKey),
              };
            }
            if (parentType && !parentType.allowsMarkType(markType)) {
              return {
                reason: "yjs_element_deleted",
                detail: "disallowed_mark_in_node",
                nodeName: safeNodeName(parentName),
                markName: safeMarkName(markName),
              };
            }
            if (markType.spec.attrs) {
              const obj = isPlainObject(rawVal) ? rawVal : {};
              for (const [ak, spec] of Object.entries(markType.spec.attrs)) {
                const av = ak in obj ? obj[ak] : spec.default;
                if (av === undefined || !attrSpecAccepts(spec, av)) {
                  return {
                    reason: "yjs_element_deleted",
                    detail: "invalid_mark_attr",
                    nodeName: safeNodeName(parentName),
                    markName: safeMarkName(markName),
                    attrKey: safeAttrKey(ak),
                    attrValueType: valueType(av),
                  };
                }
              }
            }
          }
        }
        continue;
      }
      if (child instanceof Y.XmlElement) {
        const name = child.nodeName;
        const nodeType = docSchema.nodes[name];
        if (!nodeType) {
          return {
            reason: "yjs_element_deleted",
            detail: "unknown_node",
            nodeName: safeNodeName(name),
          };
        }
        const attrs = child.getAttributes();
        if (nodeType.spec.attrs) {
          for (const [ak, spec] of Object.entries(nodeType.spec.attrs)) {
            const av = ak in attrs ? attrs[ak] : spec.default;
            if (av === undefined || !attrSpecAccepts(spec, av)) {
              return {
                reason: "yjs_element_deleted",
                detail: "invalid_node_attr",
                nodeName: safeNodeName(name),
                attrKey: safeAttrKey(ak),
                attrValueType: valueType(av),
              };
            }
          }
        }
        const nested = visitChildren(child.toArray(), name);
        if (nested) return nested;
        continue;
      }
      return {
        reason: "yjs_element_deleted",
        detail: "unsupported_yjs_child",
        nodeName: safeNodeName(parentName),
        attrValueType: valueType(child),
      };
    }
    return null;
  };
  return (
    visitChildren(fragment.toArray(), "doc") ?? {
      reason: "yjs_element_deleted",
      detail: "invalid_node_structure",
    }
  );
}

function diagnoseSchemaCheck(
  fragment: Y.XmlFragment,
): DocUnreadableDiagnostic | null {
  const found = diagnoseFragment(fragment);
  if (found.detail !== "invalid_node_structure") {
    return { ...found, reason: "schema_check_failed" };
  }
  return null;
}
