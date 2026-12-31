import {
  DOC_IMAGE_NODE,
  type DocUnreadableDiagnostic,
  docSchema,
  type ImportChange,
  isAllowedHref,
  isAllowedLanguage,
  isAllowedTitle,
  isSuggestionMark,
  markdownToDoc,
  SMART_CHIP_NODE,
  SUGGESTION_DELETE_MARK,
  SUGGESTION_INSERT_MARK,
  type SuggestionAttrs,
  type SuggestionAuthorKind,
} from "@oa/doc-schema";
import {
  Fragment,
  type Mark,
  type NodeType,
  type Node as PMNode,
  type ResolvedPos,
} from "prosemirror-model";
import { findWrapping, Transform } from "prosemirror-transform";
import { BLOCK_FORMATS, INLINE_MARKS, MAX_OPS } from "./constants.ts";
import { findQuote, normalizeQuote } from "./text.ts";

export { BLOCK_FORMATS, INLINE_MARKS, MAX_OPS };
export type InlineMark = (typeof INLINE_MARKS)[number];
export type BlockFormat = (typeof BLOCK_FORMATS)[number];

/** Picks one of several matches: text right before and right after the quote. */
export interface QuoteContext {
  prefix?: string;
  suffix?: string;
}

/**
 * One agent operation. Quotes are the text people see, without Markdown
 * symbols; a quote may span blocks, with a line break between them.
 *
 * - replace: the quoted text becomes `with` (Markdown), or with `tableIndex`
 *   replaces the 0-based `tableIndex`-th table in document order with `with`.
 *   Inline Markdown keeps the marks the whole quote shared (replacing a word
 *   in bold text stays bold). Block Markdown splits the block at the quote.
 * - insert: Markdown before or after a quote, or at the start or end of the
 *   doc. Next to a quote that ends (after) or starts (before) inside a block,
 *   inline Markdown goes into the sentence and block Markdown splits it. At a
 *   block's edge the Markdown becomes new blocks beside it; a list next to an
 *   item of the same kind of list adds items to that list.
 * - delete: removes the quoted text (blocks it covers whole go too), or with
 *   `tableIndex` removes the 0-based `tableIndex`-th table in document order
 *   (even when every cell is empty).
 * - format: an inline mark on the quoted range (`remove: true` takes it off;
 *   link needs `href`), or a block format on every block the quote touches.
 */
export type DocOp =
  | ({ op: "replace"; quote: string; with: string } & QuoteContext)
  | { op: "replace"; tableIndex: number; with: string }
  | ({ op: "insert"; after: string; markdown: string } & QuoteContext)
  | ({ op: "insert"; before: string; markdown: string } & QuoteContext)
  | { op: "insert"; at: "start" | "end"; markdown: string }
  | ({ op: "delete"; quote: string } & QuoteContext)
  | { op: "delete"; tableIndex: number }
  | ({
      op: "format";
      quote: string;
      mark: InlineMark | BlockFormat;
      href?: string;
      remove?: boolean;
    } & QuoteContext);

export type DocOpErrorCode =
  | "quote_not_found"
  | "quote_ambiguous"
  | "doc_too_large"
  | "doc_not_ready"
  | "doc_unreadable"
  | "too_many_ops"
  | "quote_too_long"
  | "invalid_op";

/** Why an edit was refused, with the next step in `message`. Nothing applied. */
export interface DocOpError {
  code: DocOpErrorCode;
  message: string;
  /** Index of the operation that failed, when one did. */
  opIndex?: number;
  /** quote_not_found: the doc's current text closest to the quote. */
  closest?: string | null;
  /** quote_ambiguous: how many places the quote matches. */
  matches?: number;
  /** doc_too_large: the limit and the size, in bytes. */
  limitBytes?: number;
  sizeBytes?: number;
  /** too_many_ops: the most one call may carry. */
  maxOps?: number;
  /** Out-of-bounds tableIndex: how many tables the doc currently has. */
  tableCount?: number;
  /** doc_unreadable: privacy-safe structural diagnostic summary (no prose). */
  diagnostic?: DocUnreadableDiagnostic;
}

/** What a Markdown import inside an operation changed, by operation. */
export interface OpImportChange extends ImportChange {
  opIndex: number;
}

/** Author and ID generator for tracked suggestion ops (`edit_doc({ suggest: true })`, #4142). */
export interface SuggestOptions {
  authorId: string;
  authorName: string;
  authorKind: SuggestionAuthorKind;
  createdAt: string;
  newSuggestionId: () => string;
}

export interface ApplyOpsOptions {
  suggest?: SuggestOptions;
}

export type PlanResult =
  | {
      ok: true;
      doc: PMNode;
      changes: OpImportChange[];
      /** Suggestion IDs created when `options.suggest` was set (#4142). */
      suggestionIds?: string[];
    }
  | { ok: false; error: DocOpError };

class OpFailure extends Error {
  constructor(readonly detail: Omit<DocOpError, "opIndex">) {
    super(detail.message);
  }
}

function invalid(message: string): OpFailure {
  return new OpFailure({ code: "invalid_op", message });
}

/**
 * Links an agent writes go through the schema's isAllowedHref: http:, https:
 * and mailto: only, nothing trimmed or repaired, so " javascript:", "java\tscript:"
 * and relative links all fail. A failing link refuses the whole op with a
 * next-step error (nothing is applied). Markdown the agent sends goes through
 * the schema's importer, which drops a disallowed link and keeps its text
 * (reported as an import change); checkLinks below is a backstop.
 */
function checkHref(href: unknown): void {
  if (typeof href !== "string" || !isAllowedHref(href)) {
    throw invalid(
      "A link must start with http:, https: or mailto:. Use a full URL, or leave the link out and keep the text.",
    );
  }
}

