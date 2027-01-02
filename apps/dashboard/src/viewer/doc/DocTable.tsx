import {
  isAllowedTableAlign,
  isAllowedTableWidth,
  MAX_TABLE_WIDTH_PX,
  MIN_TABLE_WIDTH_PX,
  normalizeTableWidth,
  parseTableWidthPx,
  type TableAlign,
  type TableWidth,
} from "@oa/doc-schema";
import { type Editor, Extension, Node } from "@tiptap/core";
import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import {
  addColumnAfter,
  addRowAfter,
  CellSelection,
  deleteColumn,
  deleteRow,
  deleteTable,
  goToNextCell,
  isInTable,
  selectedRect,
  TableMap,
  tableEditing,
} from "@tiptap/pm/tables";
import {
  Decoration,
  DecorationSet,
  type EditorView,
  type NodeView,
} from "@tiptap/pm/view";
import type { MutableRefObject } from "react";
import * as Y from "yjs";
import { toast } from "../../layout/toast";

export const DOC_TABLE_REFRESH_META = "oaDocTableRefresh$";
export const DOC_TABLE_CLOSE_WIDTH_MENU_EVENT = "oa-doc-table-close-width-menu";
export const DOC_TABLE_WIDTH_SAVE_ERROR_MSG =
  "Couldn’t save table width. Try again.";
const DOC_TABLE_WIDTH_ERROR_TOAST_ID = "oa-table-width-save-error";
const DOC_TABLE_WIDTH_PENDING_META = "oaDocTableWidthPending$";
const DOC_TABLE_DELETED_META = "oaDocTableDeleted$";
const docTableDecoKey = new PluginKey("oaDocTableDecorations");
const docTableViewerGuardKey = new PluginKey("oaDocTableViewerGuard");

export interface PendingTableWidthEntry {
  /**
   * True Yjs `Y.XmlElement` identity when backed by Collaboration/y-prosemirror.
   * When present, ONLY this exact Yjs element is ever matched or rolled back,
   * so a newly inserted replacement table at the same ordinal is never touched.
   */
  yElement: Y.XmlElement | null;
  /** Live ProseMirror position (used when running without Yjs). */
  pos: number;
  /** Last server-acknowledged width before the first un-ACKed edit on this table. */
  ackWidth: TableWidth;
  /** Most recent width observed on this table (local edit or local Undo/Redo). */
  lastObservedWidth: TableWidth;
}

type PendingTableWidthMeta =
  | { kind: "clear" }
  | { kind: "retire"; elements: readonly Y.XmlElement[] }
  | {
      kind: "record";
      yElement: Y.XmlElement | null;
      pos: number;
      previousWidth: TableWidth;
      nextWidth: TableWidth;
    };

const docTableWidthPendingKey = new PluginKey<PendingTableWidthEntry[]>(
  "oaDocTableWidthPending",
);

interface YSyncStateLike {
  type?: Y.XmlFragment;
  binding?: {
    mapping?: Map<unknown, unknown>;
  };
}

interface YSyncPluginInfo {
  frag: Y.XmlFragment;
  key: PluginKey | undefined;
}

function getYSyncPluginInfo(state: EditorState): YSyncPluginInfo | null {
  for (const plugin of state.plugins) {
    const st = plugin.getState(state) as YSyncStateLike | undefined;
    if (
      st?.type instanceof Y.XmlFragment &&
      st.binding?.mapping instanceof Map
    ) {
      return {
        frag: st.type,
        key: plugin.spec.key as PluginKey | undefined,
      };
    }
  }
  return null;
}

function getYSyncFragment(state: EditorState): Y.XmlFragment | null {
  return getYSyncPluginInfo(state)?.frag ?? null;
}

/** Walk a ProseMirror tree in lockstep with its bound Yjs XmlFragment/XmlElement. */
function walkBoundYElements(
  pmParent: PMNode,
  yParent: Y.XmlFragment | Y.XmlElement,
  contentStart: number,
  visit: (pmNode: PMNode, yEl: Y.XmlElement, pos: number) => boolean,
): boolean {
  const yChildren = yParent.toArray();
  let pos = contentStart;
  let yi = 0;
  for (let i = 0; i < pmParent.childCount; i++) {
    const child = pmParent.child(i);
    if (child.isText) {
      pos += child.nodeSize;
      continue;
    }
    while (yi < yChildren.length && !(yChildren[yi] instanceof Y.XmlElement)) {
      yi++;
    }
    const yChild = yChildren[yi];
    if (yChild instanceof Y.XmlElement) {
      yi++;
      if (visit(child, yChild, pos)) return true;
      if (!child.isLeaf && !child.isTextblock) {
        if (walkBoundYElements(child, yChild, pos + 1, visit)) return true;
      }
    }
    pos += child.nodeSize;
  }
  return false;
}

function findYElementAtTablePos(
  state: EditorState,
  tablePos: number,
): Y.XmlElement | null {
  const frag = getYSyncFragment(state);
  if (!frag) return null;
  let found: Y.XmlElement | null = null;
  walkBoundYElements(state.doc, frag, 0, (pmNode, yEl, pos) => {
    if (
      pos === tablePos &&
      pmNode.type.name === "table" &&
      yEl.nodeName === "table"
    ) {
      found = yEl;
      return true;
    }
    return false;
  });
  return found;
}

function findTablePosForYElement(
  state: EditorState,
  targetYEl: Y.XmlElement,
): number | null {
  const frag = getYSyncFragment(state);
  if (!frag) return null;
  let foundPos: number | null = null;
  walkBoundYElements(state.doc, frag, 0, (pmNode, yEl, pos) => {
    if (yEl === targetYEl && pmNode.type.name === "table") {
      foundPos = pos;
      return true;
    }
    return false;
  });
  return foundPos;
}

/** Read pending un-ACKed table width entries tracked by ProseMirror plugin state (#6207). */
export function getPendingTableWidths(
  state: EditorState,
): readonly PendingTableWidthEntry[] {
  return docTableWidthPendingKey.getState(state) ?? [];
}

/** Clear tracked un-ACKed table width entries once the room confirms saves (#6207). */
export function clearPendingTableWidths(editor: Editor): void {
  if (editor.isDestroyed) return;
  if (getPendingTableWidths(editor.state).length === 0) return;
  editor.view.dispatch(
    editor.state.tr
      .setMeta(DOC_TABLE_WIDTH_PENDING_META, { kind: "clear" })
      .setMeta("addToHistory", false),
  );
}

/**
 * Roll back every un-ACKed optimistic table width edit to its last acknowledged
 * width using true Yjs `Y.XmlElement` identity (or strict StepMap mapping when
 * non-Yjs). Never touches replacement tables and never throws RangeError on
 * shifted or deleted tables. Returns true when at least one edit was rolled back.
 */
export function rollbackPendingTableWidths(editor: Editor): boolean {
  if (editor.isDestroyed) return false;
  const entries = getPendingTableWidths(editor.state);
  if (entries.length === 0) return false;

  const { doc } = editor.state;
  const tr = editor.state.tr
    .setMeta(DOC_TABLE_WIDTH_PENDING_META, { kind: "clear" })
    .setMeta("addToHistory", false);

  let rolledBackAny = false;
  for (const entry of entries) {
    const pos =
      entry.yElement !== null
        ? findTablePosForYElement(editor.state, entry.yElement)
        : entry.pos;
    if (pos === null || pos < 0 || pos >= doc.content.size) continue;
    const node = doc.nodeAt(pos);
    if (node?.type.name !== "table") continue;
    if (normalizeTableWidth(node.attrs.width) === entry.ackWidth) continue;
    tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      width: entry.ackWidth,
    });
    rolledBackAny = true;
  }

  editor.view.dispatch(tr);
  return rolledBackAny;
}
interface UndoBannerEntry {
  tableIndex: number;
  pos: number;
  node: PMNode | null;
}

interface DeletedTableBannerState {
  visiblePos: number | null;
  undoStack: UndoBannerEntry[];
  redoStack: number[];
}

const EMPTY_BANNER_STATE: DeletedTableBannerState = {
  visiblePos: null,
  undoStack: [],
  redoStack: [],
};

const docTableDeletedBannerKey = new PluginKey<DeletedTableBannerState>(
  "oaDocTableDeletedBanner",
);

interface YUndoManagerLike {
  stopCapturing?: () => void;
  undoing?: boolean;
  redoing?: boolean;
}

function getYUndoManager(state: EditorState): YUndoManagerLike | null {
  for (const plugin of state.plugins) {
    const st = plugin.getState(state) as
      | { undoManager?: YUndoManagerLike }
      | undefined;
    if (st?.undoManager) return st.undoManager;
  }
  return null;
}

/** Flush the active Yjs UndoManager capture window so structural table edits stay isolated undo steps. */
function stopUndoCapturing(editor: Editor): void {
  const um = getYUndoManager(editor.state);
  if (typeof um?.stopCapturing === "function") {
    um.stopCapturing();
  }
}

interface TableEntry {
  pos: number;
  node: PMNode;
}

function collectTables(doc: PMNode): TableEntry[] {
  const entries: TableEntry[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "table") {
      entries.push({ pos, node });
      return false;
    }
    return true;
  });
  return entries;
}

function clampMappedPos(
  pos: number,
  tr: Transaction,
  doc: PMNode,
  assoc: -1 | 1 = -1,
): number {
  return Math.max(0, Math.min(tr.mapping.map(pos, assoc), doc.content.size));
}

function mapUndoStackPositions(
  stack: readonly UndoBannerEntry[],
  tr: Transaction,
  doc: PMNode,
  assoc: -1 | 1 = -1,
): UndoBannerEntry[] {
  return stack.map((entry) => ({
    tableIndex: entry.tableIndex,
    pos: clampMappedPos(entry.pos, tr, doc, assoc),
    node: entry.node,
  }));
}

interface TopBlockEntry {
  start: number;
  end: number;
  node: PMNode;
}

function collectTopBlocks(doc: PMNode): TopBlockEntry[] {
  const blocks: TopBlockEntry[] = [];
  let offset = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    blocks.push({ start: offset, end: offset + child.nodeSize, node: child });
    offset += child.nodeSize;
  }
  return blocks;
}

function matchTopBlocksLcs(
  oldBlocks: readonly TopBlockEntry[],
  newBlocks: readonly TopBlockEntry[],
): Array<number | null> {
  const m = oldBlocks.length;
  const n = newBlocks.length;
  const result: Array<number | null> = new Array(m).fill(null);
  if (m === 0 || n === 0) return result;
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0),
  );
  for (let a = m - 1; a >= 0; a--) {
    for (let b = n - 1; b >= 0; b--) {
      if (oldBlocks[a].node.eq(newBlocks[b].node)) {
        dp[a][b] = dp[a + 1][b + 1] + 1;
      } else {
        dp[a][b] = Math.max(dp[a + 1][b], dp[a][b + 1]);
      }
    }
  }
  let a = 0;
  let b = 0;
  while (a < m && b < n) {
    if (oldBlocks[a].node.eq(newBlocks[b].node)) {
      result[a] = b;
      a++;
      b++;
    } else if (dp[a + 1][b] >= dp[a][b + 1]) {
      a++;
    } else {
      b++;
    }
  }
  return result;
}

