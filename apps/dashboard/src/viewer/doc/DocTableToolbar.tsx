import {
  parseTableWidthPx,
  type TableAlign,
  type TableWidthPreset,
} from "@oa/doc-schema";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@oa/ui/shadcn";
import type { Editor } from "@tiptap/core";
import { isInTable } from "@tiptap/pm/tables";
import { useEditorState } from "@tiptap/react";
import { Table2 } from "lucide-react";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  type ActiveTableInfo,
  addTableColumnRight,
  addTableRowBelow,
  DOC_TABLE_CLOSE_WIDTH_MENU_EVENT,
  deleteCurrentTable,
  deleteTableColumn,
  deleteTableRow,
  formatTableWidthLabel,
  getActiveTableInfo,
  insertTable,
  setTableColumnAlign,
  setTableWidth,
  toggleTableHeaderRow,
} from "./DocTable";

function TableWidthSvg() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M1 3v10M15 3v10M3.5 8h9M6 5.5 3.5 8 6 10.5M10 5.5 12.5 8 10 10.5" />
    </svg>
  );
}

function ChevDownSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function AlignLeftSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M21 6H3M15 12H3M17 18H3" />
    </svg>
  );
}

function AlignCenterSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M21 6H3M17 12H7M19 18H5" />
    </svg>
  );
}

function AlignRightSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M21 6H3M21 12H9M21 18H7" />
    </svg>
  );
}

function RowPlusSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 7h18v4H3zM12 14v6M9 17h6" />
    </svg>
  );
}

function ColPlusSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 3v18h4V3zM14 12h6M17 9v6" />
    </svg>
  );
}

function HeaderRowSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 10h18" />
    </svg>
  );
}

function TrashSvg() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" />
    </svg>
  );
}

const ALIGN_OPTIONS: {
  value: TableAlign;
  title: string;
  Icon: typeof AlignLeftSvg;
}[] = [
  { value: "left", title: "Align left", Icon: AlignLeftSvg },
  { value: "center", title: "Align center", Icon: AlignCenterSvg },
  { value: "right", title: "Align right", Icon: AlignRightSvg },
];

const WIDTH_PRESET_ITEMS: {
  value: TableWidthPreset;
  label: string;
  desc: string;
  barPx: number;
}[] = [
  { value: "fit", label: "Fit", desc: "Match text column", barPx: 12 },
  { value: "wide", label: "Wide", desc: "Extend into margins", barPx: 19 },
  { value: "full", label: "Full", desc: "Fill document pane", barPx: 26 },
];

/**
 * Compact floating table action bar anchored above the active table stage (#6117, #6207).
 * Portaled into `.oa-table-stage` so it aligns flush with the table without scroll drift
 * and stays completely absent in read-only or suggesting modes.
 */