function checkLinks(doc: PMNode): void {
  doc.descendants((node) => {
    for (const m of node.marks) {
      if (m.type === docSchema.marks.link) {
        checkHref(m.attrs.href);
        if (!isAllowedTitle(m.attrs.title ?? null)) {
          throw invalid(
            "A link title must be plain text without quotes or line breaks. Leave the title out.",
          );
        }
      }
    }
    if (
      node.type === docSchema.nodes.codeBlock &&
      !isAllowedLanguage(node.attrs.language ?? null)
    ) {
      throw invalid(
        "A code block language must be a short plain name like ts or c++. Leave it out.",
      );
    }
    return true;
  });
}

const nodes = docSchema.nodes;
const ITEM_OF: Record<string, NodeType> = {
  bulletList: nodes.listItem,
  orderedList: nodes.listItem,
  taskList: nodes.taskItem,
};

function isList(node: PMNode): boolean {
  return node.type.name in ITEM_OF;
}

function isItem(node: PMNode): boolean {
  return node.type === nodes.listItem || node.type === nodes.taskItem;
}

/**
 * Apply operations, in order, to a doc. Each sees the doc as the ones before
 * it left it. Returns the new doc, or the first failure and no doc: all apply
 * or none do.
 */
export function applyOpsToDoc(
  doc: PMNode,
  ops: unknown,
  options: ApplyOpsOptions = {},
): PlanResult {
  if (!Array.isArray(ops) || ops.length === 0) {
    return {
      ok: false,
      error: {
        code: "invalid_op",
        message: "Send ops as a non-empty list of operations.",
      },
    };
  }
  if (ops.length > MAX_OPS) {
    return {
      ok: false,
      error: {
        code: "too_many_ops",
        message: `One call takes at most ${MAX_OPS} operations; this one has ${ops.length}. Split them across calls.`,
        maxOps: MAX_OPS,
      },
    };
  }
  const tr = new Transform(doc);
  const changes: OpImportChange[] = [];
  const suggestionIds: string[] = [];
  for (let i = 0; i < ops.length; i++) {
    try {
      const op = validate(ops[i], tr.doc);
      const ctx: OpContext = {
        tr,
        md: (src) => {
          const parsed = markdownToDoc(src, { frontmatter: false });
          checkLinks(parsed.doc);
          for (const c of parsed.changes) changes.push({ ...c, opIndex: i });
          return parsed.doc;
        },
        ...(options.suggest ? { suggest: options.suggest, suggestionIds } : {}),
      };
      applyOp(ctx, op);
    } catch (e) {
      const detail =
        e instanceof OpFailure
          ? e.detail
          : {
              code: "invalid_op" as const,
              message: `The doc cannot hold this change (${e instanceof Error ? e.message : String(e)}). Try a quote that covers whole blocks, or plainer Markdown.`,
            };
      return {
        ok: false,
        error: { ...detail, message: `Op ${i}: ${detail.message}`, opIndex: i },
      };
    }
  }
  try {
    tr.doc.check();
  } catch (e) {
    return {
      ok: false,
      error: {
        code: "invalid_op",
        message: `The edits leave the doc invalid (${(e as Error).message}). Nothing was applied.`,
      },
    };
  }
  return {
    ok: true,
    doc: tr.doc,
    changes,
    ...(options.suggest ? { suggestionIds } : {}),
  };
}

// --- validation -------------------------------------------------------------

function str(value: unknown, name: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.trim() === "")) {
    throw invalid(
      `${name} must be ${allowEmpty ? "a" : "a non-empty"} string.`,
    );
  }
  return value;
}

export const MAX_QUOTE_CHARS = 1000;

function tooLong(name: string): OpFailure {
  return new OpFailure({
    code: "quote_too_long",
    message: `${name} is over ${MAX_QUOTE_CHARS} characters. Quote a shorter span that is unique, and add a prefix or suffix if it repeats.`,
  });
}

function quoteOf(value: unknown, name: string): string {
  if (typeof value !== "string" || normalizeQuote(value) === "") {
    throw invalid(
      `${name} must be a quote: the text to find, not empty or only line breaks.`,
    );
  }
  if (
    value.length > MAX_QUOTE_CHARS ||
    normalizeQuote(value).length > MAX_QUOTE_CHARS
  )
    throw tooLong(name);
  return value;
}

function context(o: Record<string, unknown>): QuoteContext {
  const out: QuoteContext = {};
  if (o.prefix !== undefined) out.prefix = str(o.prefix, "prefix", true);
  if (o.suffix !== undefined) out.suffix = str(o.suffix, "suffix", true);
  if (out.prefix && out.prefix.length > MAX_QUOTE_CHARS)
    throw tooLong("prefix");
  if (out.suffix && out.suffix.length > MAX_QUOTE_CHARS)
    throw tooLong("suffix");
  return out;
}

function countTables(doc: PMNode): number {
  let count = 0;
  doc.descendants((node) => {
    if (node.type === nodes.table) {
      count++;
      return false;
    }
    return true;
  });
  return count;
}

function invalidTable(message: string, doc: PMNode): OpFailure {
  const tableCount = countTables(doc);
  return new OpFailure({
    code: "invalid_op",
    message: `${message} (the doc has ${tableCount} ${tableCount === 1 ? "table" : "tables"}).`,
    tableCount,
  });
}

function tableIndexOf(value: unknown, doc: PMNode): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw invalidTable(
      "tableIndex must be a non-negative integer (0-based index of the table in document order)",
      doc,
    );
  }
  return value === 0 ? 0 : value;
}

function refuseTableContext(o: Record<string, unknown>, doc: PMNode): void {
  if (o.prefix !== undefined || o.suffix !== undefined) {
    throw invalidTable(
      "prefix and suffix only apply to quote-based operations, not tableIndex",
      doc,
    );
  }
}