/**
 * Map a top-level gap position (e.g. a deleted-table site or banner anchor) across
 * an external/non-history transaction. Uses ProseMirror StepMap when the position is
 * untouched, and falls back to top-level block LCS when a spanning bulk ReplaceStep
 * (such as a single Yjs update modifying both ends of the doc) swallows the gap.
 */
function mapGapPosAcrossExternalTr(
  oldPos: number,
  oldDoc: PMNode,
  newDoc: PMNode,
  tr: Transaction,
  cachedBlocks?: {
    oldBlocks: TopBlockEntry[];
    newBlocks: TopBlockEntry[];
    oldToNew: Array<number | null>;
  },
): number {
  const res = tr.mapping.mapResult(oldPos, 1);
  if (!res.deleted && !res.deletedBefore && !res.deletedAfter) {
    return Math.max(0, Math.min(res.pos, newDoc.content.size));
  }

  const oldBlocks = cachedBlocks?.oldBlocks ?? collectTopBlocks(oldDoc);
  const newBlocks = cachedBlocks?.newBlocks ?? collectTopBlocks(newDoc);
  const oldToNew =
    cachedBlocks?.oldToNew ?? matchTopBlocksLcs(oldBlocks, newBlocks);

  // Anchor to the end of the nearest unchanged preceding block when available.
  for (let i = oldBlocks.length - 1; i >= 0; i--) {
    const mappedIdx = oldToNew[i];
    if (mappedIdx !== null && oldBlocks[i].end <= oldPos) {
      return Math.max(
        0,
        Math.min(newBlocks[mappedIdx].end, newDoc.content.size),
      );
    }
  }
  // Otherwise anchor to the start of the nearest unchanged following block.
  for (let i = 0; i < oldBlocks.length; i++) {
    const mappedIdx = oldToNew[i];
    if (mappedIdx !== null && oldBlocks[i].start >= oldPos) {
      return Math.max(
        0,
        Math.min(newBlocks[mappedIdx].start, newDoc.content.size),
      );
    }
  }

  return Math.max(0, Math.min(res.pos, newDoc.content.size));
}

/**
 * Pair each surviving table in `oldTables` to its index in `newTables`,
 * returning `null` for tables removed by `tr`. Uses ProseMirror StepMap first,
 * falling back to LCS structural equality when a bulk replace remaps positions.
 */
function mapOldTableIndices(
  oldTables: readonly TableEntry[],
  newTables: readonly TableEntry[],
  tr: Transaction,
  newDoc: PMNode,
): Array<number | null> {
  if (oldTables.length === 0) return [];
  if (newTables.length === 0) return oldTables.map(() => null);

  const newIndexByPos = new Map<number, number>();
  for (let j = 0; j < newTables.length; j++) {
    newIndexByPos.set(newTables[j].pos, j);
  }
  const result: Array<number | null> = new Array(oldTables.length).fill(null);
  const usedNew = new Set<number>();
  let matchedCount = 0;
  for (let i = 0; i < oldTables.length; i++) {
    const res = tr.mapping.mapResult(oldTables[i].pos, 1);
    if (res.deletedAfter) continue;
    const clamped = Math.max(0, Math.min(res.pos, newDoc.content.size));
    const j = newIndexByPos.get(clamped);
    if (j !== undefined && !usedNew.has(j)) {
      result[i] = j;
      usedNew.add(j);
      matchedCount++;
    }
  }
  if (matchedCount === Math.min(oldTables.length, newTables.length)) {
    return result;
  }

  const unmatchedOld: number[] = [];
  for (let i = 0; i < oldTables.length; i++) {
    if (result[i] === null) unmatchedOld.push(i);
  }
  const unmatchedNew: number[] = [];
  for (let j = 0; j < newTables.length; j++) {
    if (!usedNew.has(j)) unmatchedNew.push(j);
  }
  if (unmatchedOld.length === 0 || unmatchedNew.length === 0) {
    return result;
  }

  const m = unmatchedOld.length;
  const n = unmatchedNew.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0),
  );
  for (let a = m - 1; a >= 0; a--) {
    for (let b = n - 1; b >= 0; b--) {
      if (oldTables[unmatchedOld[a]].node.eq(newTables[unmatchedNew[b]].node)) {
        dp[a][b] = dp[a + 1][b + 1] + 1;
      } else {
        dp[a][b] = Math.max(dp[a + 1][b], dp[a][b + 1]);
      }
    }
  }
  let a = 0;
  let b = 0;
  while (a < m && b < n) {
    if (oldTables[unmatchedOld[a]].node.eq(newTables[unmatchedNew[b]].node)) {
      result[unmatchedOld[a]] = unmatchedNew[b];
      a++;
      b++;
    } else if (dp[a + 1][b] >= dp[a][b + 1]) {
      a++;
    } else {
      b++;
    }
  }
  return result;
}

/** Detect Tiptap StarterKit's synthetic TrailingNode appendTransaction (inserts an empty paragraph at EOF without moving selection). */
function isTrailingNodeAppendTr(
  tr: Transaction,
  oldState: EditorState,
  newState: EditorState,
): boolean {
  if (tr.selectionSet || tr.getMeta("uiEvent") || tr.steps.length !== 1) {
    return false;
  }
  const oldLast = oldState.doc.lastChild;
  const newLast = newState.doc.lastChild;
  if (
    !oldLast ||
    oldLast.type.name === "paragraph" ||
    !newLast ||
    newLast.type.name !== "paragraph" ||
    newLast.content.size !== 0 ||
    newState.doc.childCount !== oldState.doc.childCount + 1
  ) {
    return false;
  }
  const step = tr.steps[0] as { from?: number; to?: number };
  return (
    step.from === oldState.doc.content.size &&
    step.to === oldState.doc.content.size
  );
}

function rebaseStacksForExternalTr(
  prev: DeletedTableBannerState,
  oldTables: readonly TableEntry[],
  newTables: readonly TableEntry[],
  tr: Transaction,
  oldDoc: PMNode,
  newDoc: PMNode,
): DeletedTableBannerState {
  let blockCache:
    | {
        oldBlocks: TopBlockEntry[];
        newBlocks: TopBlockEntry[];
        oldToNew: Array<number | null>;
      }
    | undefined;
  const getBlockCache = () => {
    if (!blockCache) {
      const oldBlocks = collectTopBlocks(oldDoc);
      const newBlocks = collectTopBlocks(newDoc);
      blockCache = {
        oldBlocks,
        newBlocks,
        oldToNew: matchTopBlocksLcs(oldBlocks, newBlocks),
      };
    }
    return blockCache;
  };
  const mapGap = (oldPos: number) => {
    const res = tr.mapping.mapResult(oldPos, 1);
    if (!res.deleted && !res.deletedBefore && !res.deletedAfter) {
      return Math.max(0, Math.min(res.pos, newDoc.content.size));
    }
    return mapGapPosAcrossExternalTr(
      oldPos,
      oldDoc,
      newDoc,
      tr,
      getBlockCache(),
    );
  };

  const visiblePos = prev.visiblePos !== null ? mapGap(prev.visiblePos) : null;

  if (prev.undoStack.length === 0 && prev.redoStack.length === 0) {
    return { visiblePos, undoStack: prev.undoStack, redoStack: prev.redoStack };
  }

  const oldToNew = mapOldTableIndices(oldTables, newTables, tr, newDoc);
  const matchedNew = new Set<number>();
  for (const mapped of oldToNew) {
    if (mapped !== null) matchedNew.add(mapped);
  }

  const redoStack: number[] = [];
  for (const oldIdx of prev.redoStack) {
    const mapped = oldToNew[oldIdx];
    if (mapped !== null && mapped !== undefined) {
      redoStack.push(mapped);
    }
  }

  const undoStack: UndoBannerEntry[] = prev.undoStack.map((entry) => {
    const mappedPos = mapGap(entry.pos);
    let removedBefore = 0;
    for (let i = 0; i < oldTables.length; i++) {
      if (oldToNew[i] === null && oldTables[i].pos < entry.pos) {
        removedBefore++;
      }
    }
    let addedBefore = 0;
    for (let j = 0; j < newTables.length; j++) {
      if (!matchedNew.has(j) && newTables[j].pos < mappedPos) {
        addedBefore++;
      }
    }
    return {
      tableIndex: Math.max(0, entry.tableIndex + addedBefore - removedBefore),
      pos: mappedPos,
      node: entry.node,
    };
  });

  return { visiblePos, undoStack, redoStack };
}

function findAddedTableIndex(
  oldTables: readonly TableEntry[],
  newTables: readonly TableEntry[],
  tr: Transaction,
  newDoc: PMNode,
  preferredIndex: number,
  expectedNode: PMNode | null = null,
): number {
  const mappedOld = new Set(
    oldTables.map((t) => clampMappedPos(t.pos, tr, newDoc, 1)),
  );
  const addedIndices: number[] = [];
  for (let i = 0; i < newTables.length; i++) {
    if (!mappedOld.has(newTables[i].pos)) {
      addedIndices.push(i);
    }
  }
  if (addedIndices.length === 1) return addedIndices[0];

  // Fallback when a bulk replace (e.g. y-prosemirror sync) remaps interior positions:
  // match unchanged prefix and suffix tables by structural equality.
  let left = 0;
  while (
    left < oldTables.length &&
    oldTables[left].node.eq(newTables[left].node)
  ) {
    left++;
  }
  let rightOld = oldTables.length - 1;
  let rightNew = newTables.length - 1;
  while (
    rightOld >= left &&
    oldTables[rightOld].node.eq(newTables[rightNew].node)
  ) {
    rightOld--;
    rightNew--;
  }
  if (preferredIndex >= left && preferredIndex <= rightNew) {
    if (!expectedNode || newTables[preferredIndex].node.eq(expectedNode)) {
      return preferredIndex;
    }
  }
  if (expectedNode) {
    for (let i = left; i <= rightNew; i++) {
      if (newTables[i].node.eq(expectedNode)) return i;
    }
  }
  return left;
}

function findRemovedTableIndex(
  oldTables: readonly TableEntry[],
  newTables: readonly TableEntry[],
  tr: Transaction,
  newDoc: PMNode,
  preferredIndex: number,
): number {
  const newPosSet = new Set(newTables.map((t) => t.pos));
  const removedIndices: number[] = [];
  for (let i = 0; i < oldTables.length; i++) {
    const res = tr.mapping.mapResult(oldTables[i].pos, 1);
    const clamped = Math.max(0, Math.min(res.pos, newDoc.content.size));
    if (res.deletedAfter || !newPosSet.has(clamped)) {
      removedIndices.push(i);
    }
  }
  if (removedIndices.length === 1) return removedIndices[0];

  // Fallback for bulk replaces: match unchanged prefix and suffix tables by equality.
  let left = 0;
  while (
    left < newTables.length &&
    oldTables[left].node.eq(newTables[left].node)
  ) {
    left++;
  }
  let rightOld = oldTables.length - 1;
  let rightNew = newTables.length - 1;
  while (
    rightNew >= left &&
    oldTables[rightOld].node.eq(newTables[rightNew].node)
  ) {
    rightOld--;
    rightNew--;
  }
  if (preferredIndex >= left && preferredIndex <= rightOld) {
    return preferredIndex;
  }
  return left;
}