export function DocTableToolbar({
  editor,
  directEditing,
}: {
  editor: Editor;
  directEditing: boolean;
}) {
  const info: ActiveTableInfo | null = useEditorState({
    editor,
    selector: ({ editor: e }) => getActiveTableInfo(e, directEditing),
    equalityFn: (a, b) => {
      if (a === b) return true;
      if (!a || !b) return false;
      return (
        a.stageEl === b.stageEl &&
        a.tablePos === b.tablePos &&
        a.width === b.width &&
        a.align === b.align &&
        a.rowIndex === b.rowIndex &&
        a.colIndex === b.colIndex &&
        a.rowCount === b.rowCount &&
        a.colCount === b.colCount &&
        a.hasHeaderRow === b.hasHeaderRow &&
        a.canDeleteRow === b.canDeleteRow &&
        a.canDeleteCol === b.canDeleteCol
      );
    },
  });

  const [menuTablePos, setMenuTablePos] = useState<number | null>(null);
  const widthBtnRef = useRef<HTMLButtonElement>(null);
  const widthMenuRef = useRef<HTMLDivElement>(null);

  const touchSelRef = useRef<{
    doc: Editor["state"]["doc"];
    selection: Editor["state"]["selection"];
  } | null>(null);

  const activeTablePos = info?.tablePos ?? null;
  const widthMenuOpen =
    directEditing && activeTablePos !== null && menuTablePos === activeTablePos;
  const closeWidthMenu = useCallback(() => setMenuTablePos(null), []);

  useEffect(() => {
    window.addEventListener(DOC_TABLE_CLOSE_WIDTH_MENU_EVENT, closeWidthMenu);
    return () =>
      window.removeEventListener(
        DOC_TABLE_CLOSE_WIDTH_MENU_EVENT,
        closeWidthMenu,
      );
  }, [closeWidthMenu]);

  // Dismiss menu on pointerdown outside trigger & menu.
  useEffect(() => {
    if (!widthMenuOpen) return;
    const onOutsidePointerDown = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof globalThis.Node)) return;
      if (
        widthMenuRef.current?.contains(target) ||
        widthBtnRef.current?.contains(target)
      ) {
        return;
      }
      setMenuTablePos(null);
    };
    document.addEventListener("pointerdown", onOutsidePointerDown);
    return () =>
      document.removeEventListener("pointerdown", onOutsidePointerDown);
  }, [widthMenuOpen]);

  // Focus active radio item when opening the width menu (DoR v2).
  useEffect(() => {
    if (!widthMenuOpen) return;
    const menu = widthMenuRef.current;
    if (!menu) return;
    const checked = menu.querySelector<HTMLButtonElement>(
      'button[role="menuitemradio"][aria-checked="true"]',
    );
    const first = menu.querySelector<HTMLButtonElement>(
      'button[role="menuitemradio"]',
    );
    (checked ?? first)?.focus({ preventScroll: true });
  }, [widthMenuOpen]);

  if (!directEditing || !info?.stageEl.isConnected) return null;

  const preventMouseFocusLoss = (e: React.MouseEvent) => e.preventDefault();

  // Never call preventDefault() on touch/pen pointerdown: WebKit suppresses the
  // subsequent click event (and breaks native horizontal panning) when touch
  // pointerdown is canceled. Keep mouse pointerdown prevention for desktop, and
  // snapshot the active table selection on touch so onClick executes reliably
  // even if a mobile browser blurs contenteditable before click fires.
  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === "mouse") {
      e.preventDefault();
      touchSelRef.current = null;
      return;
    }
    if (!editor.isDestroyed && isInTable(editor.state)) {
      touchSelRef.current = {
        doc: editor.state.doc,
        selection: editor.state.selection,
      };
    } else {
      touchSelRef.current = null;
    }
  };

  const runTableAction = (action: () => boolean) => {
    const snap = touchSelRef.current;
    touchSelRef.current = null;
    if (
      !editor.isDestroyed &&
      !isInTable(editor.state) &&
      snap &&
      snap.doc === editor.state.doc
    ) {
      editor.view.dispatch(editor.state.tr.setSelection(snap.selection));
    }
    action();
  };

  const widthLabel = formatTableWidthLabel(info.width);
  const isCustomWidth = parseTableWidthPx(info.width) !== null;

  const applyPreset = (preset: TableWidthPreset) => {
    runTableAction(() =>
      setTableWidth(editor, preset, { tablePos: info.tablePos }),
    );
    setMenuTablePos(null);
    widthBtnRef.current?.focus({ preventScroll: true });
  };

  const handleWidthTriggerKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
  ) => {
    if (e.ctrlKey || e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === "z") {
        e.preventDefault();
        if (e.shiftKey) editor.commands.redo();
        else editor.commands.undo();
        return;
      }
      if (k === "y") {
        e.preventDefault();
        editor.commands.redo();
        return;
      }
    }
    if (e.key === "ArrowDown" && !widthMenuOpen) {
      e.preventDefault();
      setMenuTablePos(info.tablePos);
    }
  };

  const handleWidthMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const menu = widthMenuRef.current;
    if (!menu) return;
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      setMenuTablePos(null);
      widthBtnRef.current?.focus({ preventScroll: true });
      return;
    }
    const items = Array.from(
      menu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]'),
    );
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus({ preventScroll: true });
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus({ preventScroll: true });
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(idx + 1) % items.length]?.focus({ preventScroll: true });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length]?.focus({
        preventScroll: true,
      });
    }
  };

  return createPortal(
    <>
      <div
        className="oa-table-toolbar visible"
        role="toolbar"
        aria-label="Table actions"
        data-doc-table-toolbar=""
        contentEditable={false}
      >
        <button
          ref={widthBtnRef}
          type="button"
          className="oa-tt-btn oa-tt-width"
          data-table-action="width"
          aria-haspopup="menu"
          aria-expanded={widthMenuOpen}
          aria-label={`Table width, ${widthLabel}`}
          title="Table width"
          onPointerDown={handlePointerDown}
          onMouseDown={preventMouseFocusLoss}
          onKeyDown={handleWidthTriggerKeyDown}
          onClick={() =>
            setMenuTablePos((prev) =>
              prev === info.tablePos ? null : info.tablePos,
            )
          }
        >
          <TableWidthSvg />
          <span>{widthLabel}</span>
          <ChevDownSvg />
        </button>

        <div className="oa-tt-sep" aria-hidden="true" />

        <div className="oa-tt-scroll" data-table-toolbar-scroll="">
          <fieldset className="oa-tt-group" aria-label="Column alignment">
            <span className="oa-tt-label">Align</span>
            {ALIGN_OPTIONS.map(({ value, title, Icon }) => (
              <button
                key={value}
                type="button"
                className="oa-tt-btn"
                data-align={value}
                data-table-action={`align-${value}`}
                aria-pressed={info.align === value}
                aria-label={title}
                title={title}
                onPointerDown={handlePointerDown}
                onMouseDown={preventMouseFocusLoss}
                onClick={() =>
                  runTableAction(() => setTableColumnAlign(editor, value))
                }
              >
                <Icon />
              </button>
            ))}
          </fieldset>

          <div className="oa-tt-sep" aria-hidden="true" />

          <fieldset className="oa-tt-group" aria-label="Row actions">
            <span className="oa-tt-label">Row</span>
            <button
              type="button"
              className="oa-tt-btn"
              data-table-action="add-row"
              title="Insert row below"
              aria-label="Insert row below"
              onPointerDown={handlePointerDown}
              onMouseDown={preventMouseFocusLoss}
              onClick={() => runTableAction(() => addTableRowBelow(editor))}
            >
              <RowPlusSvg />
              <span>Below</span>
            </button>
            <button
              type="button"
              className="oa-tt-btn danger"
              data-table-action="del-row"
              disabled={!info.canDeleteRow}
              title="Delete row"
              aria-label="Delete row"
              onPointerDown={handlePointerDown}
              onMouseDown={preventMouseFocusLoss}
              onClick={() => runTableAction(() => deleteTableRow(editor))}
            >
              Delete
            </button>
          </fieldset>

          <div className="oa-tt-sep" aria-hidden="true" />

          <fieldset className="oa-tt-group" aria-label="Column actions">
            <span className="oa-tt-label">Col</span>
            <button
              type="button"
              className="oa-tt-btn"
              data-table-action="add-col"
              title="Insert column right"
              aria-label="Insert column right"
              onPointerDown={handlePointerDown}
              onMouseDown={preventMouseFocusLoss}
              onClick={() => runTableAction(() => addTableColumnRight(editor))}
            >
              <ColPlusSvg />
              <span>Right</span>
            </button>
            <button
              type="button"
              className="oa-tt-btn danger"
              data-table-action="del-col"
              disabled={!info.canDeleteCol}
              title="Delete column"
              aria-label="Delete column"
              onPointerDown={handlePointerDown}
              onMouseDown={preventMouseFocusLoss}
              onClick={() => runTableAction(() => deleteTableColumn(editor))}
            >
              Delete
            </button>
          </fieldset>

          <div className="oa-tt-sep" aria-hidden="true" />

          <button
            type="button"
            className="oa-tt-btn"
            data-table-action="toggle-header"
            aria-pressed={info.hasHeaderRow}
            title="Toggle header row"
            aria-label="Toggle header row"
            onPointerDown={handlePointerDown}
            onMouseDown={preventMouseFocusLoss}
            onClick={() => runTableAction(() => toggleTableHeaderRow(editor))}
          >
            <HeaderRowSvg />
            <span>Header</span>
          </button>
        </div>

        <div className="oa-tt-pin" data-table-toolbar-pin="">
          <div className="oa-tt-sep" aria-hidden="true" />

          <button
            type="button"
            className="oa-tt-btn danger"
            data-table-action="del-table"
            title="Delete table"
            aria-label="Delete table"
            onPointerDown={handlePointerDown}
            onMouseDown={preventMouseFocusLoss}
            onClick={() => runTableAction(() => deleteCurrentTable(editor))}
          >
            <TrashSvg />
          </button>
        </div>
      </div>

      {widthMenuOpen && (
        <div
          ref={widthMenuRef}
          className="oa-table-width-menu"
          role="menu"
          aria-label="Table width"
          data-table-width-menu=""
          contentEditable={false}
          onKeyDown={handleWidthMenuKeyDown}
        >
          {WIDTH_PRESET_ITEMS.map(({ value, label, desc, barPx }) => {
            const checked = info.width === value;
            return (
              <button
                key={value}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                tabIndex={-1}
                data-table-width-option={value}
                onPointerDown={handlePointerDown}
                onMouseDown={preventMouseFocusLoss}
                onClick={() => applyPreset(value)}
              >
                <i
                  aria-hidden="true"
                  style={{ "--bar": `${barPx}px` } as CSSProperties}
                />
                <span>
                  {label}
                  <small>{desc}</small>
                </span>
                <em aria-hidden="true">{checked ? "✓" : ""}</em>
              </button>
            );
          })}
          {isCustomWidth && (
            <div
              className="oa-table-width-custom-note"
              data-table-width-custom-note=""
            >
              Custom · {widthLabel}
            </div>
          )}
        </div>
      )}
    </>,
    info.stageEl,
  );
}