function validate(raw: unknown, doc: PMNode): DocOp {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalid("Each operation is an object with an op field.");
  }
  const o = raw as Record<string, unknown>;
  switch (o.op) {
    case "replace": {
      const hasQuote = o.quote !== undefined;
      const hasTableIndex = o.tableIndex !== undefined;
      if (hasQuote && hasTableIndex) {
        throw invalidTable(
          "replace takes either quote or tableIndex, not both",
          doc,
        );
      }
      if (!hasQuote && !hasTableIndex) {
        throw invalidTable("replace requires either quote or tableIndex", doc);
      }
      if (hasTableIndex) {
        refuseTableContext(o, doc);
        const tableIndex = tableIndexOf(o.tableIndex, doc);
        if (typeof o.with !== "string") {
          throw invalidTable("with must be a string", doc);
        }
        return {
          op: "replace",
          tableIndex,
          with: o.with,
        };
      }
      return {
        op: "replace",
        quote: quoteOf(o.quote, "quote"),
        with: str(o.with, "with", true),
        ...context(o),
      };
    }
    case "delete": {
      const hasQuote = o.quote !== undefined;
      const hasTableIndex = o.tableIndex !== undefined;
      if (hasQuote && hasTableIndex) {
        throw invalidTable(
          "delete takes either quote or tableIndex, not both",
          doc,
        );
      }
      if (!hasQuote && !hasTableIndex) {
        throw invalidTable("delete requires either quote or tableIndex", doc);
      }
      if (hasTableIndex) {
        refuseTableContext(o, doc);
        return {
          op: "delete",
          tableIndex: tableIndexOf(o.tableIndex, doc),
        };
      }
      return { op: "delete", quote: quoteOf(o.quote, "quote"), ...context(o) };
    }
    case "insert": {
      const markdown = str(o.markdown, "markdown");
      const anchors = ["after", "before", "at"].filter(
        (k) => o[k] !== undefined,
      );
      if (anchors.length !== 1) {
        throw invalid(
          'insert takes exactly one of after (a quote), before (a quote) or at ("start" or "end").',
        );
      }
      if (o.at !== undefined) {
        if (o.at !== "start" && o.at !== "end") {
          throw invalid('at must be "start" or "end".');
        }
        return { op: "insert", at: o.at, markdown };
      }
      if (o.after !== undefined) {
        return {
          op: "insert",
          after: quoteOf(o.after, "after"),
          markdown,
          ...context(o),
        };
      }
      return {
        op: "insert",
        before: quoteOf(o.before, "before"),
        markdown,
        ...context(o),
      };
    }
    case "format": {
      const mark = o.mark;
      if (
        !(INLINE_MARKS as readonly unknown[]).includes(mark) &&
        !(BLOCK_FORMATS as readonly unknown[]).includes(mark)
      ) {
        throw invalid(
          `mark must be one of ${[...INLINE_MARKS, ...BLOCK_FORMATS].join(", ")}.`,
        );
      }
      const out: DocOp = {
        op: "format",
        quote: quoteOf(o.quote, "quote"),
        mark: mark as InlineMark | BlockFormat,
        ...context(o),
      };
      if (o.remove !== undefined) {
        if (typeof o.remove !== "boolean")
          throw invalid("remove must be true or false.");
        if (!(INLINE_MARKS as readonly unknown[]).includes(mark))
          throw invalid("remove works with inline marks only.");
        out.remove = o.remove;
      }
      if (mark === "link" && !out.remove) out.href = str(o.href, "href");
      return out;
    }
    default:
      throw invalid("op must be one of replace, insert, delete or format.");
  }
}

// --- applying ---------------------------------------------------------------

interface OpContext {
  tr: Transform;
  /** Parse Markdown with the doc schema, recording what the import changed. */
  md: (src: string) => PMNode;
  suggest?: SuggestOptions;
  suggestionIds?: string[];
}

function locate(
  tr: Transform,
  quote: string,
  ctx: QuoteContext,
): { from: number; to: number } {
  const found = findQuote(tr.doc, quote, ctx.prefix, ctx.suffix);
  if (found.kind === "found") {
    const { from, to } = found.match;
    if (!(from >= 0 && from < to && to <= tr.doc.content.size)) {
      throw invalid(
        "That quote does not map to a clear stretch of text. Quote text inside one block, or a shorter span.",
      );
    }
    return found.match;
  }
  if (found.kind === "spans_hidden") {
    throw invalid(
      "The quote runs across a rule or empty block that the quote does not show. Quote the text on each side separately.",
    );
  }
  if (found.kind === "ambiguous") {
    throw new OpFailure({
      code: "quote_ambiguous",
      message: found.tooMany
        ? `The quote is in more than ${found.matches - 1} places, too many to check. Quote a longer span of text that appears once.`
        : `The quote matches ${found.matches} places. Add a prefix (text right before it) or a suffix (text right after it) to pick one, or quote more text.`,
      matches: found.matches,
    });
  }
  const where =
    found.withoutContext > 0
      ? `The quote appears ${found.withoutContext} time(s), but not with this prefix or suffix. Check them against closest.`
      : "The quote is not in the doc as it is now; someone may have changed it. Read the doc again or retry with the text in closest.";
  throw new OpFailure({
    code: "quote_not_found",
    message: where,
    closest: found.closest,
  });
}

function applyOp(ctx: OpContext, op: DocOp): void {
  if (ctx.suggest) {
    switch (op.op) {
      case "replace":
        suggestReplace(ctx, op);
        break;
      case "delete":
        suggestDelete(ctx, op);
        break;
      case "insert":
        suggestInsert(ctx, op);
        break;
      case "format":
        throw invalid(
          "Format operations cannot be tracked as suggestions. Use replace, insert, or delete with suggest: true, or omit suggest for direct formatting.",
        );
    }
    return;
  }
  switch (op.op) {
    case "replace":
      replace(ctx, op);
      break;
    case "delete":
      remove(ctx, op);
      break;
    case "insert":
      insert(ctx, op);
      break;
    case "format":
      format(ctx, op);
      break;
  }
}

function makeSuggestionMarks(suggest: SuggestOptions): {
  attrs: SuggestionAttrs;
  insMark: Mark;
  delMark: Mark;
} {
  const attrs: SuggestionAttrs = {
    suggestionId: suggest.newSuggestionId(),
    authorId: suggest.authorId,
    authorName: suggest.authorName,
    authorKind: suggest.authorKind,
    createdAt: suggest.createdAt,
  };
  const insMark = docSchema.marks[SUGGESTION_INSERT_MARK].create(attrs);
  const delMark = docSchema.marks[SUGGESTION_DELETE_MARK].create(attrs);
  return { attrs, insMark, delMark };
}