/** Dispatch a structural table transaction as its own atomic Undo/Redo step in both ProseMirror history and Yjs UndoManager. */
function dispatchStructuralTableTr(editor: Editor, tr: Transaction): void {
  stopUndoCapturing(editor);
  editor.view.dispatch(closeHistory(tr));
  stopUndoCapturing(editor);
}

/** Shared guard for Row Delete: refuses deleting the header row or erasing all remaining body rows. */
function canDeleteSelectedRows(rect: ReturnType<typeof selectedRect>): boolean {
  const hasHeader = tableHasHeaderRow(rect.table);
  if (hasHeader && rect.top === 0) return false;
  const selectedRows = Math.max(1, rect.bottom - rect.top);
  const bodyRowCount = hasHeader ? rect.map.height - 1 : rect.map.height;
  return bodyRowCount - selectedRows >= 1;
}

/** Shared guard for Column Delete: refuses deleting all columns in the table. */
function canDeleteSelectedCols(rect: ReturnType<typeof selectedRect>): boolean {
  const selectedCols = Math.max(1, rect.right - rect.left);
  return rect.map.width - selectedCols >= 1;
}

export interface DocTableOptions {
  directEditingRef?: MutableRefObject<boolean> | null;
}

export interface ActiveTableInfo {
  /** DOM element of `.oa-table-stage` for portaling the floating toolbar. */
  stageEl: HTMLElement;
  /** Table node position in the ProseMirror document. */
  tablePos: number;
  /** Persisted table width preset or custom pixel value (#6207). */
  width: TableWidth;
  /** Current column alignment (defaults to "left" when unset). */
  align: TableAlign;
  /** Active row index (0-based). */
  rowIndex: number;
  /** Active column index (0-based). */
  colIndex: number;
  /** Total row count in the table. */
  rowCount: number;
  /** Total column count in the table. */
  colCount: number;
  /** Whether row 0 consists of header cells (`tableHeader`). */
  hasHeaderRow: boolean;
  /** Whether Row Delete is permitted (keeps header & at least 1 body row). */
  canDeleteRow: boolean;
  /** Whether Column Delete is permitted (keeps at least 1 column). */
  canDeleteCol: boolean;
}

/** Format a persisted table width (`"fit" | "wide" | "full" | "864px"`) for UI labels (#6207). */
export function formatTableWidthLabel(width: TableWidth): string {
  if (width === "fit") return "Fit";
  if (width === "wide") return "Wide";
  if (width === "full") return "Full";
  const px = parseTableWidthPx(width);
  return px !== null ? `${px} px` : "Fit";
}

export interface TableLayoutMetrics {
  fit: number;
  full: number;
  width: number;
  showGrip: boolean;
}

/**
 * Compute rendered table width and left-grip visibility matching DoR v2 (#6207):
 * - `fit` matches the prose column.
 * - `full` uses the document pane minus 64px (32px per side for handles/clearance),
 *   or collapses to `fit` when `paneWidth < 768` or the table is nested inside a container.
 * - `wide` uses half the extra room between `fit` and `full`.
 * - Custom pixel widths clamp cleanly to `[fit, full]` without overwriting the saved value.
 */
export function computeTableLayout(opts: {
  fit: number;
  paneWidth: number;
  savedWidth: TableWidth;
  previewWidth?: number | null;
  nested?: boolean;
}): TableLayoutMetrics {
  const fit = Math.max(0, Math.round(opts.fit));
  const paneWidth = Math.max(0, Math.round(opts.paneWidth));
  if (fit <= 0) {
    return { fit: 0, full: 0, width: 0, showGrip: false };
  }
  const full =
    opts.nested || paneWidth < 768 ? fit : Math.max(fit, paneWidth - 64);
  let raw: number;
  if (opts.previewWidth != null && Number.isFinite(opts.previewWidth)) {
    raw = opts.previewWidth;
  } else if (opts.savedWidth === "fit") {
    raw = fit;
  } else if (opts.savedWidth === "wide") {
    raw = Math.round((fit + full) / 2);
  } else if (opts.savedWidth === "full") {
    raw = full;
  } else {
    const px = parseTableWidthPx(opts.savedWidth);
    raw = px ?? fit;
  }
  const width = Math.min(full, Math.max(fit, Math.round(raw)));
  return {
    fit,
    full,
    width,
    showGrip: !opts.nested && full > fit,
  };
}

/** Snap a dragged or keyboard-adjusted pixel width to `"fit"`, `"full"`, or a whole-pixel custom width (#6207). */
export function snapDraggedTableWidth(
  px: number,
  min: number,
  max: number,
): TableWidth {
  if (Number.isNaN(px) || px <= min) return "fit";
  if (px >= max) return "full";
  const clamped = Math.min(
    MAX_TABLE_WIDTH_PX,
    Math.max(MIN_TABLE_WIDTH_PX, Math.round(px)),
  );
  return `${clamped}px`;
}

/** Show the DoR v2 table width save-failure notice (#6207). */
export function notifyTableWidthSaveError(): void {
  toast({
    id: DOC_TABLE_WIDTH_ERROR_TOAST_ID,
    title: DOC_TABLE_WIDTH_SAVE_ERROR_MSG,
    tone: "danger",
  });
}

/**
 * Persist a table's `width` attribute as one atomic undoable transaction without
 * disturbing the active cell, selection, or scroll position (#6207).
 */
export function setTableWidth(
  editor: Editor,
  width: TableWidth,
  opts?: {
    tablePos?: number;
    directEditingRef?: MutableRefObject<boolean> | null;
  },
): boolean {
  if (!isTableDirectEditing(editor, opts?.directEditingRef)) {
    notifyTableWidthSaveError();
    return false;
  }
  const { state } = editor;
  let pos = opts?.tablePos;
  if (pos === undefined) {
    if (!isInTable(state)) return false;
    try {
      pos = selectedRect(state).tableStart - 1;
    } catch {
      return false;
    }
  }
  if (pos < 0 || pos >= state.doc.content.size) return false;
  const tableNode = state.doc.nodeAt(pos);
  if (tableNode?.type.name !== "table") return false;

  const previousWidth = normalizeTableWidth(tableNode.attrs.width);
  const nextWidth = normalizeTableWidth(width);
  if (previousWidth === nextWidth) return true;

  const yElement = findYElementAtTablePos(state, pos);

  try {
    const tr = state.tr
      .setNodeMarkup(pos, undefined, {
        ...tableNode.attrs,
        width: nextWidth,
      })
      .setMeta(DOC_TABLE_WIDTH_PENDING_META, {
        kind: "record",
        yElement,
        pos,
        previousWidth,
        nextWidth,
      } satisfies PendingTableWidthMeta);
    dispatchStructuralTableTr(editor, tr);
  } catch {
    notifyTableWidthSaveError();
    return false;
  }

  const afterNode =
    pos >= 0 && pos < editor.state.doc.content.size
      ? editor.state.doc.nodeAt(pos)
      : null;
  const applied =
    afterNode?.type.name === "table"
      ? normalizeTableWidth(afterNode.attrs.width)
      : null;
  if (applied !== nextWidth) {
    notifyTableWidthSaveError();
    return false;
  }

  return true;
}

export function isTableDirectEditing(
  editor: Editor | null | undefined,
  directEditingRef?: MutableRefObject<boolean> | null,
): boolean {
  if (!editor || editor.isDestroyed || !editor.isEditable) return false;
  if (directEditingRef && !directEditingRef.current) return false;
  return true;
}

/** Check if the first row of a table node is a header row. */
export function tableHasHeaderRow(tableNode: PMNode): boolean {
  if (tableNode.childCount === 0) return false;
  const firstRow = tableNode.child(0);
  if (firstRow.childCount === 0) return false;
  for (let i = 0; i < firstRow.childCount; i++) {
    if (firstRow.child(i).type.name !== "tableHeader") return false;
  }
  return true;
}

/** Compute the active table cell/column/row state for the floating toolbar. */
export function getActiveTableInfo(
  editor: Editor | null | undefined,
  directEditing: boolean,
): ActiveTableInfo | null {
  if (!editor || editor.isDestroyed || !directEditing) return null;
  const { state, view } = editor;
  if (!isInTable(state)) return null;

  let rect: ReturnType<typeof selectedRect>;
  try {
    rect = selectedRect(state);
  } catch {
    return null;
  }

  const tablePos = rect.tableStart - 1;
  const tableDom = view.nodeDOM(tablePos);
  const stageEl =
    tableDom instanceof HTMLElement
      ? tableDom.classList.contains("oa-table-stage")
        ? tableDom
        : tableDom.closest<HTMLElement>(".oa-table-stage")
      : null;
  if (!stageEl) return null;

  const hasHeaderRow = tableHasHeaderRow(rect.table);
  const rowCount = rect.map.height;
  const colCount = rect.map.width;
  const rowIndex = rect.top;
  const colIndex = rect.left;

  // Determine active column alignment from the active cell (falling back to any cell in that column).
  let align: TableAlign = "left";
  for (let r = 0; r < rowCount; r++) {
    const cellOffset = rect.map.map[r * colCount + colIndex];
    if (cellOffset === undefined) continue;
    const cell = rect.table.nodeAt(cellOffset);
    const ta = cell?.attrs.textAlign;
    if (typeof ta === "string" && isAllowedTableAlign(ta)) {
      align = ta;
      if (r === rowIndex) break;
    }
  }

  const canDeleteRow = canDeleteSelectedRows(rect);
  const canDeleteCol = canDeleteSelectedCols(rect);

  const width = normalizeTableWidth(rect.table.attrs.width);

  return {
    stageEl,
    tablePos,
    width,
    align,
    rowIndex,
    colIndex,
    rowCount,
    colCount,
    hasHeaderRow,
    canDeleteRow,
    canDeleteCol,
  };
}

