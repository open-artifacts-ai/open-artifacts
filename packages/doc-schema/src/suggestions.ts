import {
  Fragment,
  type Mark,
  type Node as PMNode,
  type Schema,
} from "prosemirror-model";
import {
  DOC_IMAGE_NODE,
  docImageLabel,
  docSchema,
  isAllowedAuthorId,
  isAllowedAuthorKind,
  isAllowedAuthorName,
  isAllowedCreatedAt,
  isAllowedSuggestionId,
  SMART_CHIP_NODE,
  smartChipText,
} from "./schema.ts";

/** Minimal ProseMirror Transform/Transaction shape for accept/reject helpers. */
export interface SuggestionTransformLike {
  readonly doc: PMNode;
  removeMark(from: number, to: number, mark: Mark): unknown;
  delete(from: number, to: number): unknown;
  setNodeMarkup?(
    pos: number,
    type?: null,
    attrs?: Record<string, unknown>,
  ): unknown;
  replaceWith?(from: number, to: number, content: PMNode | Fragment): unknown;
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

/** Image suggestion detail on a card (#4400 S3). */
export interface ImageSuggestionInfo {
  op: "insert" | "delete" | "caption";
  /** The image's alt text, or "image" when it has none. */
  label: string;
  imageId: string | null;
  /** The caption now in the doc (caption op). */
  oldCaption: string;
  /** The proposed caption; "" clears it (caption op). */
  newCaption: string;
}

export interface SuggestionItem {
  suggestionId: string;
  authorId: string;
  authorName: string;
  authorKind: SuggestionAuthorKind;
  createdAt: string;
  kind: SuggestionKind;
  deletedText: string;
  insertedText: string;
  /** Present when the suggestion is on a docImage node. */
  image?: ImageSuggestionInfo;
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

function chipSuggestionOf(
  node: PMNode,
): { type: "insert" | "delete"; attrs: SuggestionAttrs } | null {
  if (node.type.name !== SMART_CHIP_NODE) return null;
  const a = node.attrs as Record<string, unknown>;
  if (a.suggestionType !== "insert" && a.suggestionType !== "delete") {
    return null;
  }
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
    type: a.suggestionType,
    attrs: {
      suggestionId: a.suggestionId,
      authorId: a.authorId,
      authorName: (a.authorName as string) ?? "",
      authorKind: (a.authorKind as SuggestionAuthorKind) ?? "user",
      createdAt: (a.createdAt as string) ?? "",
    },
  };
}

function imageSuggestionOf(
  node: PMNode,
): { type: "insert" | "delete" | "caption"; attrs: SuggestionAttrs } | null {
  if (node.type.name !== DOC_IMAGE_NODE) return null;
  const a = node.attrs as Record<string, unknown>;
  if (
    a.suggestionType !== "insert" &&
    a.suggestionType !== "delete" &&
    a.suggestionType !== "caption"
  ) {
    return null;
  }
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
    type: a.suggestionType,
    attrs: {
      suggestionId: a.suggestionId,
      authorId: a.authorId,
      authorName: (a.authorName as string) ?? "",
      authorKind: (a.authorKind as SuggestionAuthorKind) ?? "user",
      createdAt: (a.createdAt as string) ?? "",
    },
  };
}

function clearImageSuggestionAttrs(
  attrs: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...clearChipSuggestionAttrs(attrs),
    pendingCaption: null,
  };
}

function imageMatches(
  node: PMNode,
  suggestionId: string,
  authorId: string | undefined,
): ReturnType<typeof imageSuggestionOf> {
  const sug = imageSuggestionOf(node);
  if (
    sug &&
    sug.attrs.suggestionId === suggestionId &&
    (authorId === undefined || sug.attrs.authorId === authorId)
  ) {
    return sug;
  }
  return null;
}

/** The caption a caption suggestion proposes: null clears it. */
function pendingCaptionOf(node: PMNode): string | null {
  const pc = node.attrs.pendingCaption;
  return typeof pc === "string" && pc.trim() ? pc : null;
}