function assertSuggestTargetClean(doc: PMNode, from: number, to: number): void {
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);
  if ($from.parent.type.spec.code || $to.parent.type.spec.code) {
    throw invalid(
      "Tracked suggestions are not supported inside code blocks. Target prose outside code blocks, or edit directly when you have edit access.",
    );
  }
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.spec.code) {
      throw invalid(
        "Tracked suggestions are not supported inside code blocks. Target prose outside code blocks, or edit directly when you have edit access.",
      );
    }
    if (
      node.type === nodes.hardBreak &&
      pos >= from &&
      pos + node.nodeSize <= to
    ) {
      throw invalid(
        "Tracked suggestions cannot span an inline line break (hardBreak). Target prose before or after the line break separately.",
      );
    }
    if (node.type.name === SMART_CHIP_NODE) {
      const st = node.attrs.suggestionType;
      if (st === "insert" || st === "delete") {
        throw invalid(
          "The quoted text overlaps an existing pending suggestion. Target prose outside pending suggestions.",
        );
      }
      return true;
    }
    if (node.type.name === DOC_IMAGE_NODE && node.attrs.suggestionType) {
      throw invalid(
        "The quoted text overlaps an existing pending suggestion. Target prose outside pending suggestions.",
      );
    }
    if (node.isText && node.marks.some(isSuggestionMark)) {
      throw invalid(
        "The quoted text overlaps an existing pending suggestion. Target prose outside pending suggestions.",
      );
    }
    return true;
  });
}

function markRangeDelete(
  tr: Transform,
  from: number,
  to: number,
  delMark: Mark,
  attrs: SuggestionAttrs,
): void {
  const textRuns: [number, number][] = [];
  const chips: { pos: number; attrs: Record<string, unknown> }[] = [];
  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name === SMART_CHIP_NODE) {
      if (pos >= from && pos + node.nodeSize <= to) {
        chips.push({
          pos,
          attrs: { ...node.attrs, suggestionType: "delete", ...attrs },
        });
      }
      return true;
    }
    if (node.isText) {
      textRuns.push([Math.max(pos, from), Math.min(pos + node.nodeSize, to)]);
    }
    return true;
  });
  for (const [a, b] of textRuns) tr.addMark(a, b, delMark);
  for (const c of chips) tr.setNodeMarkup(c.pos, null, c.attrs);
}

function hasMarkableContent(fragment: Fragment): boolean {
  let found = false;
  fragment.forEach((node) => {
    if (
      (node.isText && (node.text?.length ?? 0) > 0) ||
      node.type.name === SMART_CHIP_NODE
    ) {
      found = true;
    }
  });
  return found;
}

function assertInlineSuggestable(inline: Fragment): void {
  if (!hasMarkableContent(inline)) {
    throw invalid("Tracked suggestions cannot insert empty content.");
  }
  inline.forEach((node) => {
    if (node.type === nodes.hardBreak) {
      throw invalid(
        "Tracked suggestions do not support inline line breaks (hardBreak). Insert separate paragraphs instead.",
      );
    }
  });
}

function assertMarkedBlocksNonEmpty(fragment: Fragment): void {
  if (fragment.childCount === 0) {
    throw invalid("Tracked suggestions cannot insert empty blocks.");
  }
  let sawTextblock = false;
  fragment.forEach((node) => {
    if (node.type.name === DOC_IMAGE_NODE) {
      sawTextblock = true;
      return;
    }
    if (node.isTextblock) {
      sawTextblock = true;
      if (!hasMarkableContent(node.content)) {
        throw invalid(
          "Tracked suggestions cannot insert empty blocks (such as empty headings, paragraphs, or list items).",
        );
      }
      return;
    }
    node.descendants((desc) => {
      if (desc.isTextblock) {
        sawTextblock = true;
        if (!hasMarkableContent(desc.content)) {
          throw invalid(
            "Tracked suggestions cannot insert empty blocks (such as empty headings, paragraphs, or list items).",
          );
        }
        return false;
      }
      return true;
    });
  });
  if (!sawTextblock) {
    throw invalid("Tracked suggestions cannot insert empty blocks.");
  }
}

function markFragmentInsert(
  fragment: Fragment,
  insMark: Mark,
  attrs: SuggestionAttrs,
): Fragment {
  const out: PMNode[] = [];
  fragment.forEach((node) => {
    if (node.isText) {
      out.push(node.mark(insMark.addToSet(node.marks)));
      return;
    }
    if (node.type.name === SMART_CHIP_NODE) {
      out.push(
        node.type.create({
          ...node.attrs,
          suggestionType: "insert",
          ...attrs,
        }),
      );
      return;
    }
    if (node.type.name === DOC_IMAGE_NODE) {
      out.push(
        node.type.create({
          ...node.attrs,
          suggestionType: "insert",
          pendingCaption: null,
          ...attrs,
        }),
      );
      return;
    }
    if (node.type === nodes.codeBlock) {
      throw invalid("Tracked suggestions are not supported for code blocks.");
    }
    if (node.type === nodes.horizontalRule) {
      throw invalid("Tracked suggestions cannot insert horizontal rules.");
    }
    if (node.type === nodes.hardBreak) {
      throw invalid(
        "Tracked suggestions do not support inline line breaks (hardBreak). Insert separate paragraphs instead.",
      );
    }
    if (node.isLeaf) {
      out.push(node);
      return;
    }
    out.push(node.copy(markFragmentInsert(node.content, insMark, attrs)));
  });
  return Fragment.fromArray(out);
}