/** Insert a new rows x cols GFM table at the current block (or after the enclosing table). */
export function insertTable(
  editor: Editor,
  opts: { rows: number; cols: number; withHeaderRow: boolean },
): boolean {
  const rows = Math.max(1, Math.min(20, Math.floor(opts.rows)));
  const cols = Math.max(1, Math.min(20, Math.floor(opts.cols)));
  const { state, view } = editor;
  const { schema } = state;
  const tableType = schema.nodes.table;
  const rowType = schema.nodes.tableRow;
  const headerType = schema.nodes.tableHeader;
  const cellType = schema.nodes.tableCell;
  const paraType = schema.nodes.paragraph;
  if (!tableType || !rowType || !headerType || !cellType || !paraType) {
    return false;
  }

  // Match DoR: when Header row is on, ensure at least 1 body row (so 1xC -> 1 header + 1 body; 3x3 -> 1 header + 2 body).
  const bodyRows = opts.withHeaderRow ? Math.max(1, rows - 1) : rows;
  const rowNodes: PMNode[] = [];
  if (opts.withHeaderRow) {
    const headerCells = Array.from({ length: cols }, () =>
      headerType.create(null, paraType.create()),
    );
    rowNodes.push(rowType.create(null, headerCells));
  }
  for (let r = 0; r < bodyRows; r++) {
    const bodyCells = Array.from({ length: cols }, () =>
      cellType.create(null, paraType.create()),
    );
    rowNodes.push(rowType.create(null, bodyCells));
  }
  const tableNode = tableType.create(null, rowNodes);

  let tr: Transaction = state.tr;
  const { $from } = state.selection;

  // If already inside a table, insert the new table right after the enclosing table.
  let tableDepth = -1;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type === tableType) {
      tableDepth = d;
      break;
    }
  }

  let insertPos: number;
  if (tableDepth >= 0) {
    insertPos = $from.after(tableDepth);
    tr = tr.insert(insertPos, tableNode);
  } else if (
    $from.parent.type === paraType &&
    $from.parent.content.size === 0 &&
    $from.depth === 1
  ) {
    // Replace an empty top-level paragraph cleanly so we don't leave a blank line above.
    insertPos = $from.before(1);
    tr = tr.replaceWith(insertPos, $from.after(1), tableNode);
  } else {
    insertPos = $from.depth >= 1 ? $from.after(1) : state.doc.content.size;
    tr = tr.insert(insertPos, tableNode);
  }

  // Match DoR (dor-6117-v1.html:1872): when Header row is on, focus the first
  // body cell (`td`), otherwise focus row 0 col 0 (`td`).
  // table(+1) -> [headerRow.nodeSize if withHeaderRow] -> row(+1) -> cell(+1) -> para(+1).
  const firstBodyOffset = opts.withHeaderRow ? rowNodes[0].nodeSize + 4 : 4;
  const caretPos = Math.min(insertPos + firstBodyOffset, tr.doc.content.size);
  tr = tr
    .setSelection(TextSelection.near(tr.doc.resolve(caretPos)))
    .scrollIntoView();
  dispatchStructuralTableTr(editor, tr);
  view.focus();
  return true;
}

/** Collect the column alignment array for a table node. */
function columnAlignsOf(
  tableNode: PMNode,
  colCount: number,
): (TableAlign | null)[] {
  const map = TableMap.get(tableNode);
  const aligns: (TableAlign | null)[] = Array(colCount).fill(null);
  for (let c = 0; c < colCount; c++) {
    for (let r = 0; r < map.height; r++) {
      const offset = map.map[r * map.width + c];
      if (offset === undefined) continue;
      const cell = tableNode.nodeAt(offset);
      const ta = cell?.attrs.textAlign;
      if (typeof ta === "string" && isAllowedTableAlign(ta)) {
        aligns[c] = ta;
        break;
      }
    }
  }
  return aligns;
}

/** Apply a GFM column alignment (`left` | `center` | `right`) to every cell in the active column(s). */
export function setTableColumnAlign(
  editor: Editor,
  align: TableAlign,
): boolean {
  if (!isAllowedTableAlign(align)) return false;
  const { state, view } = editor;
  if (!isInTable(state)) return false;
  let rect: ReturnType<typeof selectedRect>;
  try {
    rect = selectedRect(state);
  } catch {
    return false;
  }
  const seen = new Set<number>();
  const tr = state.tr;
  for (let r = 0; r < rect.map.height; r++) {
    for (let c = rect.left; c < rect.right; c++) {
      const cellOffset = rect.map.map[r * rect.map.width + c];
      if (cellOffset === undefined || seen.has(cellOffset)) continue;
      seen.add(cellOffset);
      const cell = rect.table.nodeAt(cellOffset);
      if (!cell) continue;
      if (cell.attrs.textAlign !== align) {
        tr.setNodeMarkup(rect.tableStart + cellOffset, undefined, {
          ...cell.attrs,
          textAlign: align,
        });
      }
    }
  }
  if (tr.docChanged) {
    dispatchStructuralTableTr(editor, tr);
  }
  view.focus();
  return true;
}

/** Add a row directly below the active row, preserving column alignments and focusing the new row's first cell. */
export function addTableRowBelow(editor: Editor): boolean {
  const { state, view } = editor;
  if (!isInTable(state)) return false;
  let rect: ReturnType<typeof selectedRect>;
  try {
    rect = selectedRect(state);
  } catch {
    return false;
  }
  const aligns = columnAlignsOf(rect.table, rect.map.width);
  const newRowIndex = rect.bottom;
  let dispatchedTr: Transaction | null = null;
  const ok = addRowAfter(state, (tr) => {
    // Propagate column alignments onto the newly inserted row and place caret in col 0.
    const tablePos = tr.mapping.map(rect.tableStart - 1);
    const updatedTable = tr.doc.nodeAt(tablePos);
    if (updatedTable && updatedTable.type.name === "table") {
      const updatedMap = TableMap.get(updatedTable);
      const tableStart = tablePos + 1;
      for (let c = 0; c < updatedMap.width; c++) {
        const align = aligns[c];
        const cellOffset = updatedMap.map[newRowIndex * updatedMap.width + c];
        if (align && cellOffset !== undefined) {
          const cell = updatedTable.nodeAt(cellOffset);
          if (cell && cell.attrs.textAlign !== align) {
            tr.setNodeMarkup(tableStart + cellOffset, undefined, {
              ...cell.attrs,
              textAlign: align,
            });
          }
        }
      }
      const firstOffset = updatedMap.map[newRowIndex * updatedMap.width];
      if (firstOffset !== undefined) {
        const caretPos = Math.min(
          tableStart + firstOffset + 2,
          tr.doc.content.size,
        );
        tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos)));
      }
    }
    dispatchedTr = tr.scrollIntoView();
    dispatchStructuralTableTr(editor, dispatchedTr);
  });
  if (ok) view.focus();
  return ok;
}

/** Append a new row at the bottom of the table at `tablePos` (used by `+ Add row` handle and Tab on last cell). */
export function addTableRowAtEnd(editor: Editor, tablePos?: number): boolean {
  const { state, view } = editor;
  const { schema } = state;
  const rowType = schema.nodes.tableRow;
  const cellType = schema.nodes.tableCell;
  const paraType = schema.nodes.paragraph;
  if (!rowType || !cellType || !paraType) return false;

  let pos = tablePos;
  if (pos === undefined) {
    if (!isInTable(state)) return false;
    try {
      pos = selectedRect(state).tableStart - 1;
    } catch {
      return false;
    }
  }
  const tableNode = state.doc.nodeAt(pos);
  if (tableNode?.type.name !== "table") return false;

  const map = TableMap.get(tableNode);
  const aligns = columnAlignsOf(tableNode, map.width);
  const cells = Array.from({ length: map.width }, (_, c) =>
    cellType.create(
      aligns[c] ? { textAlign: aligns[c] } : null,
      paraType.create(),
    ),
  );
  const newRow = rowType.create(null, cells);
  const insertPos = pos + tableNode.nodeSize - 1;
  let tr = state.tr.insert(insertPos, newRow);
  // row(+1) -> cell(+1) -> para(+1) = insertPos + 3
  const caretPos = Math.min(insertPos + 3, tr.doc.content.size);
  tr = tr.setSelection(TextSelection.create(tr.doc, caretPos)).scrollIntoView();
  dispatchStructuralTableTr(editor, tr);
  view.focus();
  return true;
}

/** Delete the active row(s) (refused if selection includes header row or would erase all body rows). */
export function deleteTableRow(editor: Editor): boolean {
  const { state, view } = editor;
  if (!isInTable(state)) return false;
  let rect: ReturnType<typeof selectedRect>;
  try {
    rect = selectedRect(state);
  } catch {
    return false;
  }
  if (!canDeleteSelectedRows(rect)) return false;
  const ok = deleteRow(state, (tr) =>
    dispatchStructuralTableTr(editor, tr.scrollIntoView()),
  );
  if (ok) view.focus();
  return ok;
}

/** Add a column directly to the right of the active column and focus it. */
export function addTableColumnRight(editor: Editor): boolean {
  const { state, view } = editor;
  if (!isInTable(state)) return false;
  let rect: ReturnType<typeof selectedRect>;
  try {
    rect = selectedRect(state);
  } catch {
    return false;
  }
  const targetRow = rect.top;
  const targetCol = rect.right;
  const ok = addColumnAfter(state, (tr) => {
    const tablePos = tr.mapping.map(rect.tableStart - 1);
    const updatedTable = tr.doc.nodeAt(tablePos);
    if (updatedTable && updatedTable.type.name === "table") {
      const updatedMap = TableMap.get(updatedTable);
      const cellOffset =
        updatedMap.map[targetRow * updatedMap.width + targetCol];
      if (cellOffset !== undefined) {
        const caretPos = Math.min(
          tablePos + 1 + cellOffset + 2,
          tr.doc.content.size,
        );
        tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos)));
      }
    }
    dispatchStructuralTableTr(editor, tr.scrollIntoView());
  });
  if (ok) view.focus();
  return ok;
}

/** Append a new column at the right edge of the table at `tablePos` (used by `+` column edge handle). */
export function addTableColumnAtEnd(editor: Editor, tablePos: number): boolean {
  const { state, view } = editor;
  const { schema } = state;
  const headerType = schema.nodes.tableHeader;
  const cellType = schema.nodes.tableCell;
  const paraType = schema.nodes.paragraph;
  if (!headerType || !cellType || !paraType) return false;

  const tableNode = state.doc.nodeAt(tablePos);
  if (tableNode?.type.name !== "table") return false;

  // Determine which row to focus (keep current row if cursor is already inside this table).
  let focusRow = 0;
  if (isInTable(state)) {
    try {
      const rect = selectedRect(state);
      if (rect.tableStart - 1 === tablePos) focusRow = rect.top;
    } catch {
      focusRow = 0;
    }
  }

  let tr = state.tr;
  let rowPos = tablePos + 1;
  let focusCellPos: number | null = null;
  for (let r = 0; r < tableNode.childCount; r++) {
    const row = tableNode.child(r);
    const isHeader =
      row.childCount > 0 && row.child(0).type.name === "tableHeader";
    const newCell = (isHeader ? headerType : cellType).create(
      null,
      paraType.create(),
    );
    const mappedRowEnd = tr.mapping.map(rowPos + row.nodeSize - 1);
    tr = tr.insert(mappedRowEnd, newCell);
    if (r === focusRow) {
      focusCellPos = mappedRowEnd + 2;
    }
    rowPos += row.nodeSize;
  }

  if (focusCellPos !== null) {
    const clamped = Math.min(focusCellPos, tr.doc.content.size);
    tr = tr.setSelection(TextSelection.near(tr.doc.resolve(clamped)));
  }
  dispatchStructuralTableTr(editor, tr.scrollIntoView());
  view.focus();
  return true;
}

/** Delete the active column(s) (refused if deleting all columns in the table). */
export function deleteTableColumn(editor: Editor): boolean {
  const { state, view } = editor;
  if (!isInTable(state)) return false;
  let rect: ReturnType<typeof selectedRect>;
  try {
    rect = selectedRect(state);
  } catch {
    return false;
  }
  if (!canDeleteSelectedCols(rect)) return false;
  const ok = deleteColumn(state, (tr) =>
    dispatchStructuralTableTr(editor, tr.scrollIntoView()),
  );
  if (ok) view.focus();
  return ok;
}