function clearChipSuggestionAttrs(
  attrs: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...attrs,
    suggestionType: null,
    suggestionId: null,
    authorId: null,
    authorName: "",
    authorKind: "user",
    createdAt: "",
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
      image?: ImageSuggestionInfo;
    }
  >();

  const record = (
    kind: "insert" | "delete",
    attrs: SuggestionAttrs,
    text: string,
    pos: number,
    end: number,
  ) => {
    if (!text) return;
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
    if (kind === "insert") entry.insertedParts.push(text);
    else entry.deletedParts.push(text);
  };

  doc.descendants((node, pos) => {
    if (node.type.name === DOC_IMAGE_NODE) {
      const imgSug = imageSuggestionOf(node);
      if (imgSug) {
        const caption =
          (typeof node.attrs.caption === "string" && node.attrs.caption) ||
          (typeof node.attrs.alt === "string" ? node.attrs.alt : "");
        const info: ImageSuggestionInfo = {
          op: imgSug.type,
          label: docImageLabel(node.attrs),
          imageId:
            typeof node.attrs.imageId === "string" ? node.attrs.imageId : null,
          oldCaption: caption,
          newCaption: pendingCaptionOf(node) ?? "",
        };
        byKey.set(
          suggestionKey(imgSug.attrs.suggestionId, imgSug.attrs.authorId),
          {
            attrs: imgSug.attrs,
            deletedParts:
              imgSug.type === "delete"
                ? [info.label]
                : imgSug.type === "caption"
                  ? [info.oldCaption]
                  : [],
            insertedParts:
              imgSug.type === "insert"
                ? [info.label]
                : imgSug.type === "caption"
                  ? [info.newCaption]
                  : [],
            from: pos,
            to: pos + node.nodeSize,
            image: info,
          },
        );
      }
      return false;
    }
    if (node.type.name === SMART_CHIP_NODE) {
      const chipSug = chipSuggestionOf(node);
      if (chipSug) {
        record(
          chipSug.type,
          chipSug.attrs,
          smartChipText(node.attrs),
          pos,
          pos + node.nodeSize,
        );
      }
      return true;
    }
    if (!node.isText || !node.text) return true;
    const ins = node.marks.find((m) => m.type.name === SUGGESTION_INSERT_MARK);
    const del = node.marks.find((m) => m.type.name === SUGGESTION_DELETE_MARK);
    const mark = ins ?? del;
    if (!mark) return true;
    const attrs = suggestionAttrsOf(mark);
    if (!attrs) return true;
    record(
      ins ? "insert" : "delete",
      attrs,
      node.text,
      pos,
      pos + node.nodeSize,
    );
    return true;
  });

  const out: SuggestionItem[] = [];
  for (const {
    attrs,
    deletedParts,
    insertedParts,
    from,
    to,
    image,
  } of byKey.values()) {
    const deletedText = deletedParts.join("");
    const insertedText = insertedParts.join("");
    if (!image && !deletedText && !insertedText) continue;
    const kind: SuggestionKind = image
      ? image.op === "insert"
        ? "insert"
        : image.op === "delete"
          ? "delete"
          : "replace"
      : deletedText && insertedText
        ? "replace"
        : insertedText
          ? "insert"
          : "delete";
    out.push({
      ...attrs,
      kind,
      deletedText,
      insertedText,
      ...(image ? { image } : {}),
      from,
      to,
    });
  }
  return out;
}