function locateTable(
  doc: PMNode,
  tableIndex: number,
): { from: number; to: number } {
  const tables: { from: number; to: number }[] = [];
  doc.descendants((node, pos) => {
    if (node.type === nodes.table) {
      tables.push({ from: pos, to: pos + node.nodeSize });
      return false;
    }
    return true;
  });
  const target = tables[tableIndex];
  if (!target) {
    const count = tables.length;
    throw new OpFailure({
      code: "invalid_op",
      message: `tableIndex ${tableIndex} is out of range (the doc has ${count} ${count === 1 ? "table" : "tables"}). Read the doc again to count tables in document order (0-based).`,
      tableCount: count,
    });
  }
  return target;
}

function deleteNodeRange(tr: Transform, from: number, to: number): void {
  const $pos = tr.doc.resolve(from);
  let d = $pos.depth;
  let delFrom = from;
  let delTo = to;
  while (d > 0 && delFrom === $pos.start(d) && delTo === $pos.end(d)) {
    delFrom = $pos.before(d);
    delTo = $pos.after(d);
    d--;
  }
  // A doc needs at least one block: emptying it leaves one empty paragraph.
  if (delFrom === 0 && delTo === tr.doc.content.size) {
    tr.replaceWith(0, delTo, nodes.paragraph.create());
  } else {
    tr.delete(delFrom, delTo);
  }
}

function suggestReplace(
  { tr, md, suggest, suggestionIds }: OpContext,
  op: Extract<DocOp, { op: "replace" }>,
): void {
  if (!suggest || !suggestionIds) return;
  if ("tableIndex" in op) {
    throw invalidTable(
      "Table operations using tableIndex cannot be tracked as suggestions. Omit suggest (use direct edit) to delete or replace a table by tableIndex",
      tr.doc,
    );
  }
  const { from, to } = locate(tr, op.quote, op);
  assertSuggestTargetClean(tr.doc, from, to);
  const $to = tr.doc.resolve(to);
  const { attrs, insMark, delMark } = makeSuggestionMarks(suggest);
  const inherited = commonMarks(tr.doc, from, to).filter(
    (m) => !isSuggestionMark(m),
  );

  if (op.with === "") {
    markRangeDelete(tr, from, to, delMark, attrs);
    suggestionIds.push(attrs.suggestionId);
    return;
  }

  const parsed = md(op.with);
  const inline = inlineOf(parsed, op.with);
  if (inline !== null) {
    if (inline.size === 0) {
      markRangeDelete(tr, from, to, delMark, attrs);
      suggestionIds.push(attrs.suggestionId);
      return;
    }
    checkBreaks($to.parent, inline);
    assertInlineSuggestable(inline);
    const marked = markFragmentInsert(
      withMarks(inline, inherited),
      insMark,
      attrs,
    );
    markRangeDelete(tr, from, to, delMark, attrs);
    tr.insert(to, marked);
    suggestionIds.push(attrs.suggestionId);
    return;
  }

  assertMarkedBlocksNonEmpty(parsed.content);
  const markedBlocks = markFragmentInsert(parsed.content, insMark, attrs);
  markRangeDelete(tr, from, to, delMark, attrs);
  insertBlocks(tr, tr.doc.resolve(to), "after", markedBlocks);
  suggestionIds.push(attrs.suggestionId);
}

function suggestDelete(
  { tr, suggest, suggestionIds }: OpContext,
  op: Extract<DocOp, { op: "delete" }>,
): void {
  if (!suggest || !suggestionIds) return;
  if ("tableIndex" in op) {
    throw invalidTable(
      "Table operations using tableIndex cannot be tracked as suggestions. Omit suggest (use direct edit) to delete or replace a table by tableIndex",
      tr.doc,
    );
  }
  const { from, to } = locate(tr, op.quote, op);
  assertSuggestTargetClean(tr.doc, from, to);
  const { attrs, delMark } = makeSuggestionMarks(suggest);
  markRangeDelete(tr, from, to, delMark, attrs);
  suggestionIds.push(attrs.suggestionId);
}

function suggestInsert(
  { tr, md, suggest, suggestionIds }: OpContext,
  op: Extract<DocOp, { op: "insert" }>,
): void {
  if (!suggest || !suggestionIds) return;
  const { attrs, insMark } = makeSuggestionMarks(suggest);
  if ("at" in op) {
    const parsed = md(op.markdown);
    assertMarkedBlocksNonEmpty(parsed.content);
    const markedBlocks = markFragmentInsert(parsed.content, insMark, attrs);
    const doc = tr.doc;
    const blank =
      doc.childCount === 1 &&
      doc.firstChild?.type === nodes.paragraph &&
      doc.firstChild.content.size === 0;
    if (blank) tr.replaceWith(0, doc.content.size, markedBlocks);
    else tr.insert(op.at === "start" ? 0 : doc.content.size, markedBlocks);
    suggestionIds.push(attrs.suggestionId);
    return;
  }
  const after = "after" in op;
  const { from, to } = locate(tr, after ? op.after : op.before, op);
  const at = after ? to : from;
  const $at = tr.doc.resolve(at);
  if ($at.parent.type.spec.code === true) {
    throw invalid(
      "Tracked suggestions are not supported inside code blocks. Target prose outside code blocks, or edit directly when you have edit access.",
    );
  }
  const parsed = md(op.markdown);
  const inline = inlineOf(parsed, op.markdown);
  const mid =
    $at.parentOffset > 0 && $at.parentOffset < $at.parent.content.size;
  if (mid && inline !== null) {
    checkBreaks($at.parent, inline);
    assertInlineSuggestable(inline);
    const inherited = ($at.marks() ?? []).filter((m) => !isSuggestionMark(m));
    const marked = markFragmentInsert(
      withMarks(inline, inherited),
      insMark,
      attrs,
    );
    tr.insert(at, marked);
    suggestionIds.push(attrs.suggestionId);
    return;
  }
  assertMarkedBlocksNonEmpty(parsed.content);
  const markedBlocks = markFragmentInsert(parsed.content, insMark, attrs);
  if (mid) insertBlocks(tr, $at, after ? "after" : "before", markedBlocks);
  else placeBlocks(tr, at, markedBlocks);
  suggestionIds.push(attrs.suggestionId);
}

