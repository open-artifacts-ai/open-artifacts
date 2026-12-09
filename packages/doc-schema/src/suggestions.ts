import {
  Fragment,
  type Mark,
  type Node as PMNode,
  type Schema,
} from "prosemirror-model";
import {
  docSchema,
  isAllowedAuthorId,
  isAllowedAuthorKind,
  isAllowedAuthorName,
  isAllowedCreatedAt,
  isAllowedSuggestionId,
} from "./schema.ts";

/** Minimal ProseMirror Transform/Transaction shape for accept/reject helpers. */
export interface SuggestionTransformLike {
  readonly doc: PMNode;
  removeMark(from: number, to: number, mark: Mark): unknown;
  delete(from: number, to: number): unknown;
}

export const SUGGESTION_INSERT_MARK = "suggestionInsert" as const;
export const SUGGESTION_DELETE_MARK = "suggestionDelete" as const;

/** Composite key binding a suggestion to its author (prevents cross-author collisions). */
export function suggestionKey(suggestionId: string, authorId: string): string {
  return `${suggestionId}\0${authorId}`;
}

export type SuggestionAuthorKind = "user" | "agent";

export interface SuggestionAttrs {
  suggestionId: string;
  authorId: string;
  authorName: string;
  authorKind: SuggestionAuthorKind;
  createdAt: string;
}

export type SuggestionKind = "insert" | "delete" | "replace";

export interface SuggestionItem {
  suggestionId: string;
  authorId: string;
  authorName: string;
  authorKind: SuggestionAuthorKind;
  createdAt: string;
  kind: SuggestionKind;
  deletedText: string;
  insertedText: string;
  /** Start ProseMirror position of the first mark belonging to this suggestion. */
  from: number;
  /** End ProseMirror position of the last mark belonging to this suggestion. */
  to: number;
}

export function isSuggestionMark(mark: Mark): boolean {
  return (
    mark.type.name === SUGGESTION_INSERT_MARK ||
    mark.type.name === SUGGESTION_DELETE_MARK
  );
}

export function suggestionAttrsOf(mark: Mark): SuggestionAttrs | null {
  if (!isSuggestionMark(mark)) return null;
  const a = mark.attrs as Record<string, unknown>;
  if (
    !isAllowedSuggestionId(a.suggestionId) ||
    !isAllowedAuthorId(a.authorId) ||
    !isAllowedAuthorName(a.authorName ?? "") ||
    !isAllowedAuthorKind(a.authorKind ?? "user") ||
    !isAllowedCreatedAt(a.createdAt ?? "")
  ) {
    return null;
  }
  return {
    suggestionId: a.suggestionId,
    authorId: a.authorId,
    authorName: (a.authorName as string) ?? "",
    authorKind: (a.authorKind as SuggestionAuthorKind) ?? "user",
    createdAt: (a.createdAt as string) ?? "",
  };
}

/**
 * Scan a ProseMirror doc in document order and group all `suggestionInsert` and
 * `suggestionDelete` ranges by `(suggestionId, authorId)`.
 */
export function extractSuggestions(doc: PMNode): SuggestionItem[] {
  const byKey = new Map<
    string,
    {
      attrs: SuggestionAttrs;
      deletedParts: string[];
      insertedParts: string[];
      from: number;
      to: number;
    }
  >();

  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return true;
    const ins = node.marks.find((m) => m.type.name === SUGGESTION_INSERT_MARK);
    const del = node.marks.find((m) => m.type.name === SUGGESTION_DELETE_MARK);
    const mark = ins ?? del;
    if (!mark) return true;
    const attrs = suggestionAttrsOf(mark);
    if (!attrs) return true;
    const end = pos + node.nodeSize;
    const key = suggestionKey(attrs.suggestionId, attrs.authorId);
    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        attrs,
        deletedParts: [],
        insertedParts: [],
        from: pos,
        to: end,
      };
      byKey.set(key, entry);
    } else {
      entry.from = Math.min(entry.from, pos);
      entry.to = Math.max(entry.to, end);
      if (!entry.attrs.authorName && attrs.authorName) {
        entry.attrs = { ...entry.attrs, authorName: attrs.authorName };
      }
      if (!entry.attrs.createdAt && attrs.createdAt) {
        entry.attrs = { ...entry.attrs, createdAt: attrs.createdAt };
      }
    }
    if (ins) entry.insertedParts.push(node.text);
    if (del) entry.deletedParts.push(node.text);
    return true;
  });

  const out: SuggestionItem[] = [];
  for (const {
    attrs,
    deletedParts,
    insertedParts,
    from,
    to,
  } of byKey.values()) {
    const deletedText = deletedParts.join("");
    const insertedText = insertedParts.join("");
    if (!deletedText && !insertedText) continue;
    const kind: SuggestionKind =
      deletedText && insertedText
        ? "replace"
        : insertedText
          ? "insert"
          : "delete";
    out.push({
      ...attrs,
      kind,
      deletedText,
      insertedText,
      from,
      to,
    });
  }
  return out;
}