function isFullyMarkedSubtree(
  node: PMNode,
  kind: "insert" | "delete",
  suggestionId: string,
  authorId?: string,
): boolean {
  const targetMark =
    kind === "insert" ? SUGGESTION_INSERT_MARK : SUGGESTION_DELETE_MARK;
  let matched = false;
  let allMatch = true;
  node.descendants((child) => {
    if (!allMatch) return false;
    if (child.type.name === DOC_IMAGE_NODE) {
      const imgSug = imageSuggestionOf(child);
      if (
        imgSug &&
        imgSug.type === kind &&
        imgSug.attrs.suggestionId === suggestionId &&
        (authorId === undefined || imgSug.attrs.authorId === authorId)
      ) {
        matched = true;
        return true;
      }
      allMatch = false;
      return false;
    }
    if (child.type.name === SMART_CHIP_NODE) {
      const chipSug = chipSuggestionOf(child);
      if (
        chipSug &&
        chipSug.type === kind &&
        chipSug.attrs.suggestionId === suggestionId &&
        (authorId === undefined || chipSug.attrs.authorId === authorId)
      ) {
        matched = true;
        return true;
      }
      allMatch = false;
      return false;
    }
    if (child.isText) {
      const hasMark = child.marks.some(
        (m) =>
          m.type.name === targetMark &&
          m.attrs.suggestionId === suggestionId &&
          (authorId === undefined || m.attrs.authorId === authorId),
      );
      if (hasMark) {
        matched = true;
        return true;
      }
      allMatch = false;
      return false;
    }
    if (child.type.name === "footnoteRef") {
      allMatch = false;
      return false;
    }
    if (
      (child.type.name === "tableCell" || child.type.name === "tableHeader") &&
      !hasMarkableCellContent(child)
    ) {
      allMatch = false;
      return false;
    }
    if ((child.isBlock && child.isLeaf) || child.type.spec.code) {
      allMatch = false;
      return false;
    }
    return true;
  });
  return matched && allMatch;
}