// A one-paragraph Markdown parse is inline content; anything else is blocks.
// Markdown drops the spaces at either end of a paragraph, but inside a sentence
// they matter (insert " brown" after "quick"), so put them back.
function inlineOf(parsed: PMNode, src: string): Fragment | null {
  if (parsed.childCount !== 1 || parsed.firstChild?.type !== nodes.paragraph) {
    return null;
  }
  let content = parsed.firstChild.content;
  if (content.size === 0) return content;
  const lead = /^[ \t]+/.exec(src)?.[0];
  const trail = /[ \t]+$/.exec(src)?.[0];
  if (lead) content = Fragment.from(docSchema.text(lead)).append(content);
  if (trail) content = content.append(Fragment.from(docSchema.text(trail)));
  return content;
}

function commonMarks(doc: PMNode, from: number, to: number): readonly Mark[] {
  let common: readonly Mark[] | null = null;
  doc.nodesBetween(from, to, (node) => {
    if (node.isText) {
      common =
        common === null
          ? node.marks
          : common.filter((m) => m.isInSet(node.marks));
    }
    return true;
  });
  return common ?? [];
}

// Add marks to text that has none of that type; the Markdown's own marks win.
function withMarks(content: Fragment, marks: readonly Mark[]): Fragment {
  if (marks.length === 0) return content;
  const out: PMNode[] = [];
  content.forEach((node) => {
    // A hardBreak carries no marks.
    if (node.type === nodes.hardBreak) {
      out.push(node);
      return;
    }
    let set = node.marks;
    for (const m of marks) {
      if (!set.some((s) => s.type === m.type)) set = m.addToSet(set);
    }
    out.push(node.mark(set));
  });
  return Fragment.from(out);
}

function inCode($from: ResolvedPos, $to: ResolvedPos): boolean {
  return $from.sameParent($to) && $from.parent.type.spec.code === true;
}

function coversWholeBlocks($from: ResolvedPos, $to: ResolvedPos): boolean {
  return (
    $from.parentOffset === 0 && $to.parentOffset === $to.parent.content.size
  );
}

function tableCellStart($pos: ResolvedPos): number | null {
  for (let d = $pos.depth; d > 0; d--) {
    const name = $pos.node(d).type.name;
    if (name === "tableCell" || name === "tableHeader") return $pos.before(d);
  }
  return null;
}

/**
 * Guard table grid integrity: edits within a single cell or outside tables
 * return null; edits spanning across table cells are allowed only when they
 * cover whole blocks outside the table (e.g. the entire table) and otherwise
 * throw a clean `invalid_op` refusal so the table grid is never corrupted.
 */
function guardTableBoundary(
  $from: ResolvedPos,
  $to: ResolvedPos,
): { from: number; to: number } | null {
  const fromCell = tableCellStart($from);
  const toCell = tableCellStart($to);
  if (fromCell === null && toCell === null) return null;
  if (fromCell !== null && fromCell === toCell) return null;
  const whole = wholeNodes($from, $to);
  if (whole) return whole;
  throw invalid(
    "This quote spans across table cells without covering the whole table. Edit one cell at a time, or use tableIndex to replace or delete the entire table.",
  );
}

function replace(
  { tr, md }: OpContext,
  op: Extract<DocOp, { op: "replace" }>,
): void {
  if ("tableIndex" in op) {
    const target = locateTable(tr.doc, op.tableIndex);
    const parsed = md(op.with);
    const isEmpty =
      parsed.childCount === 1 &&
      parsed.firstChild?.type === nodes.paragraph &&
      parsed.firstChild.content.size === 0;
    if (isEmpty) {
      deleteNodeRange(tr, target.from, target.to);
      return;
    }
    const $from = tr.doc.resolve(target.from);
    const index = $from.index($from.depth);
    if (!$from.parent.canReplace(index, index + 1, parsed.content)) {
      throw invalid(
        "This Markdown cannot replace the table at its current position.",
      );
    }
    tr.replaceWith(target.from, target.to, parsed.content);
    return;
  }
  const { from, to } = locate(tr, op.quote, op);
  const $from = tr.doc.resolve(from);
  const $to = tr.doc.resolve(to);
  const wholeTable = guardTableBoundary($from, $to);
  const inSingleCell = wholeTable === null && tableCellStart($from) !== null;
  if (inCode($from, $to)) {
    // Code is literal: no Markdown inside a code block.
    if (op.with === "") tr.delete(from, to);
    else tr.replaceWith(from, to, docSchema.text(op.with));
    return;
  }
  const parsed = md(op.with);
  const inline = inlineOf(parsed, op.with);
  if (wholeTable) {
    if (inline !== null && inline.size === 0) {
      if (wholeTable.from === 0 && wholeTable.to === tr.doc.content.size) {
        tr.replaceWith(0, wholeTable.to, nodes.paragraph.create());
      } else {
        tr.delete(wholeTable.from, wholeTable.to);
      }
      return;
    }
    const replacement =
      inline !== null
        ? Fragment.from(nodes.paragraph.create(null, inline))
        : parsed.content;
    tr.replaceWith(wholeTable.from, wholeTable.to, replacement);
    return;
  }
  if (inline !== null) {
    if (inline.size === 0) {
      deleteRange(tr, from, to);
      return;
    }
    checkBreaks($from.parent, inline);
    tr.replaceWith(from, to, withMarks(inline, commonMarks(tr.doc, from, to)));
    return;
  }
  if (inSingleCell) {
    let onlyParagraphs = true;
    parsed.content.forEach((b) => {
      if (b.type !== nodes.paragraph) onlyParagraphs = false;
    });
    if (!onlyParagraphs) {
      throw invalid(
        "Table cells hold paragraphs only. Use inline Markdown inside a table cell, or replace the entire table.",
      );
    }
  }
  tr.delete(from, to);
  placeBlocks(tr, from, parsed.content);
}

