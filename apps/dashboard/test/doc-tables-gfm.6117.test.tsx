// #6117 Slice 2: Editable Tables & Full GFM in Docs UI (self-hosted & HOSTED=1).
import {
  docFragment,
  docToMarkdown,
  docToYXmlFragment,
  markdownToDoc,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render } from "@testing-library/react";
import { Editor, Extension } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import {
  closeHistory,
  history as pmHistory,
  redo as pmRedo,
  undo as pmUndo,
} from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import { CellSelection, TableMap } from "@tiptap/pm/tables";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  buildDocAnchor,
  resolveDocAnchor,
} from "../src/viewer/doc/commentAnchors";
import { DocEditor } from "../src/viewer/doc/DocEditor";
import {
  addTableColumnAtEnd,
  addTableColumnRight,
  addTableRowAtEnd,
  addTableRowBelow,
  deleteCurrentTable,
  deleteTableColumn,
  deleteTableRow,
  getActiveTableInfo,
  handleTableTab,
  insertTable,
  setTableColumnAlign,
  toggleTableHeaderRow,
} from "../src/viewer/doc/DocTable";
import { contentExtensions } from "../src/viewer/doc/extensions";
import type { DocMode } from "../src/viewer/doc/suggestions";
import { fakeProviders } from "./doc-fake-provider";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const noRects = () => Object.assign([], { item: () => null });
Range.prototype.getClientRects ??= noRects as never;
Range.prototype.getBoundingClientRect ??= (() =>
  new DOMRect(0, 0, 0, 0)) as never;
Element.prototype.scrollIntoView ??= (() => {}) as never;

const FINQORE_GFM_DOC = `# API v2 Integration Guide

## Webhook Payload Schema

| Field | Type | Required | Description |
| :--- | :---: | :---: | ---: |
| \`event_id\` | \`string\` | **Yes** | Unique ID from [docs](https://example.com/webhooks) |
| \`amount_cents\` | \`integer\` | **Yes** | Minor units, e.g. \`1999\` for **$19.99** |
| \`legacy_tag\` | \`string\` | ~~No~~ | *Deprecated* field with \`a \\| b\` pipe |

> [!NOTE]
> Ledger balances refresh asynchronously after each settlement batch completes.

> [!TIP]
> Send an \`Idempotency-Key\` header on retries.

> [!IMPORTANT]
> Webhook endpoints must respond with \`2xx\` within 5 seconds.

> [!WARNING]
> Legacy \`GET /v2/balances\` responses omit pending holds.

> [!CAUTION]
> Rotating your signing secret immediately invalidates active signatures.

#### Webhook Signature Verification

##### Timestamp Tolerance Window

###### Replay Protection Notes

See https://docs.finqore.example/v2/webhooks and ~~legacy mode~~[^1].

- [x] Migrate transfer creation to \`POST /v2/transfers\`
- Pending staging verification
- [ ] Remove legacy fallback flag

[^1]: Finqore delivers webhook events at least once; deduplicate using \`event_id\`.
`;

const editors: Editor[] = [];
afterEach(() => {
  while (editors.length > 0) editors.pop()?.destroy();
});

function createCollabEditor(md: string) {
  const ydoc = new Y.Doc();
  const { doc } = markdownToDoc(md);
  docToYXmlFragment(doc, docFragment(ydoc));
  const editor = new Editor({
    extensions: [
      ...contentExtensions(),
      Collaboration.configure({ document: ydoc, field: "default" }),
    ],
  });
  editors.push(editor);
  return { editor, ydoc };
}

function createHistoryEditor(md: string) {
  const { json } = markdownToDoc(md);
  const pmHistoryExt = Extension.create({
    name: "testPmHistory",
    addProseMirrorPlugins() {
      return [pmHistory()];
    },
    addCommands() {
      return {
        undo:
          () =>
          ({ state, dispatch }) =>
            pmUndo(state, dispatch),
        redo:
          () =>
          ({ state, dispatch }) =>
            pmRedo(state, dispatch),
      };
    },
  });
  const editor = new Editor({
    extensions: [...contentExtensions(), pmHistoryExt],
    content: json,
  });
  editors.push(editor);
  return { editor, ydoc: null as Y.Doc | null };
}

function seedMarkdown(ydoc: Y.Doc, md: string, origin?: unknown) {
  const { doc } = markdownToDoc(md);
  ydoc.transact(() => {
    docToYXmlFragment(doc, docFragment(ydoc));
  }, origin);
}

function renderDocWithMarkdown(opts: {
  markdown: string;
  suggestingEnabled?: boolean;
  canEdit?: boolean;
  canComment?: boolean;
  role?: "edit" | "suggest" | "read";
  docMode?: DocMode;
}) {
  const { make, made } = fakeProviders();
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={qc}>
      <DocEditor
        artifactId="doc-6117"
        title="API v2 Integration Guide"
        canEdit={opts.canEdit ?? true}
        canComment={opts.canComment ?? true}
        canMention={false}
        viewer={{ name: "Stuart" }}
        viewerId="user-stuart"
        outsider={false}
        suggestingEnabled={opts.suggestingEnabled ?? true}
        docMode={opts.docMode ?? "editing"}
        makeProvider={make}
      />
    </QueryClientProvider>,
  );
  const p = made.last;
  if (!p) throw new Error("FakeProvider did not initialize");
  act(() => {
    p.connect(true);
    p.frame(
      JSON.stringify({
        type: "hello",
        role: opts.role ?? "edit",
        bytes: 120,
        cap: 2097152,
        version: 1,
      }),
    );
    seedMarkdown(p.doc, opts.markdown, p);
  });
  return { ...utils, provider: p };
}

function focusTableCellInDom(
  container: HTMLElement,
  selector: string,
): HTMLElement {
  const cell = container.querySelector<HTMLElement>(selector);
  if (!cell) throw new Error(`Missing table cell: ${selector}`);
  const p = cell.querySelector("p") ?? cell;
  const textNode = p.firstChild ?? p;
  const range = document.createRange();
  range.selectNodeContents(textNode);
  range.collapse(true);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
  });
  return cell;
}