/**
 * Accept a suggestion inside ONE ProseMirror transform:
 * - removes `suggestionInsert` marks matching `suggestionId` (commits text)
 * - deletes all `suggestionDelete` ranges matching `suggestionId`
 * Returns true if any change was made.
 */
export function applyAcceptSuggestion(
  tr: SuggestionTransformLike,
  suggestionId: string,
  schema: Schema = tr.doc.type.schema,
  authorId?: string,
): boolean {
  const insType = schema.marks[SUGGESTION_INSERT_MARK];
  const delType = schema.marks[SUGGESTION_DELETE_MARK];
  if (!insType || !delType) return false;

  const insRanges: { from: number; to: number; mark: Mark }[] = [];
  const delRanges: { from: number; to: number }[] = [];

  tr.doc.descendants((node, pos) => {
    if (!node.isText) return true;
    const end = pos + node.nodeSize;
    for (const m of node.marks) {
      if (m.attrs.suggestionId !== suggestionId) continue;
      if (authorId !== undefined && m.attrs.authorId !== authorId) continue;
      if (m.type === insType) insRanges.push({ from: pos, to: end, mark: m });
      else if (m.type === delType) delRanges.push({ from: pos, to: end });
    }
    return true;
  });

  if (insRanges.length === 0 && delRanges.length === 0) return false;

  // Step 1: unwrap insertions (preserves positions for step 2).
  for (const r of insRanges) {
    tr.removeMark(r.from, r.to, r.mark);
  }
  // Step 2: delete marked deletions in reverse document order.
  for (let i = delRanges.length - 1; i >= 0; i--) {
    const r = delRanges[i];
    if (r) tr.delete(r.from, r.to);
  }
  return true;
}

/**
 * Reject (or withdraw) a suggestion inside ONE ProseMirror transform:
 * - removes `suggestionDelete` marks matching `suggestionId` (restores prose)
 * - deletes all `suggestionInsert` ranges matching `suggestionId`
 * Returns true if any change was made.
 */
export function applyRejectSuggestion(
  tr: SuggestionTransformLike,
  suggestionId: string,
  schema: Schema = tr.doc.type.schema,
  authorId?: string,
): boolean {
  const insType = schema.marks[SUGGESTION_INSERT_MARK];
  const delType = schema.marks[SUGGESTION_DELETE_MARK];
  if (!insType || !delType) return false;

  const delRanges: { from: number; to: number; mark: Mark }[] = [];
  const insRanges: { from: number; to: number }[] = [];

  tr.doc.descendants((node, pos) => {
    if (!node.isText) return true;
    const end = pos + node.nodeSize;
    for (const m of node.marks) {
      if (m.attrs.suggestionId !== suggestionId) continue;
      if (authorId !== undefined && m.attrs.authorId !== authorId) continue;
      if (m.type === delType) delRanges.push({ from: pos, to: end, mark: m });
      else if (m.type === insType) insRanges.push({ from: pos, to: end });
    }
    return true;
  });

  if (delRanges.length === 0 && insRanges.length === 0) return false;

  // Step 1: unwrap deletions (preserves positions for step 2).
  for (const r of delRanges) {
    tr.removeMark(r.from, r.to, r.mark);
  }
  // Step 2: delete marked insertions in reverse document order.
  for (let i = insRanges.length - 1; i >= 0; i--) {
    const r = insRanges[i];
    if (r) tr.delete(r.from, r.to);
  }
  return true;
}

/**
 * Canonicalize a ProseMirror doc by removing all suggestion marks authored by
 * `authorId`:
 * - drops text nodes carrying `suggestionInsert` with `authorId`
 * - strips `suggestionDelete` marks with `authorId` (leaving all other marks
 *   and committed prose untouched)
 *
 * Adjacent text nodes with equal mark sets are coalesced automatically by
 * `Fragment.fromArray` + `node.copy(...)` so splitting/re-merging text nodes
 * never causes false mismatches.
 */