function deleteRange(tr: Transform, from: number, to: number): void {
  const $from = tr.doc.resolve(from);
  const $to = tr.doc.resolve(to);
  guardTableBoundary($from, $to);
  const whole = wholeNodes($from, $to);
  if (!whole) {
    tr.delete(from, to);
    return;
  }
  // Whole blocks go, not just their text, so no empty lines are left. A doc
  // needs one block: emptying it leaves one empty paragraph.
  if (whole.from === 0 && whole.to === tr.doc.content.size) {
    tr.replaceWith(0, whole.to, nodes.paragraph.create());
  } else {
    tr.delete(whole.from, whole.to);
  }
}

/**
 * When a text range covers whole blocks, the node range to delete: the
 * children of the blocks' shared parent that it covers, grown to that parent
 * while the parent would be left empty (a list item, a quote, a list).
 * Null when the range starts or ends inside a block's text.
 */
function wholeNodes(
  $from: ResolvedPos,
  $to: ResolvedPos,
): { from: number; to: number } | null {
  if (!coversWholeBlocks($from, $to)) return null;
  let d = $from.sharedDepth($to.pos);
  // The range must start at the start of the shared parent's child that holds
  // $from, and end at the end of the one that holds $to.
  for (let k = d + 1; k < $from.depth; k++) {
    if ($from.index(k) !== 0) return null;
  }
  for (let k = d + 1; k < $to.depth; k++) {
    if ($to.index(k) !== $to.node(k).childCount - 1) return null;
  }
  // Both ends in the same textblock: that block is the node to delete.
  if (d === $from.depth) d--;
  let from = $from.before(d + 1);
  let to = $to.after(d + 1);
  while (d > 0 && from === $from.start(d) && to === $to.end(d)) {
    from = $from.before(d);
    to = $to.after(d);
    d--;
  }
  // Inside a table, never delete an individual cell, row, or lone paragraph
  // inside a cell (which would corrupt the table grid); only delete the whole
  // table when the quote covers every cell in it.
  const parentName = $from.node(d).type.name;
  if (
    parentName === "tableCell" ||
    parentName === "tableHeader" ||
    parentName === "tableRow" ||
    parentName === "table"
  ) {
    return null;
  }
  return { from, to };
}

function remove({ tr }: OpContext, op: Extract<DocOp, { op: "delete" }>): void {
  if ("tableIndex" in op) {
    const target = locateTable(tr.doc, op.tableIndex);
    deleteNodeRange(tr, target.from, target.to);
    return;
  }
  const { from, to } = locate(tr, op.quote, op);
  deleteRange(tr, from, to);
}

function insert(
  { tr, md }: OpContext,
  op: Extract<DocOp, { op: "insert" }>,
): void {
  if ("at" in op) {
    const blocks = md(op.markdown).content;
    const doc = tr.doc;
    const blank =
      doc.childCount === 1 &&
      doc.firstChild?.type === nodes.paragraph &&
      doc.firstChild.content.size === 0;
    if (blank) tr.replaceWith(0, doc.content.size, blocks);
    else tr.insert(op.at === "start" ? 0 : doc.content.size, blocks);
    return;
  }
  const after = "after" in op;
  const { from, to } = locate(tr, after ? op.after : op.before, op);
  const at = after ? to : from;
  const $at = tr.doc.resolve(at);
  const mid =
    $at.parentOffset > 0 && $at.parentOffset < $at.parent.content.size;
  if (mid && $at.parent.type.spec.code === true) {
    tr.insert(at, docSchema.text(op.markdown));
    return;
  }
  const parsed = md(op.markdown);
  const inline = inlineOf(parsed, op.markdown);
  if (mid && inline !== null) {
    checkBreaks($at.parent, inline);
    tr.insert(at, inline);
    return;
  }
  placeBlocks(tr, at, parsed.content);
}

/**
 * Put blocks at a text position: before its textblock at the start, after it
 * at the end, in place of it when it is empty, and in the middle split it and
 * go between the halves.
 */
function placeBlocks(tr: Transform, pos: number, blocks: Fragment): void {
  const $p = tr.doc.resolve(pos);
  const block = $p.parent;
  if (block.content.size === 0) {
    const index = $p.index($p.depth - 1);
    if ($p.node($p.depth - 1).canReplace(index, index + 1, blocks)) {
      tr.replaceWith($p.before(), $p.after(), blocks);
      return;
    }
    insertBlocks(tr, $p, "after", blocks);
    return;
  }
  const off = $p.parentOffset;
  if (off === 0 || off === block.content.size) {
    insertBlocks(tr, $p, off === 0 ? "before" : "after", blocks);
    return;
  }
  // Spaces at the split would start or end a block; drop them.
  const text = block.textBetween(0, block.content.size, "", "\n");
  const trail = off - text.slice(0, off).trimEnd().length;
  const lead = text.slice(off).length - text.slice(off).trimStart().length;
  if (trail + lead > 0) {
    tr.delete(pos - trail, pos + lead);
    placeBlocks(tr, pos - trail, blocks);
    return;
  }
  tr.split(pos);
  insertBlocks(tr, tr.doc.resolve(pos + 2), "before", blocks);
}

/**
 * Insert blocks before or after the textblock at $p, at the deepest level that
 * can hold them. A list beside an item's first line, of that item's kind of
 * list, adds its items to the list instead of nesting.
 */
function insertBlocks(
  tr: Transform,
  $p: ResolvedPos,
  side: "before" | "after",
  blocks: Fragment,
): void {
  const d0 = $p.depth;
  const only = blocks.childCount === 1 ? blocks.firstChild : null;
  if (
    only &&
    isList(only) &&
    d0 >= 3 &&
    $p.index(d0 - 1) === 0 &&
    isItem($p.node(d0 - 1)) &&
    $p.node(d0 - 2).type === only.type
  ) {
    const pos = side === "after" ? $p.after(d0 - 1) : $p.before(d0 - 1);
    tr.insert(pos, only.content);
    return;
  }
  for (let d = d0; d > 0; d--) {
    const parent = $p.node(d - 1);
    const index = $p.index(d - 1);
    // Before an item's first line would push that line down; go outside.
    if (side === "before" && isItem(parent) && index === 0) continue;
    const at = side === "after" ? index + 1 : index;
    if (parent.canReplace(at, at, blocks)) {
      tr.insert(side === "after" ? $p.after(d) : $p.before(d), blocks);
      return;
    }
  }
  throw invalid("There is no place for these blocks here.");
}