describe("Editable Tables & Full GFM in Docs UI (#6117 Slice 2)", () => {
  it("renders Stuart's Finqore table fixture with inline code, alignment, and full GFM blocks cleanly", () => {
    const { container, provider } = renderDocWithMarkdown({
      markdown: FINQORE_GFM_DOC,
    });

    // Table structure & inline code inside cells
    const table = container.querySelector("table.oa-doc-table");
    expect(table).not.toBeNull();
    expect(table?.querySelectorAll("tr").length).toBe(4);
    expect(table?.querySelectorAll("th").length).toBe(4);
    expect(table?.querySelectorAll("td").length).toBe(12);
    const codeSpans = Array.from(table?.querySelectorAll("td code") ?? []).map(
      (el) => el.textContent,
    );
    expect(codeSpans).toContain("event_id");
    expect(codeSpans).toContain("string");
    expect(codeSpans).toContain("amount_cents");
    expect(codeSpans).toContain("1999");
    expect(codeSpans).toContain("a | b");

    // GFM column alignments preserved in DOM
    const headers = Array.from(table?.querySelectorAll("th") ?? []);
    expect(headers[0]?.getAttribute("data-align")).toBe("left");
    expect(headers[1]?.getAttribute("data-align")).toBe("center");
    expect(headers[2]?.getAttribute("data-align")).toBe("center");
    expect(headers[3]?.getAttribute("data-align")).toBe("right");

    // All 5 GitHub alerts with icon + title outside editable body
    for (const kind of [
      "note",
      "tip",
      "important",
      "warning",
      "caution",
    ] as const) {
      const alertEl = container.querySelector(
        `blockquote.oa-alert[data-alert="${kind}"]`,
      );
      expect(alertEl, `alert ${kind}`).not.toBeNull();
      expect(alertEl?.querySelector(".oa-alert-title svg")).not.toBeNull();
      expect(alertEl?.querySelector(".oa-alert-title")?.textContent).toMatch(
        new RegExp(`^${kind}$`, "i"),
      );
    }

    // H4-H6 headings
    expect(container.querySelector("h4")?.textContent).toBe(
      "Webhook Signature Verification",
    );
    expect(container.querySelector("h5")?.textContent).toBe(
      "Timestamp Tolerance Window",
    );
    expect(container.querySelector("h6")?.textContent).toBe(
      "Replay Protection Notes",
    );

    // Strikethrough, autolink literal, mixed task list, and footnotes
    expect(container.querySelector("s")?.textContent).toBe("No");
    const autolink = Array.from(container.querySelectorAll("a")).find(
      (a) =>
        a.getAttribute("href") === "https://docs.finqore.example/v2/webhooks",
    );
    expect(autolink).toBeDefined();
    expect(container.querySelectorAll("li[data-checked]").length).toBe(2);
    expect(
      container.querySelector('sup[data-footnote-ref="1"]'),
    ).not.toBeNull();
    const fnDef = container.querySelector('div[data-footnote-def="1"]');
    expect(fnDef).not.toBeNull();
    expect(fnDef?.querySelector(".oa-footnote-num")?.textContent).toBe("1.");
    expect(fnDef?.querySelector(".oa-footnote-backref")).not.toBeNull();

    // Lossless Yjs -> Markdown round-trip
    const roundTripped = docToMarkdown(
      yXmlFragmentToDoc(docFragment(provider.doc)),
    );
    expect(roundTripped).toContain("| `event_id` | `string` | **Yes** |");
    expect(roundTripped).toContain("> [!WARNING]");
    expect(roundTripped).toContain("#### Webhook Signature Verification");
    expect(roundTripped).toContain("[^1]: Finqore delivers webhook events");
  });

  it("opens the 4x4 insert table popover from DocBottomBar and inserts header + body tables with undo/redo", () => {
    const { container, provider } = renderDocWithMarkdown({
      markdown: "Intro paragraph",
    });

    const tableBtn = container.querySelector<HTMLButtonElement>(
      "[data-tool='table']",
    );
    expect(tableBtn).not.toBeNull();
    expect(tableBtn).not.toBeDisabled();
    expect(tableBtn?.getAttribute("aria-label")).toBe("Insert table");

    if (!tableBtn) throw new Error("Missing table button");
    fireEvent.click(tableBtn);
    const popover = document.querySelector("[data-table-insert-popover]");
    if (!popover) throw new Error("Missing insert table popover");
    expect(popover.textContent).toContain("Insert 3×3 table");
    expect(popover.textContent).toContain("Header row on");
    expect(popover.textContent).toContain("max 4×4");

    // Hover 4x3 updates live preview title and highlights cells r<=4, c<=3.
    const cell43 = popover.querySelector<HTMLButtonElement>(
      '[data-gr="4"][data-gc="3"]',
    );
    if (!cell43) throw new Error("Missing 4x3 grid cell");
    fireEvent.mouseEnter(cell43);
    expect(popover.textContent).toContain("Insert 4×3 table");
    expect(popover.querySelectorAll(".oa-grid-cell.active").length).toBe(12);

    // Click 3x3 with Header row on -> 1 header row (3 th) + 2 body rows (6 td).
    const cell33 = popover.querySelector<HTMLButtonElement>(
      '[data-gr="3"][data-gc="3"]',
    );
    if (!cell33) throw new Error("Missing 3x3 grid cell");
    fireEvent.click(cell33);
    expect(document.querySelector("[data-table-insert-popover]")).toBeNull();
    const table = container.querySelector("table.oa-doc-table");
    expect(table).not.toBeNull();
    expect(table?.querySelectorAll("tr").length).toBe(3);
    expect(table?.querySelectorAll("th").length).toBe(3);
    expect(table?.querySelectorAll("td").length).toBe(6);

    // Yjs doc has the inserted table node.
    const pmDoc = yXmlFragmentToDoc(docFragment(provider.doc));
    let tables = 0;
    pmDoc.descendants((n) => {
      if (n.type.name === "table") tables++;
    });
    expect(tables).toBe(1);

    // Re-open, uncheck Header row on, insert 2x2 -> 2 body rows (0 th, 4 td).
    fireEvent.click(tableBtn);
    const pop2 = document.querySelector("[data-table-insert-popover]");
    if (!pop2) throw new Error("Missing second insert popover");
    const chk = pop2.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!chk) throw new Error("Missing header row checkbox");
    fireEvent.click(chk);
    expect(chk.checked).toBe(false);
    const cell22 = pop2.querySelector<HTMLButtonElement>(
      '[data-gr="2"][data-gc="2"]',
    );
    if (!cell22) throw new Error("Missing 2x2 grid cell");
    fireEvent.click(cell22);
    const allTables = container.querySelectorAll("table.oa-doc-table");
    expect(allTables.length).toBe(2);
    expect(allTables[1]?.querySelectorAll("th").length).toBe(0);
    expect(allTables[1]?.querySelectorAll("td").length).toBe(4);
  });

  it("supports floating table actions, column alignment, header toggle, edge + handles, Tab/Shift+Tab, and undo/redo", () => {
    const { editor, ydoc } = createCollabEditor(
      [
        "| Name | Role |",
        "| :--- | :--- |",
        "| Ada | Eng |",
        "| Grace | Lead |",
      ].join("\n"),
    );

    // Place selection in row 1, col 0 ("Ada")
    let adaPos = -1;
    editor.state.doc.descendants((n, pos) => {
      if (n.isText && n.text === "Ada") {
        adaPos = pos + 1;
        return false;
      }
      return true;
    });
    expect(adaPos).toBeGreaterThan(0);
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, adaPos),
      ),
    );

    // Align column 0 right -> updates both th and all td in col 0
    expect(setTableColumnAlign(editor, "right")).toBe(true);
    let md = docToMarkdown(yXmlFragmentToDoc(docFragment(ydoc)));
    expect(md).toContain("| ---: | :--- |");

    // Align column 0 center
    expect(setTableColumnAlign(editor, "center")).toBe(true);
    md = docToMarkdown(yXmlFragmentToDoc(docFragment(ydoc)));
    expect(md).toContain("| :---: | :--- |");

    // Add row below -> 4 rows total (1 header + 3 body), inherits column alignment
    expect(addTableRowBelow(editor)).toBe(true);
    expect(editor.state.doc.firstChild?.childCount).toBe(4);
    expect(editor.state.doc.firstChild?.child(2).child(0).attrs.textAlign).toBe(
      "center",
    );

    // Delete newly added row -> back to 3 rows
    expect(deleteTableRow(editor)).toBe(true);
    expect(editor.state.doc.firstChild?.childCount).toBe(3);

    // Add column right -> 3 columns
    expect(addTableColumnRight(editor)).toBe(true);
    expect(editor.state.doc.firstChild?.child(0).childCount).toBe(3);

    // Delete column -> back to 2 columns
    expect(deleteTableColumn(editor)).toBe(true);
    expect(editor.state.doc.firstChild?.child(0).childCount).toBe(2);

    // Edge handle helpers: addColumnAtEnd & addRowAtEnd
    expect(addTableColumnAtEnd(editor, 0)).toBe(true);
    expect(editor.state.doc.firstChild?.child(0).childCount).toBe(3);
    expect(addTableRowAtEnd(editor, 0)).toBe(true);
    expect(editor.state.doc.firstChild?.childCount).toBe(4);

    // Toggle header row off & back on
    expect(toggleTableHeaderRow(editor)).toBe(true);
    expect(editor.state.doc.firstChild?.child(0).child(0).type.name).toBe(
      "tableCell",
    );
    expect(toggleTableHeaderRow(editor)).toBe(true);
    expect(editor.state.doc.firstChild?.child(0).child(0).type.name).toBe(
      "tableHeader",
    );

    // Tab navigation: move to last cell, then Tab adds a new row
    const tableNode = editor.state.doc.firstChild;
    if (!tableNode) throw new Error("Missing table node");
    const lastRowIndex = tableNode.childCount - 1;
    const lastColIndex = tableNode.child(lastRowIndex).childCount - 1;
    let lastCellPos = 1;
    for (let r = 0; r < tableNode.childCount; r++) {
      const row = tableNode.child(r);
      if (r < lastRowIndex) {
        lastCellPos += row.nodeSize;
      } else {
        lastCellPos += 1;
        for (let c = 0; c < lastColIndex; c++) {
          lastCellPos += row.child(c).nodeSize;
        }
        lastCellPos += 2;
      }
    }
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, lastCellPos),
      ),
    );
    const rowsBeforeTab = editor.state.doc.firstChild?.childCount ?? 0;
    expect(handleTableTab(editor, 1, true)).toBe(true);
    expect(editor.state.doc.firstChild?.childCount).toBe(rowsBeforeTab + 1);

    // Shift+Tab moves back to previous cell without adding/removing rows
    const rowsAfterTab = editor.state.doc.firstChild?.childCount ?? 0;
    expect(handleTableTab(editor, -1, true)).toBe(true);
    expect(editor.state.doc.firstChild?.childCount).toBe(rowsAfterTab);

    // Delete table + Undo restores it cleanly
    expect(deleteCurrentTable(editor)).toBe(true);
    expect(editor.state.doc.firstChild?.type.name).not.toBe("table");
    expect(editor.commands.undo()).toBe(true);
    expect(editor.state.doc.firstChild?.type.name).toBe("table");
  });

  it("shows floating table toolbar on cell selection and edge + handles in Editing mode", () => {
    const { container } = renderDocWithMarkdown({
      markdown: [
        "| Endpoint | Status |",
        "| :--- | :---: |",
        "| `GET /v2/accounts` | Stable |",
        "| `POST /v2/transfers` | Stable |",
      ].join("\n"),
    });

    // Edge + handles are present in editable mode
    const addColHandle = container.querySelector<HTMLButtonElement>(
      '[data-table-edge="add-col"]',
    );
    const addRowHandle = container.querySelector<HTMLButtonElement>(
      '[data-table-edge="add-row"]',
    );
    if (!addColHandle || !addRowHandle) {
      throw new Error("Missing edge + handles");
    }

    // Clicking + Add row appends a body row immediately
    expect(container.querySelectorAll("table.oa-doc-table tr").length).toBe(3);
    fireEvent.click(addRowHandle);
    expect(container.querySelectorAll("table.oa-doc-table tr").length).toBe(4);

    // Clicking + adds a column immediately
    expect(container.querySelectorAll("table.oa-doc-table th").length).toBe(2);
    fireEvent.click(addColHandle);
    expect(container.querySelectorAll("table.oa-doc-table th").length).toBe(3);

    // Selecting a cell shows the portaled floating table toolbar
    focusTableCellInDom(container, "table.oa-doc-table td");
    const toolbar = container.querySelector("[data-doc-table-toolbar]");
    if (!toolbar) throw new Error("Missing floating table toolbar");
    expect(
      toolbar.querySelector('[data-table-action="align-left"]'),
    ).not.toBeNull();
    expect(
      toolbar.querySelector('[data-table-action="align-center"]'),
    ).not.toBeNull();
    expect(
      toolbar.querySelector('[data-table-action="align-right"]'),
    ).not.toBeNull();
    expect(
      toolbar.querySelector('[data-table-action="add-row"]'),
    ).not.toBeNull();
    expect(
      toolbar.querySelector('[data-table-action="del-row"]'),
    ).not.toBeNull();
    expect(
      toolbar.querySelector('[data-table-action="add-col"]'),
    ).not.toBeNull();
    expect(
      toolbar.querySelector('[data-table-action="del-col"]'),
    ).not.toBeNull();
    expect(
      toolbar.querySelector('[data-table-action="toggle-header"]'),
    ).not.toBeNull();
    expect(
      toolbar.querySelector('[data-table-action="del-table"]'),
    ).not.toBeNull();

    // Align center via toolbar button updates cell alignment optimistically
    const alignCenterBtn = toolbar.querySelector<HTMLButtonElement>(
      '[data-table-action="align-center"]',
    );
    if (!alignCenterBtn) throw new Error("Missing align center button");
    fireEvent.click(alignCenterBtn);
    expect(
      container
        .querySelector("table.oa-doc-table th")
        ?.getAttribute("data-align"),
    ).toBe("center");
  });

  it("hides all table editing chrome in Read-Only / Viewer mode and Suggesting mode", () => {
    const tableMd = [
      "| Endpoint | Status |",
      "| :--- | :---: |",
      "| `GET /v2/accounts` | Stable |",
    ].join("\n");

    // 1. Read-only viewer
    const ro = renderDocWithMarkdown({
      markdown: tableMd,
      canEdit: false,
      canComment: false,
      role: "read",
      docMode: "viewing",
    });
    expect(ro.container.querySelector("table.oa-doc-table")).not.toBeNull();
    expect(
      ro.container
        .querySelector(".oa-table-stage")
        ?.classList.contains("read-only"),
    ).toBe(true);
    expect(ro.container.querySelector("[data-doc-table-toolbar]")).toBeNull();
    expect(ro.container.querySelector("[data-table-edge]")).toBeNull();
    expect(ro.container.querySelector("[data-table-hint]")).toBeNull();
    expect(ro.container.querySelector("[data-doc-bottom-bar]")).toBeNull();
    ro.unmount();

    // 2. Suggesting mode (Commenter)
    const sug = renderDocWithMarkdown({
      markdown: tableMd,
      canEdit: false,
      canComment: true,
      role: "suggest",
      docMode: "suggesting",
    });
    expect(sug.container.querySelector("table.oa-doc-table")).not.toBeNull();
    expect(
      sug.container
        .querySelector(".oa-table-stage")
        ?.classList.contains("read-only"),
    ).toBe(true);
    expect(sug.container.querySelector("[data-doc-table-toolbar]")).toBeNull();
    expect(sug.container.querySelector("[data-table-edge]")).toBeNull();
    expect(sug.container.querySelector("[data-table-hint]")).toBeNull();
    expect(sug.container.querySelector("[data-tool='table']")).toBeNull();
  });

  it("refuses Row Delete when multi-row selection covers all body rows and refuses Col Delete when all cols are selected (#6117 R1 #1)", () => {
    const { editor } = createCollabEditor(
      [
        "| Endpoint | Status |",
        "| :--- | :---: |",
        "| `GET /v2/a` | Stable |",
        "| `POST /v2/b` | Beta |",
      ].join("\n"),
    );

    const table = editor.state.doc.firstChild;
    if (!table) throw new Error("Missing table");
    const map = TableMap.get(table);
    // Select both body rows (row 1 col 0 through row 2 col 0) like Shift-click.
    const anchorPos = 1 + map.map[1 * map.width];
    const headPos = 1 + map.map[2 * map.width];
    editor.view.dispatch(
      editor.state.tr.setSelection(
        CellSelection.create(editor.state.doc, anchorPos, headPos),
      ),
    );

    const infoMultiRow = getActiveTableInfo(editor, true);
    expect(infoMultiRow?.canDeleteRow).toBe(false);
    expect(deleteTableRow(editor)).toBe(false);
    // All 3 rows (1 header + 2 body) remain intact.
    expect(editor.state.doc.firstChild?.childCount).toBe(3);

    // Select all columns (row 1 col 0 through row 1 col 1).
    const colAnchor = 1 + map.map[1 * map.width + 0];
    const colHead = 1 + map.map[1 * map.width + 1];
    editor.view.dispatch(
      editor.state.tr.setSelection(
        CellSelection.create(editor.state.doc, colAnchor, colHead),
      ),
    );
    const infoAllCols = getActiveTableInfo(editor, true);
    expect(infoAllCols?.canDeleteCol).toBe(false);
    expect(deleteTableColumn(editor)).toBe(false);
    expect(editor.state.doc.firstChild?.child(0).childCount).toBe(2);
  });

  it("round-trips headerless tables cleanly for both creation (Header off) and toggle Header off (#6117 R1 #3)", () => {
    // 1. Creation with Header row off
    const created = createCollabEditor("Intro");
    expect(
      insertTable(created.editor, { rows: 2, cols: 2, withHeaderRow: false }),
    ).toBe(true);
    const createdMd = docToMarkdown(
      yXmlFragmentToDoc(docFragment(created.ydoc)),
    );
    const reparsedCreated = markdownToDoc(createdMd);
    expect(reparsedCreated.changes).toEqual([]);
    const createdTable = reparsedCreated.json.content?.find(
      (n) => n.type === "table",
    );
    expect(createdTable?.content?.[0]?.content?.[0]?.type).toBe("tableCell");
    expect(createdTable?.content?.[0]?.content?.[1]?.type).toBe("tableCell");

    // 2. Existing header table toggled Header off -> export -> reimport
    const toggled = createCollabEditor(
      [
        "| Name | Role |",
        "| :--- | ---: |",
        "| Ada | Eng |",
        "| Grace | Lead |",
      ].join("\n"),
    );
    toggled.editor.view.dispatch(
      toggled.editor.state.tr.setSelection(
        TextSelection.near(toggled.editor.state.doc.resolve(4)),
      ),
    );
    expect(toggleTableHeaderRow(toggled.editor)).toBe(true);
    const toggledMd = docToMarkdown(
      yXmlFragmentToDoc(docFragment(toggled.ydoc)),
    );
    const reparsedToggled = markdownToDoc(toggledMd);
    expect(reparsedToggled.changes).toEqual([]);
    const toggledTable = reparsedToggled.json.content?.[0];
    expect(toggledTable?.content?.[0]?.content?.[0]?.type).toBe("tableCell");
    expect(toggledTable?.content?.[0]?.content?.[1]?.type).toBe("tableCell");
    expect(toggledTable?.content?.[0]?.content?.[1]?.attrs?.textAlign).toBe(
      "right",
    );
  });

  it("isolates structural table mutations in Undo/Redo so insert->delete and add-row->delete restore exact content (#6117 R1 #4)", () => {
    // Scenario A: insert table -> immediately delete -> Undo restores table -> Redo deletes again
    const a = createCollabEditor("Intro");
    expect(
      insertTable(a.editor, { rows: 3, cols: 2, withHeaderRow: true }),
    ).toBe(true);
    // Selection on insert with Header on lands in first body cell (`td`), not `th` (#6117 R1 #6).
    const selCell = a.editor.state.selection.$from.node(-1);
    expect(selCell.type.name).toBe("tableCell");

    expect(deleteCurrentTable(a.editor)).toBe(true);
    const hasTable = (ed: Editor) => {
      let found = false;
      ed.state.doc.descendants((n) => {
        if (n.type.name === "table") found = true;
      });
      return found;
    };
    expect(hasTable(a.editor)).toBe(false);

    // 1st Undo restores the inserted table (not absent!).
    expect(a.editor.commands.undo()).toBe(true);
    expect(hasTable(a.editor)).toBe(true);
    // Redo removes it again.
    expect(a.editor.commands.redo()).toBe(true);
    expect(hasTable(a.editor)).toBe(false);
    // Undo brings it back again.
    expect(a.editor.commands.undo()).toBe(true);
    expect(hasTable(a.editor)).toBe(true);

    // Scenario B: existing 3-row table -> add row (4 rows) -> immediately delete -> Undo restores ALL 4 rows -> Redo deletes again
    const b = createCollabEditor(
      [
        "| Name | Role |",
        "| :--- | :--- |",
        "| Ada | Eng |",
        "| Grace | Lead |",
      ].join("\n"),
    );
    b.editor.view.dispatch(
      b.editor.state.tr.setSelection(
        TextSelection.near(b.editor.state.doc.resolve(20)),
      ),
    );
    expect(addTableRowBelow(b.editor)).toBe(true);
    expect(b.editor.state.doc.firstChild?.childCount).toBe(4);
    expect(deleteCurrentTable(b.editor)).toBe(true);
    expect(hasTable(b.editor)).toBe(false);

    // 1st Undo restores the table WITH the newly added 4th row intact.
    expect(b.editor.commands.undo()).toBe(true);
    expect(b.editor.state.doc.firstChild?.type.name).toBe("table");
    expect(b.editor.state.doc.firstChild?.childCount).toBe(4);

    // Redo re-deletes the table.
    expect(b.editor.commands.redo()).toBe(true);
    expect(hasTable(b.editor)).toBe(false);

    // Undo restores 4 rows, then 2nd Undo reverts back to original 3 rows.
    expect(b.editor.commands.undo()).toBe(true);
    expect(b.editor.state.doc.firstChild?.childCount).toBe(4);
    expect(b.editor.commands.undo()).toBe(true);
    expect(b.editor.state.doc.firstChild?.childCount).toBe(3);
  });

  it("blocks CellSelection in read-only mode so viewer drag across cells shows zero editing highlights (#6117 R1 #5)", () => {
    const { editor } = createCollabEditor(
      [
        "| Endpoint | Status |",
        "| :--- | :---: |",
        "| `GET /v2/a` | Stable |",
        "| `POST /v2/b` | Beta |",
      ].join("\n"),
    );
    editor.setEditable(false);
    const table = editor.state.doc.firstChild;
    if (!table) throw new Error("Missing table");
    const map = TableMap.get(table);
    const anchorPos = 1 + map.map[1 * map.width];
    const headPos = 1 + map.map[2 * map.width];
    editor.view.dispatch(
      editor.state.tr.setSelection(
        CellSelection.create(editor.state.doc, anchorPos, headPos),
      ),
    );
    expect(editor.state.selection instanceof CellSelection).toBe(false);
    expect(editor.view.dom.querySelectorAll(".selectedCell").length).toBe(0);
    expect(editor.view.dom.querySelectorAll(".cell-selected").length).toBe(0);
  });

  it("renders DoR keyboard hint and deleted-table Undo delete recovery banner that restores the table (#6117 R1 #6)", () => {
    const { container } = renderDocWithMarkdown({
      markdown: [
        "| Endpoint | Status |",
        "| :--- | :---: |",
        "| `GET /v2/accounts` | Stable |",
        "| `POST /v2/transfers` | Beta |",
      ].join("\n"),
    });

    // Keyboard hint is visible below editable table
    const hint = container.querySelector("[data-table-hint]");
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toContain("Click cell to edit");
    expect(hint?.textContent).toContain("Tab / Shift+Tab to navigate");
    expect(hint?.textContent).toContain("Tab on last cell adds a row");

    // Select a cell and click Delete table -> shows DoR recovery banner
    focusTableCellInDom(container, "table.oa-doc-table td");
    const delTableBtn = container.querySelector<HTMLButtonElement>(
      '[data-table-action="del-table"]',
    );
    if (!delTableBtn) throw new Error("Missing delete table button");
    fireEvent.click(delTableBtn);

    expect(container.querySelector("table.oa-doc-table")).toBeNull();
    const banner = container.querySelector("[data-table-deleted-banner]");
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("Table removed from document.");
    const undoBtn = container.querySelector<HTMLButtonElement>(
      "[data-table-undo-delete]",
    );
    if (!undoBtn) throw new Error("Missing Undo delete button");
    expect(undoBtn.textContent).toBe("Undo delete");

    // Clicking Undo delete restores the table and clears the banner
    fireEvent.click(undoBtn);
    expect(container.querySelector("table.oa-doc-table")).not.toBeNull();
    expect(container.querySelector("[data-table-deleted-banner]")).toBeNull();
  });

  it("appends a body row and focuses its first td when toggling Header ON on a 1-row headerless table, with atomic undo/redo (#6117 R2 #1)", () => {
    const { editor } = createCollabEditor("Intro");
    expect(
      insertTable(editor, { rows: 1, cols: 2, withHeaderRow: false }),
    ).toBe(true);
    const findTable = () => {
      let tbl = null as ReturnType<typeof editor.state.doc.nodeAt>;
      editor.state.doc.descendants((n) => {
        if (n.type.name === "table") {
          tbl = n;
          return false;
        }
        return true;
      });
      return tbl;
    };
    const before = findTable();
    expect(before?.childCount).toBe(1);
    expect(before?.child(0).child(0).type.name).toBe("tableCell");

    // Toggle Header ON -> row 0 becomes tableHeader AND a 2nd body row (tableCell) is appended, focused on its first td
    expect(toggleTableHeaderRow(editor)).toBe(true);
    const after = findTable();
    expect(after?.childCount).toBe(2);
    expect(after?.child(0).child(0).type.name).toBe("tableHeader");
    expect(after?.child(0).child(1).type.name).toBe("tableHeader");
    expect(after?.child(1).child(0).type.name).toBe("tableCell");
    expect(after?.child(1).child(1).type.name).toBe("tableCell");
    expect(editor.state.selection.$from.node(-1).type.name).toBe("tableCell");

    // Single atomic Undo reverts both header conversion and appended body row
    expect(editor.commands.undo()).toBe(true);
    const undone = findTable();
    expect(undone?.childCount).toBe(1);
    expect(undone?.child(0).child(0).type.name).toBe("tableCell");

    // Redo reapplies both cleanly
    expect(editor.commands.redo()).toBe(true);
    const redone = findTable();
    expect(redone?.childCount).toBe(2);
    expect(redone?.child(0).child(0).type.name).toBe("tableHeader");
    expect(redone?.child(1).child(0).type.name).toBe("tableCell");
  });

  it("restores the Undo delete recovery banner on Redo after Undo delete, and restores the exact table when clicked again (#6117 R2 #2)", () => {
    const { editor } = createCollabEditor(
      [
        "| Endpoint | Status |",
        "| :--- | :---: |",
        "| `GET /v2/accounts` | Stable |",
      ].join("\n"),
    );
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.near(editor.state.doc.resolve(20)),
      ),
    );

    // 1. Delete table -> recovery banner appears
    expect(deleteCurrentTable(editor)).toBe(true);
    expect(editor.view.dom.querySelector("table.oa-doc-table")).toBeNull();
    const banner1 = editor.view.dom.querySelector(
      "[data-table-deleted-banner]",
    );
    expect(banner1).not.toBeNull();

    // 2. Click "Undo delete" -> table returns, banner clears
    const undoBtn1 = banner1?.querySelector<HTMLButtonElement>(
      "[data-table-undo-delete]",
    );
    if (!undoBtn1) throw new Error("Missing first Undo delete button");
    fireEvent.click(undoBtn1);
    expect(editor.view.dom.querySelector("table.oa-doc-table")).not.toBeNull();
    expect(
      editor.view.dom.querySelector("[data-table-deleted-banner]"),
    ).toBeNull();

    // 3. Redo -> table disappears again AND recovery banner reappears!
    expect(editor.commands.redo()).toBe(true);
    expect(editor.view.dom.querySelector("table.oa-doc-table")).toBeNull();
    const banner2 = editor.view.dom.querySelector(
      "[data-table-deleted-banner]",
    );
    expect(banner2).not.toBeNull();
    expect(banner2?.textContent).toContain("Table removed from document.");

    // 4. Clicking "Undo delete" on the redone banner restores the exact table again
    const undoBtn2 = banner2?.querySelector<HTMLButtonElement>(
      "[data-table-undo-delete]",
    );
    if (!undoBtn2) throw new Error("Missing second Undo delete button");
    fireEvent.click(undoBtn2);
    const restoredTable = editor.view.dom.querySelector("table.oa-doc-table");
    expect(restoredTable).not.toBeNull();
    expect(restoredTable?.textContent).toContain("GET /v2/accounts");
    expect(
      editor.view.dom.querySelector("[data-table-deleted-banner]"),
    ).toBeNull();

    // 5. Subsequent unrelated edit clears redo state so later edits don't resurrect the banner
    editor.view.dispatch(
      editor.state.tr.insertText(" extra", editor.state.doc.content.size - 1),
    );
    expect(
      editor.view.dom.querySelector("[data-table-deleted-banner]"),
    ).toBeNull();
  });

  describe.each([
    ["Yjs UndoManager", createCollabEditor],
    ["ProseMirror history", createHistoryEditor],
  ])(
    "multi-step undo/redo recovery banner (%s) (#6117 R3)",
    (_engine, makeEditor) => {
      const findTablePosByText = (editor: Editor, needle: string): number => {
        let found = -1;
        editor.state.doc.descendants((node, pos) => {
          if (node.type.name === "table" && node.textContent.includes(needle)) {
            found = pos;
            return false;
          }
          return true;
        });
        if (found < 0) {
          throw new Error(`Could not find table containing ${needle}`);
        }
        return found;
      };

      const focusTableByText = (editor: Editor, needle: string) => {
        const tablePos = findTablePosByText(editor, needle);
        editor.view.dispatch(
          editor.state.tr.setSelection(
            TextSelection.near(editor.state.doc.resolve(tablePos + 4)),
          ),
        );
      };

      it("restores banners for two deleted tables across multi-step undo and redo in both deletion orders", () => {
        const twoTablesMd = [
          "| First | Value |",
          "| :--- | :--- |",
          "| Alpha | 100 |",
          "",
          "Middle paragraph",
          "",
          "| Second | Value |",
          "| :--- | :--- |",
          "| Beta | 200 |",
          "",
          "Footer",
        ].join("\n");

        for (const order of [
          ["Beta", "Alpha"],
          ["Alpha", "Beta"],
        ] as const) {
          const { editor } = makeEditor(twoTablesMd);
          const initialJson = editor.getJSON();

          // Delete first target table
          focusTableByText(editor, order[0]);
          expect(deleteCurrentTable(editor)).toBe(true);
          const afterFirstDeleteJson = editor.getJSON();
          expect(
            editor.view.dom.querySelector("[data-table-deleted-banner]"),
          ).not.toBeNull();

          // Delete second target table
          focusTableByText(editor, order[1]);
          expect(deleteCurrentTable(editor)).toBe(true);
          expect(
            editor.view.dom.querySelectorAll("table.oa-doc-table").length,
          ).toBe(0);
          const bannerAfterSecond = editor.view.dom.querySelector(
            "[data-table-deleted-banner]",
          );
          expect(bannerAfterSecond).not.toBeNull();

          // Undo #1 via banner button -> restores second deleted table, clears banner
          const undoBtn1 = bannerAfterSecond?.querySelector<HTMLButtonElement>(
            "[data-table-undo-delete]",
          );
          if (!undoBtn1) throw new Error("Missing Undo delete button");
          fireEvent.click(undoBtn1);
          expect(editor.getJSON()).toEqual(afterFirstDeleteJson);
          expect(
            editor.view.dom.querySelector("[data-table-deleted-banner]"),
          ).toBeNull();

          // Undo #2 -> restores first deleted table (back to exact initial doc)
          expect(editor.commands.undo()).toBe(true);
          expect(editor.getJSON()).toEqual(initialJson);
          expect(
            editor.view.dom.querySelector("[data-table-deleted-banner]"),
          ).toBeNull();

          // Redo #1 -> re-deletes first target table AND shows recovery banner
          expect(editor.commands.redo()).toBe(true);
          expect(editor.getJSON()).toEqual(afterFirstDeleteJson);
          const redoBanner1 = editor.view.dom.querySelector(
            "[data-table-deleted-banner]",
          );
          expect(redoBanner1).not.toBeNull();

          // Clicking "Undo delete" on Redo #1 banner restores exact initial doc
          const redoUndoBtn1 = redoBanner1?.querySelector<HTMLButtonElement>(
            "[data-table-undo-delete]",
          );
          if (!redoUndoBtn1)
            throw new Error("Missing Redo #1 Undo delete button");
          fireEvent.click(redoUndoBtn1);
          expect(editor.getJSON()).toEqual(initialJson);
          expect(
            editor.view.dom.querySelector("[data-table-deleted-banner]"),
          ).toBeNull();

          // Redo #1 again, then Redo #2 -> re-deletes second target table AND shows banner
          expect(editor.commands.redo()).toBe(true);
          expect(editor.commands.redo()).toBe(true);
          expect(
            editor.view.dom.querySelectorAll("table.oa-doc-table").length,
          ).toBe(0);
          const redoBanner2 = editor.view.dom.querySelector(
            "[data-table-deleted-banner]",
          );
          expect(redoBanner2).not.toBeNull();

          // Clicking "Undo delete" on Redo #2 banner restores the second table cleanly
          const redoUndoBtn2 = redoBanner2?.querySelector<HTMLButtonElement>(
            "[data-table-undo-delete]",
          );
          if (!redoUndoBtn2)
            throw new Error("Missing Redo #2 Undo delete button");
          fireEvent.click(redoUndoBtn2);
          expect(editor.getJSON()).toEqual(afterFirstDeleteJson);
          expect(
            editor.view.dom.querySelector("[data-table-deleted-banner]"),
          ).toBeNull();
        }
      });

      it("keeps banner hidden on intermediate text redo and restores it on table-delete redo", () => {
        const { editor } = makeEditor(
          [
            "Hello",
            "",
            "| Endpoint | Status |",
            "| :--- | :---: |",
            "| `GET /v2/accounts` | Stable |",
            "",
            "Footer",
          ].join("\n"),
        );
        const beforeEditJson = editor.getJSON();

        // Edit earlier paragraph ("Hello" -> "Hello world") as its own history step
        editor.view.dispatch(
          closeHistory(editor.state.tr.insertText(" world", 6)),
        );
        const afterEditJson = editor.getJSON();
        expect(editor.state.doc.firstChild?.textContent).toBe("Hello world");

        // Delete the table
        focusTableByText(editor, "GET /v2/accounts");
        expect(deleteCurrentTable(editor)).toBe(true);
        expect(editor.view.dom.querySelector("table.oa-doc-table")).toBeNull();
        const deleteBanner = editor.view.dom.querySelector(
          "[data-table-deleted-banner]",
        );
        expect(deleteBanner).not.toBeNull();

        // Undo #1 via banner button -> restores table, keeps "Hello world"
        const undoBtn = deleteBanner?.querySelector<HTMLButtonElement>(
          "[data-table-undo-delete]",
        );
        if (!undoBtn) throw new Error("Missing Undo delete button");
        fireEvent.click(undoBtn);
        expect(editor.getJSON()).toEqual(afterEditJson);
        expect(
          editor.view.dom.querySelector("[data-table-deleted-banner]"),
        ).toBeNull();

        // Undo #2 -> reverts paragraph back to "Hello", banner stays hidden
        expect(editor.commands.undo()).toBe(true);
        expect(editor.getJSON()).toEqual(beforeEditJson);
        expect(
          editor.view.dom.querySelector("[data-table-deleted-banner]"),
        ).toBeNull();

        // Redo #1 -> re-applies paragraph edit ("Hello world"), banner MUST stay hidden
        expect(editor.commands.redo()).toBe(true);
        expect(editor.getJSON()).toEqual(afterEditJson);
        expect(
          editor.view.dom.querySelector("[data-table-deleted-banner]"),
        ).toBeNull();

        // Redo #2 -> re-deletes table AND restores the recovery banner
        expect(editor.commands.redo()).toBe(true);
        expect(editor.view.dom.querySelector("table.oa-doc-table")).toBeNull();
        const redoBanner = editor.view.dom.querySelector(
          "[data-table-deleted-banner]",
        );
        expect(redoBanner).not.toBeNull();

        // Clicking "Undo delete" restores exact post-edit document ("Hello world" + table)
        const redoUndoBtn = redoBanner?.querySelector<HTMLButtonElement>(
          "[data-table-undo-delete]",
        );
        if (!redoUndoBtn) throw new Error("Missing Redo Undo delete button");
        fireEvent.click(redoUndoBtn);
        expect(editor.getJSON()).toEqual(afterEditJson);
        expect(
          editor.view.dom.querySelector("[data-table-deleted-banner]"),
        ).toBeNull();
      });

      it("clears redo banner state after a fresh non-history edit", () => {
        const { editor } = makeEditor(
          [
            "Hello",
            "",
            "| Endpoint | Status |",
            "| :--- | :---: |",
            "| `GET /v2/accounts` | Stable |",
            "",
            "Footer",
          ].join("\n"),
        );
        focusTableByText(editor, "GET /v2/accounts");
        expect(deleteCurrentTable(editor)).toBe(true);
        expect(editor.commands.undo()).toBe(true);
        // Fresh non-history edit invalidates redo stack
        editor.view.dispatch(closeHistory(editor.state.tr.insertText("!", 6)));
        expect(editor.commands.undo()).toBe(true);
        expect(editor.commands.redo()).toBe(true);
        expect(
          editor.view.dom.querySelector("[data-table-deleted-banner]"),
        ).toBeNull();
      });

      const insertExternalTables = (
        editor: Editor,
        ydoc: Y.Doc | null,
        where: "prepend" | "before-footer" | "eof",
        tables: ReadonlyArray<{ header: string; cell: string }>,
      ) => {
        if (ydoc) {
          const peerDoc = new Y.Doc();
          Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(ydoc));
          const svBefore = Y.encodeStateVector(peerDoc);
          const makeYTable = (header: string, cell: string) => {
            const tbl = new Y.XmlElement("table");
            const hRow = new Y.XmlElement("tableRow");
            const th = new Y.XmlElement("tableHeader");
            const hp = new Y.XmlElement("paragraph");
            hp.insert(0, [new Y.XmlText(header)]);
            th.insert(0, [hp]);
            hRow.insert(0, [th]);

            const bRow = new Y.XmlElement("tableRow");
            const td = new Y.XmlElement("tableCell");
            const bp = new Y.XmlElement("paragraph");
            bp.insert(0, [new Y.XmlText(cell)]);
            td.insert(0, [bp]);
            bRow.insert(0, [td]);

            tbl.insert(0, [hRow, bRow]);
            return tbl;
          };
          peerDoc.transact(() => {
            const frag = docFragment(peerDoc);
            const yTables = tables.map((t) => makeYTable(t.header, t.cell));
            const insertIdx =
              where === "prepend"
                ? 0
                : where === "before-footer"
                  ? Math.max(0, frag.length - 1)
                  : frag.length;
            frag.insert(insertIdx, yTables);
          }, "peer-remote");
          const delta = Y.encodeStateAsUpdate(peerDoc, svBefore);
          Y.applyUpdate(ydoc, delta, "peer-remote");
          return;
        }

        const { schema } = editor.state;
        const nodes = tables.map((t) =>
          schema.nodes.table.create(null, [
            schema.nodes.tableRow.create(null, [
              schema.nodes.tableHeader.create(
                null,
                schema.nodes.paragraph.create(null, schema.text(t.header)),
              ),
            ]),
            schema.nodes.tableRow.create(null, [
              schema.nodes.tableCell.create(
                null,
                schema.nodes.paragraph.create(null, schema.text(t.cell)),
              ),
            ]),
          ]),
        );
        const lastChild = editor.state.doc.lastChild;
        const pos =
          where === "prepend"
            ? 0
            : where === "before-footer" && lastChild
              ? editor.state.doc.content.size - lastChild.nodeSize
              : editor.state.doc.content.size;
        const tr = editor.state.tr.insert(pos, nodes);
        tr.setMeta("addToHistory", false);
        editor.view.dispatch(tr);
      };

      it.each(["after-first-undo", "before-first-undo"] as const)(
        "rebases deleted-table ordinals when a peer/non-history table is prepended %s (#6117 R4)",
        (timing) => {
          const { editor, ydoc } = makeEditor(
            [
              "Hello",
              "",
              "| Endpoint | Status |",
              "| :--- | :---: |",
              "| `GET /v2/accounts` | Stable |",
              "",
              "Footer",
            ].join("\n"),
          );

          // Edit earlier paragraph ("Hello" -> "Hello world")
          editor.view.dispatch(
            closeHistory(editor.state.tr.insertText(" world", 6)),
          );
          expect(editor.state.doc.firstChild?.textContent).toBe("Hello world");

          // Delete target table
          focusTableByText(editor, "GET /v2/accounts");
          expect(deleteCurrentTable(editor)).toBe(true);
          expect(
            editor.view.dom.querySelector("[data-table-deleted-banner]"),
          ).not.toBeNull();

          if (timing === "before-first-undo") {
            // Repro 2: prepend a different table before the first undo
            insertExternalTables(editor, ydoc, "prepend", [
              { header: "PeerCol", cell: "PeerVal" },
            ]);
            expect(
              editor.view.dom.querySelector("[data-table-deleted-banner]"),
            ).not.toBeNull();
          }

          // Undo #1 via banner button -> restores target table
          const undoBtn1 = editor.view.dom.querySelector<HTMLButtonElement>(
            "[data-table-undo-delete]",
          );
          if (!undoBtn1) throw new Error("Missing Undo delete button");
          fireEvent.click(undoBtn1);
          expect(
            editor.view.dom.querySelector("[data-table-deleted-banner]"),
          ).toBeNull();

          if (timing === "after-first-undo") {
            // Repro 1: prepend a different table after first undo, before second undo
            insertExternalTables(editor, ydoc, "prepend", [
              { header: "PeerCol", cell: "PeerVal" },
            ]);
          }

          // Both tables now exist (PeerCol at ordinal 0, GET /v2/accounts at ordinal 1)
          const postPrependJson = editor.getJSON();
          expect(
            editor.view.dom.querySelectorAll("table.oa-doc-table").length,
          ).toBe(2);

          // Undo #2 -> reverts paragraph edit to "Hello"
          expect(editor.commands.undo()).toBe(true);
          expect(
            editor.view.dom.querySelector("[data-table-deleted-banner]"),
          ).toBeNull();

          // Redo #1 -> re-applies paragraph edit ("Hello world"), banner stays hidden
          expect(editor.commands.redo()).toBe(true);
          expect(editor.getJSON()).toEqual(postPrependJson);
          expect(
            editor.view.dom.querySelector("[data-table-deleted-banner]"),
          ).toBeNull();

          // Redo #2 -> re-deletes target table (now at ordinal 1) AND restores recovery banner
          expect(editor.commands.redo()).toBe(true);
          const remainingTables =
            editor.view.dom.querySelectorAll("table.oa-doc-table");
          expect(remainingTables.length).toBe(1);
          expect(remainingTables[0]?.textContent).toContain("PeerVal");
          const redoBanner = editor.view.dom.querySelector(
            "[data-table-deleted-banner]",
          );
          expect(redoBanner).not.toBeNull();

          // Clicking "Undo delete" restores exact post-prepend JSON cleanly
          const redoUndoBtn = redoBanner?.querySelector<HTMLButtonElement>(
            "[data-table-undo-delete]",
          );
          if (!redoUndoBtn) throw new Error("Missing Redo Undo delete button");
          fireEvent.click(redoUndoBtn);
          expect(editor.getJSON()).toEqual(postPrependJson);
          expect(
            editor.view.dom.querySelector("[data-table-deleted-banner]"),
          ).toBeNull();
        },
      );

      it("rebases ordinals cleanly across multi-table remote prepend and trailing append (#6117 R4)", () => {
        const { editor, ydoc } = makeEditor(
          [
            "Hello",
            "",
            "| Endpoint | Status |",
            "| :--- | :---: |",
            "| `GET /v2/accounts` | Stable |",
            "",
            "Footer",
          ].join("\n"),
        );

        focusTableByText(editor, "GET /v2/accounts");
        expect(deleteCurrentTable(editor)).toBe(true);

        // Prepend two tables in a single external batch AND append one trailing table
        insertExternalTables(editor, ydoc, "prepend", [
          { header: "Pre1", cell: "V1" },
          { header: "Pre2", cell: "V2" },
        ]);
        insertExternalTables(editor, ydoc, ydoc ? "eof" : "before-footer", [
          { header: "Post1", cell: "V3" },
        ]);

        // Undo restores target table at ordinal 2 (between Pre1/Pre2 and Post1)
        const undoBtn1 = editor.view.dom.querySelector<HTMLButtonElement>(
          "[data-table-undo-delete]",
        );
        if (!undoBtn1) throw new Error("Missing Undo delete button");
        fireEvent.click(undoBtn1);
        const restoredJson = editor.getJSON();
        expect(
          editor.view.dom.querySelectorAll("table.oa-doc-table").length,
        ).toBe(4);

        // Redo re-deletes ordinal 2 and shows the recovery banner
        expect(editor.commands.redo()).toBe(true);
        expect(
          editor.view.dom.querySelectorAll("table.oa-doc-table").length,
        ).toBe(3);
        const redoBanner = editor.view.dom.querySelector(
          "[data-table-deleted-banner]",
        );
        expect(redoBanner).not.toBeNull();

        // Clicking "Undo delete" restores all 4 tables with exact JSON
        const redoUndoBtn = redoBanner?.querySelector<HTMLButtonElement>(
          "[data-table-undo-delete]",
        );
        if (!redoUndoBtn) throw new Error("Missing Redo Undo delete button");
        fireEvent.click(redoUndoBtn);
        expect(editor.getJSON()).toEqual(restoredJson);
      });
    },
  );

  it.each(["before-first-undo", "after-first-undo"] as const)(
    "preserves banner gap position and redo recovery across a single spanning peer Y.applyUpdate (prepend 2 + EOF append) %s (#6117 R5)",
    (timing) => {
      const { editor, ydoc } = createCollabEditor(
        [
          "Hello",
          "",
          "| Endpoint | Status |",
          "| :--- | :---: |",
          "| `GET /v2/accounts` | Stable |",
          "",
          "Footer",
        ].join("\n"),
      );

      const applySingleSpanningPeerUpdate = () => {
        const peerDoc = new Y.Doc();
        Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(ydoc));
        const svBefore = Y.encodeStateVector(peerDoc);
        const makeYTable = (header: string, cell: string) => {
          const tbl = new Y.XmlElement("table");
          const hRow = new Y.XmlElement("tableRow");
          const th = new Y.XmlElement("tableHeader");
          const hp = new Y.XmlElement("paragraph");
          hp.insert(0, [new Y.XmlText(header)]);
          th.insert(0, [hp]);
          hRow.insert(0, [th]);

          const bRow = new Y.XmlElement("tableRow");
          const td = new Y.XmlElement("tableCell");
          const bp = new Y.XmlElement("paragraph");
          bp.insert(0, [new Y.XmlText(cell)]);
          td.insert(0, [bp]);
          bRow.insert(0, [td]);

          tbl.insert(0, [hRow, bRow]);
          return tbl;
        };
        // Prepend 2 tables AND append 1 table at true EOF in ONE Yjs transaction.
        peerDoc.transact(() => {
          const frag = docFragment(peerDoc);
          frag.insert(0, [makeYTable("Pre1", "V1"), makeYTable("Pre2", "V2")]);
          frag.insert(frag.length, [makeYTable("EofCol", "EofVal")]);
        }, "peer-remote");
        const delta = Y.encodeStateAsUpdate(peerDoc, svBefore);
        Y.applyUpdate(ydoc, delta, "peer-remote");
      };

      const assertBannerBetweenHelloAndFooter = () => {
        const bannerEl = editor.view.dom.querySelector(
          "[data-table-deleted-banner]",
        );
        const paras = Array.from(editor.view.dom.querySelectorAll("p"));
        const helloP = paras.find((p) => p.textContent === "Hello world");
        const footerP = paras.find((p) => p.textContent === "Footer");
        expect(bannerEl).not.toBeNull();
        expect(helloP).toBeDefined();
        expect(footerP).toBeDefined();
        if (!bannerEl || !helloP || !footerP) return;
        expect(
          (helloP.compareDocumentPosition(bannerEl) &
            globalThis.Node.DOCUMENT_POSITION_FOLLOWING) !==
            0,
        ).toBe(true);
        expect(
          (bannerEl.compareDocumentPosition(footerP) &
            globalThis.Node.DOCUMENT_POSITION_FOLLOWING) !==
            0,
        ).toBe(true);
      };

      // Edit paragraph before the only table ("Hello" -> "Hello world")
      editor.view.dispatch(
        closeHistory(editor.state.tr.insertText(" world", 6)),
      );

      // Delete the table
      let tablePos = -1;
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "table") {
          tablePos = pos;
          return false;
        }
        return true;
      });
      expect(tablePos).toBeGreaterThan(0);
      editor.view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.near(editor.state.doc.resolve(tablePos + 4)),
        ),
      );
      expect(deleteCurrentTable(editor)).toBe(true);
      assertBannerBetweenHelloAndFooter();

      if (timing === "before-first-undo") {
        applySingleSpanningPeerUpdate();
        // Banner stays anchored between "Hello world" and "Footer" (not jumped to EOF)
        assertBannerBetweenHelloAndFooter();
      }

      // Undo #1 via banner button -> restores target table
      const undoBtn1 = editor.view.dom.querySelector<HTMLButtonElement>(
        "[data-table-undo-delete]",
      );
      if (!undoBtn1) throw new Error("Missing first Undo delete button");
      fireEvent.click(undoBtn1);
      expect(
        editor.view.dom.querySelector("[data-table-deleted-banner]"),
      ).toBeNull();

      if (timing === "after-first-undo") {
        applySingleSpanningPeerUpdate();
      }

      const postSyncJson = editor.getJSON();
      expect(
        editor.view.dom.querySelectorAll("table.oa-doc-table").length,
      ).toBe(4);

      // Undo #2 -> reverts paragraph back to "Hello"
      expect(editor.commands.undo()).toBe(true);
      expect(
        editor.view.dom.querySelector("[data-table-deleted-banner]"),
      ).toBeNull();

      // Redo #1 -> re-applies paragraph ("Hello world"), banner stays hidden
      expect(editor.commands.redo()).toBe(true);
      expect(editor.getJSON()).toEqual(postSyncJson);
      expect(
        editor.view.dom.querySelector("[data-table-deleted-banner]"),
      ).toBeNull();

      // Redo #2 -> re-deletes target table (ordinal 2) AND restores recovery banner at the right gap
      expect(editor.commands.redo()).toBe(true);
      expect(
        editor.view.dom.querySelectorAll("table.oa-doc-table").length,
      ).toBe(3);
      assertBannerBetweenHelloAndFooter();

      // Clicking "Undo delete" restores exact JSON with all 4 tables preserved
      const redoUndoBtn = editor.view.dom.querySelector<HTMLButtonElement>(
        "[data-table-undo-delete]",
      );
      if (!redoUndoBtn) throw new Error("Missing Redo Undo delete button");
      fireEvent.click(redoUndoBtn);
      expect(editor.getJSON()).toEqual(postSyncJson);
      expect(
        editor.view.dom.querySelector("[data-table-deleted-banner]"),
      ).toBeNull();
    },
  );

  it("preserves redo recovery banner in Yjs even when the doc ends directly on a table with no trailing paragraph (#6117 R3)", () => {
    const { editor } = createCollabEditor(
      [
        "Hello",
        "",
        "| Endpoint | Status |",
        "| :--- | :---: |",
        "| `GET /v2/accounts` | Stable |",
      ].join("\n"),
    );
    editor.view.dispatch(closeHistory(editor.state.tr.insertText(" world", 6)));
    const afterEditJson = editor.getJSON();

    let tablePos = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "table") {
        tablePos = pos;
        return false;
      }
      return true;
    });
    expect(tablePos).toBeGreaterThan(0);
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.near(editor.state.doc.resolve(tablePos + 4)),
      ),
    );
    expect(deleteCurrentTable(editor)).toBe(true);
    expect(editor.commands.undo()).toBe(true);
    expect(editor.commands.undo()).toBe(true);
    expect(editor.commands.redo()).toBe(true);
    expect(
      editor.view.dom.querySelector("[data-table-deleted-banner]"),
    ).toBeNull();
    expect(editor.commands.redo()).toBe(true);
    const redoBanner = editor.view.dom.querySelector(
      "[data-table-deleted-banner]",
    );
    expect(redoBanner).not.toBeNull();
    const redoUndoBtn = redoBanner?.querySelector<HTMLButtonElement>(
      "[data-table-undo-delete]",
    );
    if (!redoUndoBtn) throw new Error("Missing Undo delete button");
    fireEvent.click(redoUndoBtn);
    expect(editor.getJSON()).toEqual(afterEditJson);
  });

  it("resolves comment text anchors inside table cells cleanly", () => {
    const { editor, ydoc } = createCollabEditor(FINQORE_GFM_DOC);
    let from = -1;
    let to = -1;
    editor.state.doc.descendants((n, pos) => {
      if (n.isText && n.text === "event_id") {
        from = pos;
        to = pos + n.text.length;
        return false;
      }
      return true;
    });
    expect(from).toBeGreaterThan(0);
    const anchor = buildDocAnchor(editor.state.doc, ydoc, from, to);
    expect(anchor?.kind).toBe("text");
    if (anchor?.kind === "text") {
      expect(anchor.exact).toBe("event_id");
      const resolved = resolveDocAnchor(editor.state.doc, ydoc, anchor);
      expect(resolved).toEqual({ from, to });
    }
  });

  it("insertTable safely inserts after an enclosing table when cursor is inside a table", () => {
    const { editor } = createCollabEditor(
      ["| A | B |", "| --- | --- |", "| 1 | 2 |"].join("\n"),
    );
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.near(editor.state.doc.resolve(4)),
      ),
    );
    expect(insertTable(editor, { rows: 2, cols: 2, withHeaderRow: true })).toBe(
      true,
    );
    let tableCount = 0;
    editor.state.doc.forEach((n) => {
      if (n.type.name === "table") tableCount++;
    });
    expect(tableCount).toBe(2);
  });

  it("pins Delete table inside .oa-tt-pin with scrollable .oa-tt-scroll and WebKit-safe touch tap activation (#6151)", () => {
    const { container, provider } = renderDocWithMarkdown({
      markdown: "Intro paragraph",
    });

    const dispatchPointerDown = (
      el: HTMLElement,
      pointerType: "mouse" | "touch",
    ) => {
      const ev = new Event("pointerdown", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "pointerType", { value: pointerType });
      el.dispatchEvent(ev);
      return ev;
    };

    const tapElement = (el: HTMLElement, proseEl: HTMLElement | null) => {
      const touchPd = dispatchPointerDown(el, "touch");
      expect(
        touchPd.defaultPrevented,
        "touch pointerdown must stay uncanceled so WebKit still fires click",
      ).toBe(false);
      // Simulate mobile browser blurring contenteditable before click fires.
      proseEl?.blur();
      const md = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
      });
      el.dispatchEvent(md);
      expect(md.defaultPrevented).toBe(true);
      fireEvent.click(el);
    };

    const prose = container.querySelector<HTMLElement>(".ProseMirror");

    // Insert a freshly created empty 3x3 table via the bottom bar popover using touch events.
    const tableBtn = container.querySelector<HTMLButtonElement>(
      "[data-tool='table']",
    );
    if (!tableBtn) throw new Error("Missing Insert table trigger");
    tapElement(tableBtn, prose);
    const cell33 = document.querySelector<HTMLButtonElement>(
      '[data-table-insert-popover] [data-gr="3"][data-gc="3"]',
    );
    if (!cell33) throw new Error("Missing 3x3 grid cell");
    expect(dispatchPointerDown(cell33, "mouse").defaultPrevented).toBe(true);
    tapElement(cell33, prose);

    // Toolbar immediately renders on the freshly inserted empty table.
    const toolbar = container.querySelector("[data-doc-table-toolbar]");
    if (!toolbar) throw new Error("Missing floating table toolbar");

    const scrollStrip = toolbar.querySelector(".oa-tt-scroll");
    const pinSlot = toolbar.querySelector(".oa-tt-pin");
    expect(scrollStrip).not.toBeNull();
    expect(pinSlot).not.toBeNull();

    // Middle action groups live inside .oa-tt-scroll; Delete table is pinned inside .oa-tt-pin.
    expect(
      scrollStrip?.querySelector('[data-table-action="align-left"]'),
    ).not.toBeNull();
    expect(
      scrollStrip?.querySelector('[data-table-action="add-row"]'),
    ).not.toBeNull();
    expect(
      scrollStrip?.querySelector('[data-table-action="add-col"]'),
    ).not.toBeNull();
    expect(
      scrollStrip?.querySelector('[data-table-action="toggle-header"]'),
    ).not.toBeNull();
    expect(
      scrollStrip?.querySelector('[data-table-action="del-table"]'),
    ).toBeNull();

    expect(pinSlot?.querySelector(".oa-tt-sep")).not.toBeNull();
    const delTableBtn = pinSlot?.querySelector<HTMLButtonElement>(
      '[data-table-action="del-table"]',
    );
    if (!delTableBtn) throw new Error("Missing pinned Delete table button");

    // Mouse pointerdown and mousedown prevent focus loss; touch pointerdown stays uncanceled for WebKit.
    const allButtons = Array.from(
      toolbar.querySelectorAll<HTMLButtonElement>("button.oa-tt-btn"),
    );
    expect(allButtons.length).toBeGreaterThanOrEqual(9);
    for (const btn of allButtons) {
      if (btn.disabled) continue;
      expect(
        dispatchPointerDown(btn, "mouse").defaultPrevented,
        `mouse pointerdown should prevent focus loss on ${btn.dataset.tableAction}`,
      ).toBe(true);
      expect(
        dispatchPointerDown(btn, "touch").defaultPrevented,
        `touch pointerdown must not be canceled on ${btn.dataset.tableAction}`,
      ).toBe(false);
      const md = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
      });
      btn.dispatchEvent(md);
      expect(
        md.defaultPrevented,
        `mousedown should prevent focus loss on ${btn.dataset.tableAction}`,
      ).toBe(true);
    }

    // Touch-tapping Align center and Row Below executes cleanly even after blur.
    const alignCenterBtn = scrollStrip?.querySelector<HTMLButtonElement>(
      '[data-table-action="align-center"]',
    );
    const addRowBtn = scrollStrip?.querySelector<HTMLButtonElement>(
      '[data-table-action="add-row"]',
    );
    if (!alignCenterBtn || !addRowBtn) {
      throw new Error("Missing Align center or Row Below button");
    }
    tapElement(alignCenterBtn, prose);
    expect(
      container
        .querySelector("table.oa-doc-table th")
        ?.getAttribute("data-align"),
    ).toBe("center");
    tapElement(addRowBtn, prose);
    expect(container.querySelectorAll("table.oa-doc-table tr").length).toBe(4);

    // Edge handle touch pointerdown stays uncanceled too.
    const edgeAddRow = container.querySelector<HTMLButtonElement>(
      '[data-table-edge="add-row"]',
    );
    if (!edgeAddRow) throw new Error("Missing + Add row edge handle");
    expect(dispatchPointerDown(edgeAddRow, "mouse").defaultPrevented).toBe(
      true,
    );
    expect(dispatchPointerDown(edgeAddRow, "touch").defaultPrevented).toBe(
      false,
    );

    // Deleting the empty table removes it, leaves a valid doc paragraph, and shows Undo delete.
    tapElement(delTableBtn, prose);
    expect(container.querySelector("table.oa-doc-table")).toBeNull();
    const pmDocAfterDelete = yXmlFragmentToDoc(docFragment(provider.doc));
    expect(pmDocAfterDelete.childCount).toBeGreaterThanOrEqual(1);
    expect(pmDocAfterDelete.firstChild?.type.name).toBe("paragraph");

    const undoBtn = container.querySelector<HTMLButtonElement>(
      "[data-table-undo-delete]",
    );
    if (!undoBtn) throw new Error("Missing Undo delete button");
    expect(dispatchPointerDown(undoBtn, "mouse").defaultPrevented).toBe(true);

    // Touch-tapping Undo delete restores the 4-row table cleanly.
    tapElement(undoBtn, prose);
    expect(container.querySelector("table.oa-doc-table")).not.toBeNull();
    expect(container.querySelectorAll("table.oa-doc-table tr").length).toBe(4);
    expect(container.querySelector("[data-table-deleted-banner]")).toBeNull();
  });
});