const GRID_ROWS = [1, 2, 3, 4] as const;
const GRID_COLS = [1, 2, 3, 4] as const;

/**
 * 4x4 grid picker popover for inserting a GFM table (#6117 DoR).
 * Reused by both DocBottomBar (floating bar) and legacy Toolbar.
 */
export function InsertTableButton({
  editor,
  side = "top",
  triggerClassName = "oa-fb-btn",
  active = false,
}: {
  editor: Editor;
  side?: "top" | "bottom";
  triggerClassName?: string;
  active?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [gridHover, setGridHover] = useState({ rows: 3, cols: 3 });
  const [headerRow, setHeaderRow] = useState(true);

  useEffect(() => {
    if (open) {
      setGridHover({ rows: 3, cols: 3 });
    }
  }, [open]);

  const handleInsert = useCallback(
    (rows: number, cols: number) => {
      insertTable(editor, { rows, cols, withHeaderRow: headerRow });
      setOpen(false);
    },
    [editor, headerRow],
  );

  const handleGridKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    r: number,
    c: number,
  ) => {
    let nr = r;
    let nc = c;
    if (e.key === "ArrowRight") nc = Math.min(4, c + 1);
    else if (e.key === "ArrowLeft") nc = Math.max(1, c - 1);
    else if (e.key === "ArrowDown") nr = Math.min(4, r + 1);
    else if (e.key === "ArrowUp") nr = Math.max(1, r - 1);
    else return;
    e.preventDefault();
    setGridHover({ rows: nr, cols: nc });
    const parent = e.currentTarget.parentElement;
    const next = parent?.querySelector<HTMLButtonElement>(
      `[data-gr="${nr}"][data-gc="${nc}"]`,
    );
    next?.focus();
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverAnchor asChild>
            <button
              type="button"
              className={`${triggerClassName}${open || active ? " on" : ""}`}
              aria-label="Insert table"
              aria-haspopup="dialog"
              aria-expanded={open}
              title="Insert table"
              data-tool="table"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setOpen((prev) => !prev)}
            >
              <Table2 className="size-3.5" aria-hidden="true" />
            </button>
          </PopoverAnchor>
        </TooltipTrigger>
        <TooltipContent
          side={side}
          sideOffset={side === "top" ? 8 : 4}
          collisionPadding={8}
        >
          Insert table
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        side={side}
        align="center"
        sideOffset={10}
        collisionPadding={8}
        className="oa-insert-popover"
        data-table-insert-popover=""
        aria-label="Insert table"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div className="oa-pop-head">
          <span className="oa-pop-title">
            Insert {gridHover.rows}×{gridHover.cols} table
          </span>
          <span className="oa-pop-dim">
            {gridHover.rows}×{gridHover.cols}
          </span>
        </div>
        <fieldset className="oa-grid-picker" aria-label="Table size">
          {GRID_ROWS.map((r) =>
            GRID_COLS.map((c) => {
              const isAct = r <= gridHover.rows && c <= gridHover.cols;
              return (
                <button
                  key={`${r}-${c}`}
                  type="button"
                  className={`oa-grid-cell${isAct ? " active" : ""}`}
                  data-gr={r}
                  data-gc={c}
                  aria-label={`Insert ${r} by ${c} table`}
                  onMouseEnter={() => setGridHover({ rows: r, cols: c })}
                  onFocus={() => setGridHover({ rows: r, cols: c })}
                  onKeyDown={(e) => handleGridKeyDown(e, r, c)}
                  onPointerDown={(e) => {
                    if (e.pointerType === "mouse") e.preventDefault();
                  }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleInsert(r, c)}
                />
              );
            }),
          )}
        </fieldset>
        <div className="oa-pop-foot">
          <label className="oa-pop-toggle">
            <input
              type="checkbox"
              checked={headerRow}
              onChange={(e) => setHeaderRow(e.target.checked)}
            />
            <span>Header row on</span>
          </label>
          <span className="oa-pop-max">max 4×4</span>
        </div>
      </PopoverContent>
    </Popover>
  );
}