function format({ tr }: OpContext, op: Extract<DocOp, { op: "format" }>): void {
  const { from, to } = locate(tr, op.quote, op);
  const mark = op.mark;
  if (mark === "link" && !op.remove) checkHref(op.href);
  if ((INLINE_MARKS as readonly string[]).includes(mark)) {
    const type = docSchema.marks[mark];
    if (op.remove) tr.removeMark(from, to, type);
    else
      addToText(
        tr,
        from,
        to,
        type.create(mark === "link" ? { href: op.href } : null),
      );
    return;
  }
  const $from = tr.doc.resolve(from);
  const $to = tr.doc.resolve(to);
  switch (mark) {
    case "paragraph":
      setBlocks(tr, from, to, nodes.paragraph, {});
      return;
    case "heading1":
    case "heading2":
    case "heading3":
    case "heading4":
    case "heading5":
    case "heading6":
      refuseBreaksInHeading(tr.doc, from, to);
      setBlocks(tr, from, to, nodes.heading, {
        level: Number(mark.slice(-1)),
      });
      return;
    case "codeBlock":
      setBlocks(tr, from, to, nodes.codeBlock, {});
      return;
    case "blockquote": {
      const range = $from.blockRange($to);
      const wrap = range && findWrapping(range, nodes.blockquote);
      if (!range || !wrap) throw invalid("These blocks cannot be quoted.");
      tr.wrap(range, wrap);
      return;
    }
    case "bulletList":
    case "orderedList":
    case "taskList":
      toList(tr, $from, $to, nodes[mark]);
      return;
  }
}

// A heading is one line: turning a block with a line break into one would
// silently lose the break.
function refuseBreaksInHeading(doc: PMNode, from: number, to: number): void {
  doc.nodesBetween(from, to, (node) => {
    if (!node.isTextblock) return true;
    node.descendants((n) => {
      if (n.type === nodes.hardBreak) {
        throw invalid(
          "A heading is one line, so a block with a line break cannot become one. Delete the line break first, or keep the block a paragraph.",
        );
      }
    });
    return false;
  });
}

// Markdown with a line break ("\\" at the end of a line) cannot go in a heading.
function checkBreaks(parent: PMNode, inline: Fragment): void {
  if (parent.type !== nodes.heading) return;
  inline.descendants((n) => {
    if (n.type === nodes.hardBreak) {
      throw invalid(
        "A heading is one line, so a line break cannot go in it. Remove the line break from the Markdown, or replace the whole heading.",
      );
    }
  });
}

// Add a mark to the text between from and to, not to a hardBreak in it: a
// break carries no marks, and the mark continues on both sides.
function addToText(tr: Transform, from: number, to: number, mark: Mark): void {
  const runs: [number, number][] = [];
  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (node.isText) {
      runs.push([Math.max(pos, from), Math.min(pos + node.nodeSize, to)]);
    }
    return true;
  });
  for (const [a, b] of runs) tr.addMark(a, b, mark);
}

function setBlocks(
  tr: Transform,
  from: number,
  to: number,
  type: NodeType,
  attrs: Record<string, unknown>,
): void {
  const full = type.create(attrs).attrs;
  const steps = tr.steps.length;
  tr.setBlockType(from, to, type, attrs);
  const map = tr.mapping.slice(steps);
  let changed = false;
  tr.doc.nodesBetween(map.map(from), map.map(to), (node) => {
    if (node.isTextblock && node.hasMarkup(type, full)) changed = true;
    return !node.isTextblock;
  });
  if (!changed) {
    throw invalid(
      `A ${type.name} cannot go here (a list item's first line stays a paragraph).`,
    );
  }
}

function toList(
  tr: Transform,
  $from: ResolvedPos,
  $to: ResolvedPos,
  listType: NodeType,
): void {
  // Already in one list: change that list's kind.
  for (let d = Math.min($from.depth, $to.depth); d > 0; d--) {
    const node = $from.node(d);
    if (
      isList(node) &&
      $to.node(d) === node &&
      $from.before(d) === $to.before(d)
    ) {
      if (node.type === listType) return;
      const itemType = ITEM_OF[listType.name];
      const items: PMNode[] = [];
      node.forEach((item) => {
        items.push(
          item.type === itemType ? item : itemType.create(null, item.content),
        );
      });
      const start = $from.before(d);
      tr.replaceWith(
        start,
        start + node.nodeSize,
        listType.create(
          listType === nodes.orderedList ? { start: 1 } : null,
          items,
        ),
      );
      return;
    }
  }
  // Each touched block becomes an item. An item starts with a paragraph, so a
  // heading or code block gives its text to one; any other block (a quote, a
  // list, a rule) joins the item before it.
  const range = $from.blockRange($to);
  if (!range) throw invalid(`These blocks cannot become a ${listType.name}.`);
  const itemType = ITEM_OF[listType.name];
  const items: PMNode[][] = [];
  for (let i = range.startIndex; i < range.endIndex; i++) {
    const block = range.parent.child(i);
    if (block.type === nodes.paragraph) items.push([block]);
    else if (block.isTextblock) {
      items.push([
        nodes.paragraph.create(
          null,
          block.textContent ? docSchema.text(block.textContent) : null,
        ),
      ]);
    } else if (items.length > 0) items[items.length - 1].push(block);
    else items.push([nodes.paragraph.create(), block]);
  }
  const list = listType.create(
    null,
    items.map((content) => itemType.create(null, content)),
  );
  if (
    !range.parent.canReplace(
      range.startIndex,
      range.endIndex,
      Fragment.from(list),
    )
  ) {
    throw invalid(`These blocks cannot become a ${listType.name} here.`);
  }
  tr.replaceWith(range.start, range.end, list);
}