/**
 * Toggle row 0 between header cells (`tableHeader`) and body cells (`tableCell`).
 * When enabling a header row on a 1-row headerless table, appends a body row in
 * the same atomic transaction and focuses its first body cell (`td`) so every
 * table with a header keeps at least one editable body row.
 */
export function toggleTableHeaderRow(editor: Editor): boolean {
  const { state, view } = editor;
  if (!isInTable(state)) return false;
  const headerType = state.schema.nodes.tableHeader;
  const cellType = state.schema.nodes.tableCell;
  const rowType = state.schema.nodes.tableRow;
  const paraType = state.schema.nodes.paragraph;
  if (!headerType || !cellType || !rowType || !paraType) return false;
  let rect: ReturnType<typeof selectedRect>;
  try {
    rect = selectedRect(state);
  } catch {
    return false;
  }
  const hasHeader = tableHasHeaderRow(rect.table);
  const nextType = hasHeader ? cellType : headerType;
  const tr = state.tr;
  const seen = new Set<number>();
  for (let c = 0; c < rect.map.width; c++) {
    const cellOffset = rect.map.map[c];
    if (cellOffset === undefined || seen.has(cellOffset)) continue;
    seen.add(cellOffset);
    const cell = rect.table.nodeAt(cellOffset);
    if (!cell || cell.type === nextType) continue;
    tr.setNodeMarkup(rect.tableStart + cellOffset, nextType, cell.attrs);
  }
  // Enabling Header on a 1-row headerless table: append 1 body row and focus its first `td`.
  if (!hasHeader && rect.table.childCount <= 1) {
    const aligns = columnAlignsOf(rect.table, rect.map.width);
    const bodyCells = Array.from({ length: rect.map.width }, (_, c) =>
      cellType.create(
        aligns[c] ? { textAlign: aligns[c] } : null,
        paraType.create(),
      ),
    );
    const bodyRow = rowType.create(null, bodyCells);
    const tablePos = rect.tableStart - 1;
    const insertPos = tr.mapping.map(tablePos + rect.table.nodeSize - 1);
    tr.insert(insertPos, bodyRow);
    // row(+1) -> cell(+1) -> para(+1) = insertPos + 3
    const caretPos = Math.min(insertPos + 3, tr.doc.content.size);
    tr.setSelection(TextSelection.create(tr.doc, caretPos));
  }
  if (tr.docChanged) {
    dispatchStructuralTableTr(editor, tr.scrollIntoView());
  }
  view.focus();
  return true;
}

/** Delete the active table as an isolated undoable step and show the DoR recovery banner. */
export function deleteCurrentTable(editor: Editor): boolean {
  const { state, view } = editor;
  if (!isInTable(state)) return false;
  let tablePos = 0;
  try {
    tablePos = Math.max(0, selectedRect(state).tableStart - 1);
  } catch {
    return false;
  }
  const deletedTable = state.doc.nodeAt(tablePos);
  const ok = deleteTable(state, (tr) => {
    const mappedPos = Math.max(
      0,
      Math.min(tr.mapping.map(tablePos, -1), tr.doc.content.size),
    );
    const tableIndex = collectTables(state.doc).findIndex(
      (t) => t.pos === tablePos,
    );
    tr.setMeta(DOC_TABLE_DELETED_META, {
      pos: mappedPos,
      tableIndex: Math.max(0, tableIndex),
      node: deletedTable?.type.name === "table" ? deletedTable : null,
    });
    dispatchStructuralTableTr(editor, tr.scrollIntoView());
  });
  if (ok) view.focus();
  return ok;
}

/** Move to next/previous cell via Tab / Shift+Tab; Tab on the last cell adds a new row when directEditing is true. */
export function handleTableTab(
  editor: Editor,
  direction: 1 | -1,
  directEditing: boolean,
): boolean {
  const { state, view } = editor;
  if (!isInTable(state)) return false;
  const moved = goToNextCell(direction)(state, (tr) =>
    view.dispatch(tr.scrollIntoView()),
  );
  if (moved) return true;
  if (direction === 1 && directEditing) {
    return addTableRowAtEnd(editor);
  }
  // Stay inside the table at the boundary instead of losing focus out of the editor.
  return true;
}

/** Shared table cell attributes matching @oa/doc-schema exactly. */
const parseTableSpan = (raw: string | null): number => {
  if (!raw) return 1;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : 1;
};

const parseColwidth = (raw: string | null): number[] | null => {
  if (!raw) return null;
  const nums = raw.split(",").map((s) => Number(s.trim()));
  if (
    nums.length === 0 ||
    nums.length > 100 ||
    nums.some((n) => !Number.isFinite(n) || n <= 0)
  ) {
    return null;
  }
  return nums;
};

const tableCellSchemaAttrs = () => ({
  colspan: {
    default: 1,
    parseHTML: (el: HTMLElement) => parseTableSpan(el.getAttribute("colspan")),
  },
  rowspan: {
    default: 1,
    parseHTML: (el: HTMLElement) => parseTableSpan(el.getAttribute("rowspan")),
  },
  colwidth: {
    default: null,
    parseHTML: (el: HTMLElement) => parseColwidth(el.getAttribute("colwidth")),
  },
  textAlign: {
    default: null,
    parseHTML: (el: HTMLElement) => {
      const v = (
        el.getAttribute("data-align") ||
        el.getAttribute("align") ||
        el.style.textAlign ||
        ""
      )
        .trim()
        .toLowerCase();
      return isAllowedTableAlign(v) ? v : null;
    },
    renderHTML: (attrs: Record<string, unknown>) =>
      typeof attrs.textAlign === "string" &&
      isAllowedTableAlign(attrs.textAlign)
        ? {
            "data-align": attrs.textAlign,
            style: `text-align: ${attrs.textAlign}`,
          }
        : {},
  },
});

/** Native ProseMirror NodeView for `table` rendering the DoR stage/shell/wrap/scroll-fade/edge-handles + left resize grip (#6207). */
class DocTableNodeView implements NodeView {
  dom: HTMLDivElement;
  contentDOM: HTMLTableSectionElement;
  private shell: HTMLDivElement;
  private wrap: HTMLDivElement;
  private gripEl: HTMLDivElement | null = null;
  private sizeTipEl: HTMLSpanElement | null = null;
  private addColBtn: HTMLButtonElement | null = null;
  private addRowBtn: HTMLButtonElement | null = null;
  private hintEl: HTMLDivElement | null = null;
  private ro: ResizeObserver | null = null;
  private layoutRo: ResizeObserver | null = null;
  private observedScrollEl: HTMLElement | null = null;
  private observedProseEl: HTMLElement | null = null;
  private mountRaf: number | null = null;
  private editor: Editor;
  private getPos: () => number | undefined;
  private directEditingRef: MutableRefObject<boolean> | null;
  private node: PMNode;
  private drag: {
    pointerId: number;
    startX: number;
    startWidth: number;
    previewWidth: number;
    paneWidth: number;
    min: number;
    max: number;
  } | null = null;
  private destroyed = false;
  private onWrapScroll: () => void;
  private onWindowResize: () => void;
  private onTx: () => void;
  private onDocPointerMove: (e: PointerEvent) => void;
  private onDocPointerUp: (e: PointerEvent) => void;
  private onDocPointerCancel: (e: PointerEvent) => void;
  private onDocKeyDown: (e: KeyboardEvent) => void;
  private onWindowBlur: () => void;