function hasMarkableCellContent(cell: PMNode): boolean {
  let found = false;
  cell.descendants((n) => {
    if (found) return false;
    if (
      (n.isText && (n.text?.length ?? 0) > 0) ||
      n.type.name === SMART_CHIP_NODE
    ) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

const LIST_NODE_NAMES = new Set(["bulletList", "orderedList", "taskList"]);

function childMatchesSuggestion(
  child: PMNode,
  kind: "insert" | "delete",
  suggestionId: string,
  authorId?: string,
): boolean {
  if (child.type.name === SMART_CHIP_NODE) {
    const chipSug = chipSuggestionOf(child);
    return (
      chipSug !== null &&
      chipSug.type === kind &&
      chipSug.attrs.suggestionId === suggestionId &&
      (authorId === undefined || chipSug.attrs.authorId === authorId)
    );
  }
  if (!child.isText) return false;
  const targetMark =
    kind === "insert" ? SUGGESTION_INSERT_MARK : SUGGESTION_DELETE_MARK;
  return child.marks.some(
    (m) =>
      m.type.name === targetMark &&
      m.attrs.suggestionId === suggestionId &&
      (authorId === undefined || m.attrs.authorId === authorId),
  );
}

/**
 * Collect `hardBreak` nodes inside `textblock` strictly bounded on both sides
 * by children belonging to `(kind, suggestionId, authorId)` so Reject/Accept
 * leaves zero stray `<hardBreak>` residue.
 */
function collectSandwichedHardBreaks(
  textblock: PMNode,
  contentStart: number,
  kind: "insert" | "delete",
  suggestionId: string,
  authorId?: string,
): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  const count = textblock.childCount;
  if (count < 3) return out;
  const positions: number[] = [];
  let offset = contentStart;
  for (let i = 0; i < count; i++) {
    positions.push(offset);
    offset += textblock.child(i).nodeSize;
  }
  let i = 0;
  while (i < count) {
    if (textblock.child(i).type.name !== "hardBreak") {
      i++;
      continue;
    }
    let j = i;
    while (j < count && textblock.child(j).type.name === "hardBreak") {
      j++;
    }
    if (
      i > 0 &&
      j < count &&
      childMatchesSuggestion(
        textblock.child(i - 1),
        kind,
        suggestionId,
        authorId,
      ) &&
      childMatchesSuggestion(textblock.child(j), kind, suggestionId, authorId)
    ) {
      for (let k = i; k < j; k++) {
        const from = positions[k] as number;
        out.push({ from, to: from + textblock.child(k).nodeSize });
      }
    }
    i = j;
  }
  return out;
}

/**
 * Accept a suggestion inside ONE ProseMirror transform:
 * - removes `suggestionInsert` marks matching `suggestionId` (commits text)
 * - deletes all `suggestionDelete` ranges matching `suggestionId`
 *   (and removes whole top-level blocks / list items that become empty)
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
  const insChips: { pos: number; attrs: Record<string, unknown> }[] = [];
  const delRanges: { from: number; to: number; replacement?: PMNode }[] = [];
  let remainingTopBlocks = tr.doc.childCount;
  const listRemaining = new Map<PMNode, number>();

  tr.doc.descendants((node, pos, parent) => {
    if (
      parent === tr.doc &&
      isFullyMarkedSubtree(node, "delete", suggestionId, authorId)
    ) {
      if (remainingTopBlocks > 1) {
        delRanges.push({ from: pos, to: pos + node.nodeSize });
        remainingTopBlocks--;
        return false;
      }
      if (
        tr.replaceWith &&
        schema.nodes.paragraph &&
        node.type !== schema.nodes.paragraph
      ) {
        delRanges.push({
          from: pos,
          to: pos + node.nodeSize,
          replacement: schema.nodes.paragraph.create(),
        });
        return false;
      }
    }
    if (parent && LIST_NODE_NAMES.has(parent.type.name)) {
      const rem = listRemaining.get(parent) ?? parent.childCount;
      if (
        rem > 1 &&
        isFullyMarkedSubtree(node, "delete", suggestionId, authorId)
      ) {
        delRanges.push({ from: pos, to: pos + node.nodeSize });
        listRemaining.set(parent, rem - 1);
        return false;
      }
    }
    if (node.isTextblock) {
      for (const hb of collectSandwichedHardBreaks(
        node,
        pos + 1,
        "delete",
        suggestionId,
        authorId,
      )) {
        delRanges.push(hb);
      }
    }
    if (node.type.name === DOC_IMAGE_NODE) {
      const imgSug = imageMatches(node, suggestionId, authorId);
      if (imgSug?.type === "insert") {
        insChips.push({ pos, attrs: clearImageSuggestionAttrs(node.attrs) });
      } else if (imgSug?.type === "caption") {
        const nextCaption = pendingCaptionOf(node);
        insChips.push({
          pos,
          attrs: {
            ...clearImageSuggestionAttrs(node.attrs),
            caption: nextCaption,
            alt: nextCaption,
          },
        });
      } else if (imgSug?.type === "delete") {
        if (
          parent === tr.doc &&
          remainingTopBlocks <= 1 &&
          tr.replaceWith &&
          schema.nodes.paragraph
        ) {
          delRanges.push({
            from: pos,
            to: pos + node.nodeSize,
            replacement: schema.nodes.paragraph.create(),
          });
        } else {
          delRanges.push({ from: pos, to: pos + node.nodeSize });
          if (parent === tr.doc) remainingTopBlocks--;
        }
      }
      return false;
    }
    if (node.type.name === SMART_CHIP_NODE) {
      const chipSug = chipSuggestionOf(node);
      if (
        chipSug &&
        chipSug.attrs.suggestionId === suggestionId &&
        (authorId === undefined || chipSug.attrs.authorId === authorId)
      ) {
        if (chipSug.type === "insert") {
          insChips.push({ pos, attrs: clearChipSuggestionAttrs(node.attrs) });
        } else {
          delRanges.push({ from: pos, to: pos + node.nodeSize });
        }
      }
      return true;
    }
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

  if (
    insRanges.length === 0 &&
    insChips.length === 0 &&
    delRanges.length === 0
  ) {
    return false;
  }

  // Step 1: unwrap insertions (preserves positions for step 2).
  for (const r of insRanges) {
    tr.removeMark(r.from, r.to, r.mark);
  }
  for (const c of insChips) {
    tr.setNodeMarkup?.(c.pos, null, c.attrs);
  }
  // Step 2: delete marked deletions in reverse document order.
  delRanges.sort((a, b) => a.from - b.from);
  for (let i = delRanges.length - 1; i >= 0; i--) {
    const r = delRanges[i];
    if (!r) continue;
    if (r.replacement && tr.replaceWith) {
      tr.replaceWith(r.from, r.to, r.replacement);
    } else {
      tr.delete(r.from, r.to);
    }
  }
  return true;
}

/**
 * Reject (or withdraw) a suggestion inside ONE ProseMirror transform:
 * - removes `suggestionDelete` marks matching `suggestionId` (restores prose)
 * - deletes all `suggestionInsert` ranges matching `suggestionId`
 *   (and removes whole top-level blocks / list items that become empty)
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
  const delChips: { pos: number; attrs: Record<string, unknown> }[] = [];
  const insRanges: { from: number; to: number; replacement?: PMNode }[] = [];
  let remainingTopBlocks = tr.doc.childCount;
  const listRemaining = new Map<PMNode, number>();

  tr.doc.descendants((node, pos, parent) => {
    if (
      parent === tr.doc &&
      isFullyMarkedSubtree(node, "insert", suggestionId, authorId)
    ) {
      if (remainingTopBlocks > 1) {
        insRanges.push({ from: pos, to: pos + node.nodeSize });
        remainingTopBlocks--;
        return false;
      }
      if (
        tr.replaceWith &&
        schema.nodes.paragraph &&
        node.type !== schema.nodes.paragraph
      ) {
        insRanges.push({
          from: pos,
          to: pos + node.nodeSize,
          replacement: schema.nodes.paragraph.create(),
        });
        return false;
      }
    }
    if (parent && LIST_NODE_NAMES.has(parent.type.name)) {
      const rem = listRemaining.get(parent) ?? parent.childCount;
      if (
        rem > 1 &&
        isFullyMarkedSubtree(node, "insert", suggestionId, authorId)
      ) {
        insRanges.push({ from: pos, to: pos + node.nodeSize });
        listRemaining.set(parent, rem - 1);
        return false;
      }
    }
    if (node.isTextblock) {
      for (const hb of collectSandwichedHardBreaks(
        node,
        pos + 1,
        "insert",
        suggestionId,
        authorId,
      )) {
        insRanges.push(hb);
      }
    }
    if (node.type.name === DOC_IMAGE_NODE) {
      const imgSug = imageMatches(node, suggestionId, authorId);
      if (imgSug?.type === "delete" || imgSug?.type === "caption") {
        delChips.push({ pos, attrs: clearImageSuggestionAttrs(node.attrs) });
      } else if (imgSug?.type === "insert") {
        if (
          parent === tr.doc &&
          remainingTopBlocks <= 1 &&
          tr.replaceWith &&
          schema.nodes.paragraph
        ) {
          insRanges.push({
            from: pos,
            to: pos + node.nodeSize,
            replacement: schema.nodes.paragraph.create(),
          });
        } else {
          insRanges.push({ from: pos, to: pos + node.nodeSize });
          if (parent === tr.doc) remainingTopBlocks--;
        }
      }
      return false;
    }
    if (node.type.name === SMART_CHIP_NODE) {
      const chipSug = chipSuggestionOf(node);
      if (
        chipSug &&
        chipSug.attrs.suggestionId === suggestionId &&
        (authorId === undefined || chipSug.attrs.authorId === authorId)
      ) {
        if (chipSug.type === "delete") {
          delChips.push({ pos, attrs: clearChipSuggestionAttrs(node.attrs) });
        } else {
          insRanges.push({ from: pos, to: pos + node.nodeSize });
        }
      }
      return true;
    }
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

  if (
    delRanges.length === 0 &&
    delChips.length === 0 &&
    insRanges.length === 0
  ) {
    return false;
  }

  // Step 1: unwrap deletions (preserves positions for step 2).
  for (const r of delRanges) {
    tr.removeMark(r.from, r.to, r.mark);
  }
  for (const c of delChips) {
    tr.setNodeMarkup?.(c.pos, null, c.attrs);
  }
  // Step 2: delete marked insertions in reverse document order.
  insRanges.sort((a, b) => a.from - b.from);
  for (let i = insRanges.length - 1; i >= 0; i--) {
    const r = insRanges[i];
    if (!r) continue;
    if (r.replacement && tr.replaceWith) {
      tr.replaceWith(r.from, r.to, r.replacement);
    } else {
      tr.delete(r.from, r.to);
    }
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
    if (node.type.name === DOC_IMAGE_NODE) {
      const imgSug = imageSuggestionOf(node);
      if (imgSug && imgSug.attrs.authorId === authorId) {
        if (imgSug.type === "insert") return null;
        return node.type.create(clearImageSuggestionAttrs(node.attrs));
      }
      return node;
    }
    if (node.type.name === SMART_CHIP_NODE) {
      const chipSug = chipSuggestionOf(node);
      if (chipSug && chipSug.attrs.authorId === authorId) {
        if (chipSug.type === "insert") return null;
        return node.type.create(clearChipSuggestionAttrs(node.attrs));
      }
      return node;
    }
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

const DOC_IMAGE_SRC_PATH_RE =
  /^\/api\/v1\/artifacts\/[\w-]{1,64}\/doc\/images\/([\w-]{1,64})$/;

/**
 * A commenter's own image suggestion must be well shaped: an insert is a
 * complete image (an imageId, and a src that is that image's route or none,
 * never an outside URL), a caption suggestion carries its proposal, and a
 * delete carries nothing else.
 */
function imageSuggestionShapeError(
  node: PMNode,
  type: "insert" | "delete" | "caption",
): string | null {
  const a = node.attrs as Record<string, unknown>;
  if (type === "caption") {
    return typeof a.pendingCaption === "string"
      ? null
      : "invalid_image_suggestion";
  }
  if (a.pendingCaption !== null && a.pendingCaption !== undefined) {
    return "invalid_image_suggestion";
  }
  if (type === "insert") {
    if (typeof a.imageId !== "string" || !a.imageId) {
      return "invalid_image_suggestion";
    }
    if (a.src !== null && a.src !== undefined) {
      const m =
        typeof a.src === "string" ? DOC_IMAGE_SRC_PATH_RE.exec(a.src) : null;
      if (!m || m[1] !== a.imageId) return "invalid_image_suggestion";
    }
  }
  return null;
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
      if (node.type.name === DOC_IMAGE_NODE) {
        const imgSug = imageSuggestionOf(node);
        if (
          imgSug &&
          (imgSug.attrs.authorId !== allowedAuthorId ||
            imgSug.attrs.authorKind !== allowedAuthorKind)
        ) {
          otherAuthorSuggestionIds.add(imgSug.attrs.suggestionId);
        }
        return false;
      }
      if (node.type.name === SMART_CHIP_NODE) {
        const chipSug = chipSuggestionOf(node);
        if (
          chipSug &&
          (chipSug.attrs.authorId !== allowedAuthorId ||
            chipSug.attrs.authorKind !== allowedAuthorKind)
        ) {
          otherAuthorSuggestionIds.add(chipSug.attrs.suggestionId);
        }
        return true;
      }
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

  // 2. Validate every suggestion mark (and smartChip suggestion attrs) in afterDoc.
  let markError: string | null = null;
  afterDoc.descendants((node) => {
    if (markError) return false;
    if (node.type.name === DOC_IMAGE_NODE) {
      const a = node.attrs as Record<string, unknown>;
      if (a.suggestionType !== null && a.suggestionType !== undefined) {
        const imgSug = imageSuggestionOf(node);
        if (!imgSug) {
          markError = "invalid_suggestion_attrs";
          return false;
        }
        if (imgSug.attrs.authorId === allowedAuthorId) {
          if (imgSug.attrs.authorKind !== allowedAuthorKind) {
            markError = "author_kind_mismatch";
            return false;
          }
          if (otherAuthorSuggestionIds.has(imgSug.attrs.suggestionId)) {
            markError = "suggestion_id_collision";
            return false;
          }
          const bad = imageSuggestionShapeError(node, imgSug.type);
          if (bad) {
            markError = bad;
            return false;
          }
        }
      }
      return false;
    }
    if (node.type.name === SMART_CHIP_NODE) {
      const a = node.attrs as Record<string, unknown>;
      if (a.suggestionType !== null && a.suggestionType !== undefined) {
        const chipSug = chipSuggestionOf(node);
        if (!chipSug) {
          markError = "invalid_suggestion_attrs";
          return false;
        }
        if (chipSug.attrs.authorId === allowedAuthorId) {
          if (chipSug.attrs.authorKind !== allowedAuthorKind) {
            markError = "author_kind_mismatch";
            return false;
          }
          if (otherAuthorSuggestionIds.has(chipSug.attrs.suggestionId)) {
            markError = "suggestion_id_collision";
            return false;
          }
        }
      }
      return true;
    }
    if (!node.isText) return true;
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