export function projectDocWithoutAuthor(doc: PMNode, authorId: string): PMNode {
  const stripNode = (node: PMNode): PMNode | null => {
    if (node.isText) {
      const hasOwnInsert = node.marks.some(
        (m) =>
          m.type.name === SUGGESTION_INSERT_MARK &&
          m.attrs.authorId === authorId,
      );
      if (hasOwnInsert) return null;
      const nextMarks = node.marks.filter(
        (m) =>
          !(
            m.type.name === SUGGESTION_DELETE_MARK &&
            m.attrs.authorId === authorId
          ),
      );
      return nextMarks.length === node.marks.length
        ? node
        : node.mark(nextMarks);
    }
    if (node.isLeaf) return node;
    const children: PMNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const child = stripNode(node.child(i));
      if (child) children.push(child);
    }
    // Coalesce adjacent text nodes with identical marks.
    const merged: PMNode[] = [];
    for (const child of children) {
      const prev = merged[merged.length - 1];
      if (
        prev?.isText &&
        child.isText &&
        MarkSetEqual(prev.marks, child.marks)
      ) {
        merged[merged.length - 1] = docSchema.text(
          (prev.text ?? "") + (child.text ?? ""),
          prev.marks,
        );
      } else {
        merged.push(child);
      }
    }
    return node.copy(Fragment.fromArray(merged));
  };
  return stripNode(doc) ?? doc;
}

function MarkSetEqual(a: readonly Mark[], b: readonly Mark[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ma = a[i];
    const mb = b[i];
    if (!ma || !mb || !ma.eq(mb)) return false;
  }
  return true;
}

export type CommenterValidationResult =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Server-side Commenter ACL enforcement (#4142):
 * Verifies that transitioning from `beforeDoc` to `afterDoc` ONLY adds, edits,
 * or withdraws `suggestionInsert` / `suggestionDelete` marks owned by
 * `allowedAuthorId` with the expected `allowedAuthorKind`, and NEVER mutates
 * committed prose, block structure, formatting marks, or any other author's
 * suggestion marks.
 */
export function validateCommenterDocChange(
  beforeDoc: PMNode,
  afterDoc: PMNode,
  allowedAuthorId: string,
  allowedAuthorKind: SuggestionAuthorKind = "user",
): CommenterValidationResult {
  if (!isAllowedAuthorId(allowedAuthorId)) {
    return { ok: false, reason: "invalid_allowed_author" };
  }
  // 1. Collect all suggestionIds already owned by another author (or another
  //    authorKind) so a Commenter can never hijack/collide with another
  //    author's suggestionId.
  const otherAuthorSuggestionIds = new Set<string>();
  const recordOther = (doc: PMNode) => {
    doc.descendants((node) => {
      if (!node.isText) return true;
      for (const m of node.marks) {
        if (!isSuggestionMark(m)) continue;
        const attrs = suggestionAttrsOf(m);
        if (!attrs) continue;
        if (
          attrs.authorId !== allowedAuthorId ||
          attrs.authorKind !== allowedAuthorKind
        ) {
          otherAuthorSuggestionIds.add(attrs.suggestionId);
        }
      }
      return true;
    });
  };
  recordOther(beforeDoc);
  recordOther(afterDoc);

  // 2. Validate every suggestion mark in afterDoc.
  let markError: string | null = null;
  afterDoc.descendants((node) => {
    if (markError || !node.isText) return !markError;
    const sugMarks = node.marks.filter(isSuggestionMark);
    if (sugMarks.length > 1) {
      markError = "overlapping_suggestion_marks";
      return false;
    }
    for (const m of sugMarks) {
      const attrs = suggestionAttrsOf(m);
      if (!attrs) {
        markError = "invalid_suggestion_attrs";
        return false;
      }
      if (attrs.authorId === allowedAuthorId) {
        if (attrs.authorKind !== allowedAuthorKind) {
          markError = "author_kind_mismatch";
          return false;
        }
        if (otherAuthorSuggestionIds.has(attrs.suggestionId)) {
          markError = "suggestion_id_collision";
          return false;
        }
      }
    }
    return true;
  });
  if (markError) return { ok: false, reason: markError };

  // 3. Projected baseline equality: stripping allowedAuthorId's suggestion
  //    marks from beforeDoc and afterDoc must produce the EXACT same document.
  const baseBefore = projectDocWithoutAuthor(beforeDoc, allowedAuthorId);
  const baseAfter = projectDocWithoutAuthor(afterDoc, allowedAuthorId);
  if (!baseBefore.eq(baseAfter)) {
    return { ok: false, reason: "committed_prose_or_other_marks_modified" };
  }
  return { ok: true };
}