  constructor(
    node: PMNode,
    editor: Editor,
    getPos: () => number | undefined,
    directEditingRef: MutableRefObject<boolean> | null,
  ) {
    this.node = node;
    this.editor = editor;
    this.getPos = getPos;
    this.directEditingRef = directEditingRef;

    const stage = document.createElement("div");
    stage.className = "oa-table-stage";
    stage.setAttribute("data-oa-table-stage", "");

    const shell = document.createElement("div");
    shell.className = "oa-table-shell";

    const wrap = document.createElement("div");
    wrap.className = "oa-table-wrap";

    const table = document.createElement("table");
    table.className = "oa-doc-table";

    const tbody = document.createElement("tbody");
    table.appendChild(tbody);
    wrap.appendChild(table);
    shell.appendChild(wrap);

    const fade = document.createElement("div");
    fade.className = "oa-scroll-fade";
    fade.setAttribute("aria-hidden", "true");
    shell.appendChild(fade);

    stage.appendChild(shell);

    this.dom = stage;
    this.shell = shell;
    this.wrap = wrap;
    this.contentDOM = tbody;

    this.onWrapScroll = () => this.updateScrollFade();
    this.onWindowResize = () => this.layout();
    this.onTx = () => this.syncModeAndSelection();
    this.onDocPointerMove = (e: PointerEvent) => this.handleDragMove(e);
    this.onDocPointerUp = (e: PointerEvent) => {
      if (this.drag && e.pointerId === this.drag.pointerId) {
        this.finishDrag(true);
      }
    };
    this.onDocPointerCancel = (e: PointerEvent) => {
      if (this.drag && e.pointerId === this.drag.pointerId) {
        this.finishDrag(false);
      }
    };
    this.onDocKeyDown = (e: KeyboardEvent) => {
      if (!this.drag) return;
      if (e.key === "Escape") {
        this.finishDrag(false);
      }
      e.preventDefault();
    };
    this.onWindowBlur = () => {
      if (this.drag) this.finishDrag(false);
    };

    wrap.addEventListener("scroll", this.onWrapScroll, { passive: true });
    window.addEventListener("resize", this.onWindowResize);
    if (typeof ResizeObserver !== "undefined") {
      this.ro = new ResizeObserver(() => this.updateScrollFade());
      this.ro.observe(wrap);
      this.ro.observe(table);
      this.layoutRo = new ResizeObserver(() => {
        if (this.drag) {
          const pane = this.findScrollPane();
          if (pane && pane.clientWidth !== this.drag.paneWidth) {
            this.finishDrag(false);
          }
        }
        this.layout();
      });
    }
    editor.on("transaction", this.onTx);

    this.attachLayoutObservers();
    this.syncWidthClass();
    this.syncModeAndSelection();
    this.layout();
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!this.destroyed) this.layout();
      });
    }
    if (typeof requestAnimationFrame !== "undefined") {
      this.mountRaf = requestAnimationFrame(() => {
        this.mountRaf = null;
        if (this.destroyed) return;
        this.attachLayoutObservers();
        this.layout();
      });
    }
  }

  private findProseEl(): HTMLElement | null {
    const fromDom = this.dom.closest<HTMLElement>(".oa-doc-prose");
    if (fromDom) return fromDom;
    if (
      !this.editor.isDestroyed &&
      this.editor.view?.dom instanceof HTMLElement
    ) {
      return this.editor.view.dom;
    }
    return null;
  }

  private findScrollPane(): HTMLElement | null {
    const fromDom = this.dom.closest<HTMLElement>(".oa-doc-scroll");
    if (fromDom) return fromDom;
    const prose = this.findProseEl();
    return prose?.closest<HTMLElement>(".oa-doc-scroll") ?? null;
  }

  private isNestedTable(): boolean {
    const parent = this.dom.parentElement;
    if (!parent) return false;
    return !parent.classList.contains("ProseMirror");
  }

  private attachLayoutObservers() {
    if (!this.layoutRo) return;
    const scrollEl = this.findScrollPane();
    const proseEl = this.findProseEl();
    if (scrollEl && scrollEl !== this.observedScrollEl) {
      if (this.observedScrollEl) this.layoutRo.unobserve(this.observedScrollEl);
      this.layoutRo.observe(scrollEl);
      this.observedScrollEl = scrollEl;
    }
    if (proseEl && proseEl !== this.observedProseEl) {
      if (this.observedProseEl) this.layoutRo.unobserve(this.observedProseEl);
      this.layoutRo.observe(proseEl);
      this.observedProseEl = proseEl;
    }
  }

  private getSavedWidth(): TableWidth {
    return normalizeTableWidth(this.node.attrs.width);
  }

  private measureLayout(): TableLayoutMetrics {
    const nested = this.isNestedTable();
    const proseEl = this.findProseEl();
    const scrollEl = this.findScrollPane();
    const fit = nested
      ? (this.dom.parentElement?.clientWidth ?? 0)
      : (proseEl?.clientWidth ?? this.dom.parentElement?.clientWidth ?? 0);
    const paneWidth = scrollEl?.clientWidth ?? fit;
    return computeTableLayout({
      fit,
      paneWidth,
      savedWidth: this.getSavedWidth(),
      previewWidth: this.drag?.previewWidth ?? null,
      nested,
    });
  }

  private layout() {
    this.attachLayoutObservers();
    const savedWidth = this.getSavedWidth();
    this.dom.setAttribute("data-table-width", savedWidth);

    const metrics = this.measureLayout();
    if (metrics.fit > 0) {
      this.dom.style.setProperty("--table-w", `${metrics.width}px`);
    } else {
      this.dom.style.removeProperty("--table-w");
    }

    if (this.gripEl) {
      this.gripEl.hidden = !metrics.showGrip;
      this.gripEl.setAttribute("aria-valuemin", String(metrics.fit));
      this.gripEl.setAttribute("aria-valuemax", String(metrics.full));
      this.gripEl.setAttribute("aria-valuenow", String(metrics.width));
      this.gripEl.setAttribute("aria-valuetext", `${metrics.width} pixels`);
      if (this.sizeTipEl) {
        this.sizeTipEl.textContent = `${metrics.width} px`;
      }
    }
    this.updateScrollFade();
  }

  private commitWidthPx(px: number) {
    const metrics = this.measureLayout();
    if (metrics.fit <= 0) return;
    const nextWidth = snapDraggedTableWidth(px, metrics.fit, metrics.full);
    const pos = this.getPos();
    if (pos === undefined) return;
    setTableWidth(this.editor, nextWidth, {
      tablePos: pos,
      directEditingRef: this.directEditingRef,
    });
    this.layout();
    this.gripEl?.focus({ preventScroll: true });
  }

  private startDrag(e: PointerEvent) {
    if (!this.gripEl || this.drag || e.button !== 0 || !e.isPrimary) return;
    if (!isTableDirectEditing(this.editor, this.directEditingRef)) return;
    const metrics = this.measureLayout();
    if (!metrics.showGrip) return;

    e.preventDefault();
    e.stopPropagation();
    window.dispatchEvent(new Event(DOC_TABLE_CLOSE_WIDTH_MENU_EVENT));
    this.gripEl.focus({ preventScroll: true });

    const pane = this.findScrollPane();
    this.drag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startWidth: metrics.width,
      previewWidth: metrics.width,
      paneWidth: pane?.clientWidth ?? metrics.full + 64,
      min: metrics.fit,
      max: metrics.full,
    };
    try {
      this.gripEl.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events in unit tests may not have an active pointer id.
    }
    this.gripEl.classList.add("drag");
    document.body.classList.add("oa-table-resizing");
    document.addEventListener("pointermove", this.onDocPointerMove);
    document.addEventListener("pointerup", this.onDocPointerUp);
    document.addEventListener("pointercancel", this.onDocPointerCancel);
    document.addEventListener("keydown", this.onDocKeyDown, true);
    window.addEventListener("blur", this.onWindowBlur);
  }

  private handleDragMove(e: PointerEvent) {
    if (!this.drag || e.pointerId !== this.drag.pointerId) return;
    const delta = 2 * (this.drag.startX - e.clientX);
    this.drag.previewWidth = Math.max(
      this.drag.min,
      Math.min(this.drag.max, Math.round(this.drag.startWidth + delta)),
    );
    this.layout();
  }

  private finishDrag(commit: boolean) {
    if (!this.drag) return;
    const d = this.drag;
    this.drag = null;

    document.removeEventListener("pointermove", this.onDocPointerMove);
    document.removeEventListener("pointerup", this.onDocPointerUp);
    document.removeEventListener("pointercancel", this.onDocPointerCancel);
    document.removeEventListener("keydown", this.onDocKeyDown, true);
    window.removeEventListener("blur", this.onWindowBlur);

    this.gripEl?.classList.remove("drag");
    document.body.classList.remove("oa-table-resizing");
    if (this.gripEl) {
      try {
        if (this.gripEl.hasPointerCapture(d.pointerId)) {
          this.gripEl.releasePointerCapture(d.pointerId);
        }
      } catch {
        // Ignore if capture was already released.
      }
    }

    if (commit && d.previewWidth !== d.startWidth) {
      this.commitWidthPx(d.previewWidth);
    } else {
      this.layout();
    }
  }

  private handleGripKeyDown(e: KeyboardEvent) {
    if (this.drag) {
      if (e.key === "Escape") this.finishDrag(false);
      e.preventDefault();
      return;
    }
    if (!isTableDirectEditing(this.editor, this.directEditingRef)) return;
    if (e.ctrlKey || e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === "z") {
        e.preventDefault();
        if (e.shiftKey) {
          this.editor.commands.redo();
        } else {
          this.editor.commands.undo();
        }
        this.gripEl?.focus({ preventScroll: true });
        return;
      }
      if (k === "y") {
        e.preventDefault();
        this.editor.commands.redo();
        this.gripEl?.focus({ preventScroll: true });
        return;
      }
    }
    const metrics = this.measureLayout();
    if (!metrics.showGrip) return;
    const step = e.shiftKey ? 1 : 8;
    const sizes: Record<string, number> = {
      ArrowLeft: metrics.width + step,
      ArrowRight: metrics.width - step,
      ArrowUp: metrics.width + step,
      ArrowDown: metrics.width - step,
      Home: 0,
      End: Number.POSITIVE_INFINITY,
    };
    if (Object.hasOwn(sizes, e.key)) {
      e.preventDefault();
      e.stopPropagation();
      this.commitWidthPx(sizes[e.key]);
    }
  }

  private getColCount(): number {
    let max = 0;
    for (let r = 0; r < this.node.childCount; r++) {
      const c = this.node.child(r).childCount;
      if (c > max) max = c;
    }
    return max;
  }

  private syncWidthClass() {
    const cols = this.getColCount();
    this.wrap.classList.toggle("wide-cols", cols >= 4);
    this.wrap.setAttribute("data-col-count", String(cols));
  }

  private syncModeAndSelection() {
    const editable = isTableDirectEditing(this.editor, this.directEditingRef);
    this.dom.classList.toggle("read-only", !editable);

    if (editable) {
      if (!this.gripEl) {
        const grip = document.createElement("div");
        grip.className = "oa-table-grip";
        grip.contentEditable = "false";
        grip.setAttribute("role", "slider");
        grip.tabIndex = 0;
        grip.setAttribute("aria-label", "Table width");
        grip.setAttribute("aria-orientation", "horizontal");
        grip.title = "Drag to resize table";
        grip.setAttribute("data-table-resize-grip", "");

        const tip = document.createElement("span");
        tip.className = "oa-table-size-tip";
        tip.setAttribute("aria-hidden", "true");
        grip.appendChild(tip);

        grip.addEventListener("pointerdown", (e) => this.startDrag(e));
        grip.addEventListener("lostpointercapture", (e) => {
          if (this.drag && e.pointerId === this.drag.pointerId) {
            this.finishDrag(false);
          }
        });
        grip.addEventListener("keydown", (e) => this.handleGripKeyDown(e));

        this.gripEl = grip;
        this.sizeTipEl = tip;
        this.shell.appendChild(grip);
      }
      if (!this.addColBtn) {
        const colBtn = document.createElement("button");
        colBtn.type = "button";
        colBtn.className = "oa-edge-add add-col";
        colBtn.contentEditable = "false";
        colBtn.title = "Add column";
        colBtn.setAttribute("aria-label", "Add column");
        colBtn.setAttribute("data-table-edge", "add-col");
        colBtn.textContent = "+";
        colBtn.addEventListener("pointerdown", (e) => {
          if (e.pointerType === "mouse") e.preventDefault();
        });
        colBtn.addEventListener("mousedown", (e) => e.preventDefault());
        colBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const pos = this.getPos();
          if (pos !== undefined) addTableColumnAtEnd(this.editor, pos);
        });
        this.addColBtn = colBtn;
        this.shell.appendChild(colBtn);
      }
      if (!this.addRowBtn) {
        const rowBtn = document.createElement("button");
        rowBtn.type = "button";
        rowBtn.className = "oa-edge-add add-row";
        rowBtn.contentEditable = "false";
        rowBtn.title = "Add row";
        rowBtn.setAttribute("aria-label", "Add row");
        rowBtn.setAttribute("data-table-edge", "add-row");
        rowBtn.textContent = "+ Add row";
        rowBtn.addEventListener("pointerdown", (e) => {
          if (e.pointerType === "mouse") e.preventDefault();
        });
        rowBtn.addEventListener("mousedown", (e) => e.preventDefault());
        rowBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const pos = this.getPos();
          if (pos !== undefined) addTableRowAtEnd(this.editor, pos);
        });
        this.addRowBtn = rowBtn;
        this.shell.appendChild(rowBtn);
      }
      if (!this.hintEl) {
        const hint = document.createElement("div");
        hint.className = "oa-table-hint";
        hint.contentEditable = "false";
        hint.setAttribute("data-table-hint", "");

        const s1 = document.createElement("span");
        const k1 = document.createElement("kbd");
        k1.textContent = "Click";
        s1.append(k1, " cell to edit");

        const s2 = document.createElement("span");
        const k2 = document.createElement("kbd");
        k2.textContent = "Tab";
        const k3 = document.createElement("kbd");
        k3.textContent = "Shift+Tab";
        s2.append(k2, " / ", k3, " to navigate");

        const s3 = document.createElement("span");
        const k4 = document.createElement("kbd");
        k4.textContent = "Tab";
        s3.append(k4, " on last cell adds a row");

        hint.append(s1, s2, s3);
        this.hintEl = hint;
        this.dom.appendChild(hint);
      }
    } else {
      if (this.drag) this.finishDrag(false);
      if (this.gripEl) {
        this.gripEl.remove();
        this.gripEl = null;
        this.sizeTipEl = null;
      }
      if (this.addColBtn) {
        this.addColBtn.remove();
        this.addColBtn = null;
      }
      if (this.addRowBtn) {
        this.addRowBtn.remove();
        this.addRowBtn = null;
      }
      if (this.hintEl) {
        this.hintEl.remove();
        this.hintEl = null;
      }
    }

    let hasSelection = false;
    if (editable && !this.editor.isDestroyed && isInTable(this.editor.state)) {
      const pos = this.getPos();
      if (pos !== undefined) {
        try {
          const rect = selectedRect(this.editor.state);
          hasSelection = rect.tableStart - 1 === pos;
        } catch {
          hasSelection = false;
        }
      }
    }
    this.shell.classList.toggle("has-selection", hasSelection);
    this.layout();
  }

  private updateScrollFade() {
    const canScroll =
      this.wrap.scrollWidth - this.wrap.clientWidth - this.wrap.scrollLeft > 4;
    this.shell.classList.toggle("can-scroll-right", canScroll);
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.syncWidthClass();
    this.syncModeAndSelection();
    return true;
  }

  stopEvent(event: Event): boolean {
    const target = event.target;
    if (!(target instanceof globalThis.Node)) return false;
    if (
      this.gripEl?.contains(target) ||
      this.addColBtn?.contains(target) ||
      this.addRowBtn?.contains(target) ||
      this.hintEl?.contains(target)
    ) {
      return true;
    }
    const targetEl = target instanceof Element ? target : target.parentElement;
    if (
      targetEl?.closest(".oa-table-toolbar") ||
      targetEl?.closest(".oa-table-width-menu")
    ) {
      return true;
    }
    return false;
  }

  ignoreMutation(
    mutation: MutationRecord | { type: "selection"; target: globalThis.Node },
  ): boolean {
    if (mutation.type === "selection") return false;
    return !this.contentDOM.contains(mutation.target);
  }

  destroy() {
    this.destroyed = true;
    if (this.drag) this.finishDrag(false);
    if (this.mountRaf !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(this.mountRaf);
      this.mountRaf = null;
    }
    this.wrap.removeEventListener("scroll", this.onWrapScroll);
    window.removeEventListener("resize", this.onWindowResize);
    this.ro?.disconnect();
    this.layoutRo?.disconnect();
    this.editor.off("transaction", this.onTx);
  }
}

