import { isAllowedTableAlign, type TableAlign } from "@oa/doc-schema";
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

export const DOC_TABLE_REFRESH_META = "oaDocTableRefresh$";
const DOC_TABLE_DELETED_META = "oaDocTableDeleted$";
const docTableDecoKey = new PluginKey("oaDocTableDecorations");
const docTableViewerGuardKey = new PluginKey("oaDocTableViewerGuard");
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

  return {
    stageEl,
    tablePos,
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

/** Native ProseMirror NodeView for `table` rendering the DoR stage/shell/wrap/scroll-fade/edge-handles. */
class DocTableNodeView implements NodeView {
  dom: HTMLDivElement;
  contentDOM: HTMLTableSectionElement;
  private shell: HTMLDivElement;
  private wrap: HTMLDivElement;
  private addColBtn: HTMLButtonElement | null = null;
  private addRowBtn: HTMLButtonElement | null = null;
  private hintEl: HTMLDivElement | null = null;
  private ro: ResizeObserver | null = null;
  private editor: Editor;
  private getPos: () => number | undefined;
  private directEditingRef: MutableRefObject<boolean> | null;
  private node: PMNode;
  private onWrapScroll: () => void;
  private onWindowResize: () => void;
  private onTx: () => void;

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
    this.onWindowResize = () => this.updateScrollFade();
    this.onTx = () => this.syncModeAndSelection();

    wrap.addEventListener("scroll", this.onWrapScroll, { passive: true });
    window.addEventListener("resize", this.onWindowResize);
    if (typeof ResizeObserver !== "undefined") {
      this.ro = new ResizeObserver(() => this.updateScrollFade());
      this.ro.observe(wrap);
      this.ro.observe(table);
    }
    editor.on("transaction", this.onTx);

    this.syncWidthClass();
    this.syncModeAndSelection();
    this.updateScrollFade();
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
    this.updateScrollFade();
    return true;
  }

  stopEvent(event: Event): boolean {
    const target = event.target;
    if (!(target instanceof globalThis.Node)) return false;
    if (
      this.addColBtn?.contains(target) ||
      this.addRowBtn?.contains(target) ||
      this.hintEl?.contains(target)
    ) {
      return true;
    }
    const targetEl = target instanceof Element ? target : target.parentElement;
    if (targetEl?.closest(".oa-table-toolbar")) {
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
    this.wrap.removeEventListener("scroll", this.onWrapScroll);
    window.removeEventListener("resize", this.onWindowResize);
    this.ro?.disconnect();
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
  extendNodeSchema: (ext) =>
    ext.name === "table" ? { tableRole: "table" } : {},
  parseHTML: () => [{ tag: "table" }],
  renderHTML: () => ["table", { class: "oa-doc-table" }, ["tbody", 0]],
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