/** Build ProseMirror decorations highlighting the active cell, column, and row matching the DoR. */
function buildTableDecorations(
  state: EditorState,
  view: EditorView | null,
  directEditingRef?: MutableRefObject<boolean> | null,
): DecorationSet | null {
  if (view && !view.editable) return null;
  if (directEditingRef && !directEditingRef.current) return null;
  if (!isInTable(state)) return null;

  let rect: ReturnType<typeof selectedRect>;
  try {
    rect = selectedRect(state);
  } catch {
    return null;
  }

  const decos: Decoration[] = [];
  const { map, table, tableStart } = rect;
  const activeRow = rect.top;
  const activeCol = rect.left;

  // Highlight active row (body rows only, matching DoR `tr.row-active td`).
  const isHeaderActiveRow = activeRow === 0 && tableHasHeaderRow(table);
  if (!isHeaderActiveRow) {
    let rowPos = tableStart;
    for (let r = 0; r < table.childCount; r++) {
      const rowNode = table.child(r);
      if (r === activeRow) {
        decos.push(
          Decoration.node(rowPos, rowPos + rowNode.nodeSize, {
            class: "row-active",
          }),
        );
        break;
      }
      rowPos += rowNode.nodeSize;
    }
  }

  // Highlight active column cells and the selected cell's cobalt focus ring.
  const seen = new Set<number>();
  for (let r = 0; r < map.height; r++) {
    const cellOffset = map.map[r * map.width + activeCol];
    if (cellOffset === undefined || seen.has(cellOffset)) continue;
    seen.add(cellOffset);
    const cellNode = table.nodeAt(cellOffset);
    if (!cellNode) continue;
    const isSelected = r === activeRow;
    decos.push(
      Decoration.node(
        tableStart + cellOffset,
        tableStart + cellOffset + cellNode.nodeSize,
        {
          class: isSelected ? "col-active cell-selected" : "col-active",
        },
      ),
    );
  }

  return decos.length > 0 ? DecorationSet.create(state.doc, decos) : null;
}

export const DocTable = Node.create<DocTableOptions>({
  name: "table",
  group: "block",
  content: "tableRow+",
  isolating: true,
  addOptions() {
    return { directEditingRef: null };
  },
  addAttributes() {
    return {
      width: {
        default: "fit" as TableWidth,
        parseHTML: (el: HTMLElement) => {
          const raw = el.getAttribute("data-width") ?? el.getAttribute("width");
          return isAllowedTableWidth(raw) ? raw : "fit";
        },
        renderHTML: (attrs: Record<string, unknown>) => {
          const w = normalizeTableWidth(attrs.width);
          return w !== "fit" ? { "data-width": w } : {};
        },
      },
    };
  },
  extendNodeSchema: (ext) =>
    ext.name === "table" ? { tableRole: "table" } : {},
  parseHTML: () => [{ tag: "table" }],
  renderHTML: ({ HTMLAttributes }) => [
    "table",
    { class: "oa-doc-table", ...HTMLAttributes },
    ["tbody", 0],
  ],
  addNodeView() {
    const directEditingRef = this.options.directEditingRef ?? null;
    return ({ node, editor, getPos }) =>
      new DocTableNodeView(node, editor, getPos, directEditingRef);
  },
});

export const DocTableRow = Node.create({
  name: "tableRow",
  content: "(tableCell | tableHeader)+",
  extendNodeSchema: (ext) =>
    ext.name === "tableRow" ? { tableRole: "row" } : {},
  parseHTML: () => [{ tag: "tr" }],
  renderHTML: () => ["tr", 0],
});

export const DocTableHeader = Node.create({
  name: "tableHeader",
  content: "paragraph+",
  isolating: true,
  extendNodeSchema: (ext) =>
    ext.name === "tableHeader" ? { tableRole: "header_cell" } : {},
  addAttributes: tableCellSchemaAttrs,
  parseHTML: () => [{ tag: "th" }],
  renderHTML: ({ HTMLAttributes }) => ["th", HTMLAttributes, 0],
});

export const DocTableCell = Node.create({
  name: "tableCell",
  content: "paragraph+",
  isolating: true,
  extendNodeSchema: (ext) =>
    ext.name === "tableCell" ? { tableRole: "cell" } : {},
  addAttributes: tableCellSchemaAttrs,
  parseHTML: () => [{ tag: "td" }],
  renderHTML: ({ HTMLAttributes }) => ["td", HTMLAttributes, 0],
});

/** ProseMirror tableEditing + Tab/Shift+Tab navigation + active cell/row/column decorations. */
export const DocTableEditing = Extension.create<DocTableOptions>({
  name: "docTableEditing",
  addOptions() {
    return { directEditingRef: null };
  },
  addKeyboardShortcuts() {
    return {
      Tab: () =>
        handleTableTab(
          this.editor,
          1,
          isTableDirectEditing(this.editor, this.options.directEditingRef),
        ),
      "Shift-Tab": () =>
        handleTableTab(
          this.editor,
          -1,
          isTableDirectEditing(this.editor, this.options.directEditingRef),
        ),
    };
  },
  addProseMirrorPlugins() {
    const editor = this.editor;
    const directEditingRef = this.options.directEditingRef ?? null;
    let currentView: EditorView | null = null;
    return [
      // Prevent prosemirror-tables CellSelection in read-only / suggesting modes
      // so dragging across cells keeps native text selection with zero editing rings.
      new Plugin({
        key: docTableViewerGuardKey,
        filterTransaction(tr) {
          if (
            !isTableDirectEditing(editor, directEditingRef) &&
            tr.selection instanceof CellSelection
          ) {
            return false;
          }
          return true;
        },
        props: {
          handleDOMEvents: {
            mousedown(_view, event) {
              if (isTableDirectEditing(editor, directEditingRef)) return false;
              const target = event.target;
              if (
                target instanceof Element &&
                target.closest("table.oa-doc-table")
              ) {
                // Skip prosemirror-tables mousedown drag handler while keeping native browser text selection.
                return true;
              }
              return false;
            },
          },
        },
      }),
      tableEditing(),
      new Plugin({
        key: docTableDecoKey,
        view(view) {
          currentView = view;
          return {
            destroy() {
              currentView = null;
            },
          };
        },
        props: {
          decorations(state) {
            return buildTableDecorations(state, currentView, directEditingRef);
          },
          handleDOMEvents: {
            mousedown(view, event) {
              if (
                event.button !== 0 ||
                event.shiftKey ||
                !isTableDirectEditing(editor, directEditingRef)
              ) {
                return false;
              }
              const target = event.target;
              if (!(target instanceof HTMLElement)) return false;
              if (target.tagName !== "TD" && target.tagName !== "TH") {
                return false;
              }
              try {
                const pos = view.posAtDOM(target, target.childNodes.length);
                const $pos = view.state.doc.resolve(pos);
                event.preventDefault();
                view.dispatch(
                  view.state.tr.setSelection(TextSelection.near($pos, -1)),
                );
                view.focus();
                return true;
              } catch {
                return false;
              }
            },
          },
        },
      }),
      // Track un-ACKed optimistic table width changes by true Yjs `Y.XmlElement`
      // identity (or strict StepMap mapping when non-Yjs) so save-failure rollback:
      // - never throws RangeError on shifted/deleted tables,
      // - never touches a newly inserted replacement table at the same ordinal,
      // - retires superseded local entries when a remote peer's width edit wins, and
      // - preserves the last acknowledged `ackWidth` across chained edits and local
      //   Undo/Redo until save ACK (`clearPendingTableWidths`) (#6207).
      new Plugin<PendingTableWidthEntry[]>({
        key: docTableWidthPendingKey,
        state: {
          init: () => [],
          apply(tr, prev, oldState, newState) {
            const meta = tr.getMeta(DOC_TABLE_WIDTH_PENDING_META) as
              | PendingTableWidthMeta
              | undefined;
            if (meta?.kind === "clear") return [];
            if (meta?.kind === "retire") {
              if (prev.length === 0 || meta.elements.length === 0) return prev;
              const retired = new Set(meta.elements);
              return prev.filter(
                (entry) =>
                  entry.yElement === null || !retired.has(entry.yElement),
              );
            }

            let next = prev;
            if (tr.docChanged && prev.length > 0) {
              const syncInfo = getYSyncPluginInfo(newState);
              const ySyncMeta = (
                syncInfo?.key ? tr.getMeta(syncInfo.key) : tr.getMeta("y-sync$")
              ) as
                | { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean }
                | undefined;
              const um = getYUndoManager(oldState);
              const isLocalYUndoRedo = Boolean(
                ySyncMeta?.isUndoRedoOperation || um?.undoing || um?.redoing,
              );
              const isRemoteYSync = Boolean(
                ySyncMeta?.isChangeOrigin && !isLocalYUndoRedo,
              );

              const mapped: PendingTableWidthEntry[] = [];
              for (const entry of prev) {
                if (entry.yElement !== null) {
                  if (isRemoteYSync) {
                    const livePos = findTablePosForYElement(
                      newState,
                      entry.yElement,
                    );
                    if (livePos === null) {
                      // Table deleted remotely; retire pending rollback entry.
                      continue;
                    }
                    const liveNode = newState.doc.nodeAt(livePos);
                    if (liveNode?.type.name !== "table") continue;
                    const liveWidth = normalizeTableWidth(liveNode.attrs.width);
                    if (liveWidth !== entry.lastObservedWidth) {
                      // A remote peer's width edit won on this table; retire
                      // our superseded local rollback entry so save_failed
                      // never overwrites the peer's width.
                      continue;
                    }
                    mapped.push({ ...entry, pos: livePos });
                    continue;
                  }
                  if (isLocalYUndoRedo) {
                    const livePos = findTablePosForYElement(
                      newState,
                      entry.yElement,
                    );
                    const liveNode =
                      livePos !== null ? newState.doc.nodeAt(livePos) : null;
                    if (livePos !== null && liveNode?.type.name === "table") {
                      mapped.push({
                        ...entry,
                        pos: livePos,
                        lastObservedWidth: normalizeTableWidth(
                          liveNode.attrs.width,
                        ),
                      });
                    } else {
                      mapped.push(entry);
                    }
                    continue;
                  }
                  // Local non-undo edits keep exact Y.XmlElement identity.
                  mapped.push(entry);
                  continue;
                }
                // Non-Yjs fallback: map strictly via StepMap without guessing by ordinal.
                if (meta?.kind === "record" && entry.pos === meta.pos) {
                  mapped.push(entry);
                  continue;
                }
                const res = tr.mapping.mapResult(entry.pos, 1);
                if (
                  res.deletedAfter ||
                  res.pos < 0 ||
                  res.pos >= newState.doc.content.size
                ) {
                  continue;
                }
                if (newState.doc.nodeAt(res.pos)?.type.name !== "table") {
                  continue;
                }
                mapped.push({ ...entry, pos: res.pos });
              }
              next = mapped;
            }

            if (meta?.kind === "record") {
              const existingIdx = next.findIndex((e) =>
                meta.yElement !== null
                  ? e.yElement === meta.yElement
                  : e.yElement === null && e.pos === meta.pos,
              );
              if (existingIdx >= 0) {
                // Keep the original last-acknowledged `ackWidth` intact until save ACK,
                // while advancing `lastObservedWidth` to the latest local edit.
                return next.map((e, i) =>
                  i === existingIdx
                    ? {
                        ...e,
                        pos: meta.pos,
                        lastObservedWidth: meta.nextWidth,
                      }
                    : e,
                );
              }
              return [
                ...next,
                {
                  yElement: meta.yElement,
                  pos: meta.pos,
                  ackWidth: meta.previousWidth,
                  lastObservedWidth: meta.nextWidth,
                },
              ];
            }

            return next;
          },
        },
        view(editorView) {
          const syncInfo = getYSyncPluginInfo(editorView.state);
          if (!syncInfo) return {};
          // Also retire pending entries when a remote peer overwrites `width`
          // via Yjs even with the same value (peer LWW win on equal width).
          const onDeep = (
            events: Y.YEvent<Y.AbstractType<unknown>>[],
            yTr: Y.Transaction,
          ) => {
            if (editor.isDestroyed) return;
            if (
              yTr.origin === syncInfo.key ||
              yTr.origin instanceof Y.UndoManager
            ) {
              return;
            }
            const touched: Y.XmlElement[] = [];
            for (const ev of events) {
              if (
                ev.target instanceof Y.XmlElement &&
                ev.target.nodeName === "table" &&
                ev.changes.keys.has("width")
              ) {
                touched.push(ev.target);
              }
            }
            if (touched.length === 0) return;
            const pending = getPendingTableWidths(editorView.state);
            if (
              !pending.some(
                (e) => e.yElement !== null && touched.includes(e.yElement),
              )
            ) {
              return;
            }
            editorView.dispatch(
              editorView.state.tr
                .setMeta(DOC_TABLE_WIDTH_PENDING_META, {
                  kind: "retire",
                  elements: touched,
                } satisfies PendingTableWidthMeta)
                .setMeta("addToHistory", false),
            );
          };
          syncInfo.frag.observeDeep(onDeep);
          return {
            destroy() {
              syncInfo.frag.unobserveDeep(onDeep);
            },
          };
        },
      }),
      // DoR deleted-table recovery banner (dor-6117-v1.html:1377-1383): non-persistent
      // widget decoration rendered at the deletion point until undone or superseded,
      // and restored across multi-step undo/redo sequences in both Yjs and PM history.
      new Plugin<DeletedTableBannerState>({
        key: docTableDeletedBannerKey,
        state: {
          init: () => EMPTY_BANNER_STATE,
          apply(tr, prev, oldState, newState) {
            const deletedMeta = tr.getMeta(DOC_TABLE_DELETED_META) as
              | { pos: number; tableIndex: number; node: PMNode | null }
              | null
              | undefined;
            if (deletedMeta !== undefined) {
              if (!deletedMeta) return EMPTY_BANNER_STATE;
              return {
                visiblePos: deletedMeta.pos,
                undoStack: [
                  ...mapUndoStackPositions(
                    prev.undoStack,
                    tr,
                    newState.doc,
                    -1,
                  ),
                  {
                    tableIndex: deletedMeta.tableIndex,
                    pos: deletedMeta.pos,
                    node: deletedMeta.node,
                  },
                ],
                redoStack: [],
              };
            }
            if (!isTableDirectEditing(editor, directEditingRef)) {
              return EMPTY_BANNER_STATE;
            }
            if (!tr.docChanged) {
              return prev;
            }

            const oldTables = collectTables(oldState.doc);
            const newTables = collectTables(newState.doc);

            // Tiptap StarterKit's TrailingNode can append an empty paragraph synchronously
            // inside an undo/redo or remote y-sync$ dispatch when the doc ends in a table.
            // Preserve the current banner and stacks across that synthetic normalization.
            if (isTrailingNodeAppendTr(tr, oldState, newState)) {
              return rebaseStacksForExternalTr(
                prev,
                oldTables,
                newTables,
                tr,
                oldState.doc,
                newState.doc,
              );
            }

            const um = getYUndoManager(oldState);
            const yjsOp: "undo" | "redo" | null = um?.undoing
              ? "undo"
              : um?.redoing
                ? "redo"
                : null;
            const historyMeta = isHistoryTransaction(tr)
              ? (tr.getMeta("history$") as { redo?: boolean } | undefined)
              : undefined;
            const op: "undo" | "redo" | null =
              yjsOp ??
              (historyMeta ? (historyMeta.redo ? "redo" : "undo") : null);

            // Rebase ordinals and banner position across non-history / remote Yjs updates
            // so prepended or removed peer tables never desync local undo/redo recovery banners.
            if (
              op === null &&
              (tr.getMeta("addToHistory") === false ||
                Boolean(tr.getMeta("y-sync$")))
            ) {
              return rebaseStacksForExternalTr(
                prev,
                oldTables,
                newTables,
                tr,
                oldState.doc,
                newState.doc,
              );
            }

            if (op === "undo") {
              if (
                newTables.length > oldTables.length &&
                prev.undoStack.length > 0
              ) {
                const expected = prev.undoStack[prev.undoStack.length - 1];
                const restoredIndex = findAddedTableIndex(
                  oldTables,
                  newTables,
                  tr,
                  newState.doc,
                  expected.tableIndex,
                  expected.node,
                );
                const restoredTable = newTables[restoredIndex];
                if (
                  restoredTable &&
                  (restoredIndex === expected.tableIndex ||
                    (expected.node !== null &&
                      restoredTable.node.eq(expected.node)))
                ) {
                  return {
                    visiblePos: null,
                    undoStack: mapUndoStackPositions(
                      prev.undoStack.slice(0, -1),
                      tr,
                      newState.doc,
                      -1,
                    ),
                    redoStack: [...prev.redoStack, restoredIndex],
                  };
                }
              }
              return {
                visiblePos: null,
                undoStack: mapUndoStackPositions(
                  prev.undoStack,
                  tr,
                  newState.doc,
                  -1,
                ),
                redoStack: prev.redoStack,
              };
            }

            if (op === "redo") {
              if (
                newTables.length < oldTables.length &&
                prev.redoStack.length > 0
              ) {
                const expectedIndex = prev.redoStack[prev.redoStack.length - 1];
                const removedIndex = findRemovedTableIndex(
                  oldTables,
                  newTables,
                  tr,
                  newState.doc,
                  expectedIndex,
                );
                const removedTable = oldTables[removedIndex];
                if (removedIndex === expectedIndex && removedTable) {
                  const delPos = Math.max(
                    0,
                    Math.min(removedTable.pos, newState.doc.content.size),
                  );
                  return {
                    visiblePos: delPos,
                    undoStack: [
                      ...mapUndoStackPositions(
                        prev.undoStack,
                        tr,
                        newState.doc,
                        -1,
                      ),
                      {
                        tableIndex: removedIndex,
                        pos: delPos,
                        node: removedTable.node,
                      },
                    ],
                    redoStack: prev.redoStack.slice(0, -1),
                  };
                }
              }
              return {
                visiblePos: null,
                undoStack: mapUndoStackPositions(
                  prev.undoStack,
                  tr,
                  newState.doc,
                  -1,
                ),
                redoStack: prev.redoStack,
              };
            }

            // Fresh non-history edit invalidates redo and dismisses any visible banner,
            // while keeping prior deleted-table undo markers for later undo/redo cycles.
            return {
              visiblePos: null,
              undoStack: mapUndoStackPositions(
                prev.undoStack,
                tr,
                newState.doc,
                -1,
              ),
              redoStack: [],
            };
          },
        },
        props: {
          decorations(state) {
            if (!isTableDirectEditing(editor, directEditingRef)) return null;
            const info = docTableDeletedBannerKey.getState(state);
            if (!info || info.visiblePos === null) return null;
            const safePos = Math.max(
              0,
              Math.min(info.visiblePos, state.doc.content.size),
            );
            const widget = Decoration.widget(
              safePos,
              () => {
                const banner = document.createElement("div");
                banner.className = "oa-deleted-banner";
                banner.contentEditable = "false";
                banner.setAttribute("role", "status");
                banner.setAttribute("aria-live", "polite");
                banner.setAttribute("data-table-deleted-banner", "");

                const msg = document.createElement("span");
                msg.textContent = "Table removed from document.";

                const btn = document.createElement("button");
                btn.type = "button";
                btn.textContent = "Undo delete";
                btn.setAttribute("data-table-undo-delete", "");
                btn.addEventListener("pointerdown", (e) => {
                  if (e.pointerType === "mouse") e.preventDefault();
                });
                btn.addEventListener("mousedown", (e) => e.preventDefault());
                btn.addEventListener("click", (e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  editor.commands.undo();
                  editor.view.focus();
                });

                banner.append(msg, btn);
                return banner;
              },
              { side: -1, ignoreSelection: true },
            );
            return DecorationSet.create(state.doc, [widget]);
          },
        },
      }),
    ];
  },
});
