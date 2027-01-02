// #6207: Adjustable Doc table width beyond prose margins (Fit / Wide / Full + left grip + keyboard resize).
import {
  docFragment,
  docToYXmlFragment,
  markdownToDoc,
  type TableWidth,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocEditor } from "../src/viewer/doc/DocEditor";
import {
  computeTableLayout,
  DOC_TABLE_WIDTH_SAVE_ERROR_MSG,
  formatTableWidthLabel,
  snapDraggedTableWidth,
} from "../src/viewer/doc/DocTable";
import type { DocMode } from "../src/viewer/doc/suggestions";
import { fakeProviders } from "./doc-fake-provider";

const toastSpy = vi.fn();
vi.mock("../src/layout/toast", () => ({
  toast: (...args: unknown[]) => toastSpy(...args),
  dismissToast: () => {},
}));

let resizeObservers: Array<{
  callback: ResizeObserverCallback;
  targets: Set<Element>;
}> = [];

class TestResizeObserver implements ResizeObserver {
  private entry: { callback: ResizeObserverCallback; targets: Set<Element> };
  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, targets: new Set() };
    resizeObservers.push(this.entry);
  }
  observe(target: Element) {
    this.entry.targets.add(target);
  }
  unobserve(target: Element) {
    this.entry.targets.delete(target);
  }
  disconnect() {
    this.entry.targets.clear();
  }
}

globalThis.ResizeObserver =
  TestResizeObserver as unknown as typeof ResizeObserver;
const noRects = () => Object.assign([], { item: () => null });
Range.prototype.getClientRects ??= noRects as never;
Range.prototype.getBoundingClientRect ??= (() =>
  new DOMRect(0, 0, 0, 0)) as never;
Element.prototype.scrollIntoView ??= (() => {}) as never;

const SAMPLE_MD = `# API v2 Integration Guide

Use this table to check endpoint status.

| Endpoint | Status | Notes | Latency |
| :--- | :---: | :--- | ---: |
| \`GET /v2/accounts\` | Stable | Returns balances. | 42 ms |
| \`POST /v2/transfers\` | Stable | Requires idempotency key. | 118 ms |
`;

function setMockWidth(el: Element | null, width: number) {
  if (!el) return;
  Object.defineProperty(el, "clientWidth", {
    configurable: true,
    value: width,
  });
}

function triggerResize(target: Element | null) {
  if (!target) return;
  for (const obs of resizeObservers) {
    if (obs.targets.has(target)) {
      obs.callback([], {} as ResizeObserver);
    }
  }
}

function seedDoc(ydoc: Y.Doc, width: TableWidth = "fit", origin?: unknown) {
  const { json } = markdownToDoc(SAMPLE_MD);
  const patched = {
    ...json,
    content: (json.content ?? []).map((n) =>
      n.type === "table" ? { ...n, attrs: { width } } : n,
    ),
  };
  ydoc.transact(() => {
    docToYXmlFragment(patched, docFragment(ydoc));
  }, origin);
}

function renderDoc(opts: {
  initialWidth?: TableWidth;
  canEdit?: boolean;
  canComment?: boolean;
  role?: "edit" | "suggest" | "read";
  docMode?: DocMode;
  suggestingEnabled?: boolean;
  proseWidth?: number;
  paneWidth?: number;
}) {
  const { make, made } = fakeProviders();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={qc}>
      <DocEditor
        artifactId="doc-6207"
        title="API v2 Integration Guide"
        canEdit={opts.canEdit ?? true}
        canComment={opts.canComment ?? true}
        viewer={{ name: "Ada" }}
        viewerId="u-ada"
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
    seedDoc(p.doc, opts.initialWidth ?? "fit", p);
  });

  const scrollEl = view.container.querySelector(".oa-doc-scroll");
  const proseEl = view.container.querySelector(".oa-doc-prose");
  setMockWidth(proseEl, opts.proseWidth ?? 620);
  setMockWidth(scrollEl, opts.paneWidth ?? 1280);
  act(() => {
    triggerResize(scrollEl);
    triggerResize(proseEl);
  });

  return { ...view, prov: p, scrollEl, proseEl };
}

function selectFirstBodyCell(container: HTMLElement) {
  const prose = container.querySelector<HTMLElement>(".ProseMirror");
  prose?.focus();
  const cell = container.querySelector<HTMLElement>("table.oa-doc-table td");
  if (!cell) throw new Error("Missing table cell");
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

afterEach(() => {
  resizeObservers = [];
  toastSpy.mockReset();
  document.body.classList.remove("oa-table-resizing");
});

describe("Doc table width geometry helpers (#6207)", () => {
  it("computes Fit, Wide, Full, custom clamping, and narrow-pane fallback per DoR v2", () => {
    // Desktop 1280px pane, 620px prose => full = 1216px, wide = round((620 + 1216) / 2) = 918px
    expect(
      computeTableLayout({ fit: 620, paneWidth: 1280, savedWidth: "fit" }),
    ).toEqual({ fit: 620, full: 1216, width: 620, showGrip: true });
    expect(
      computeTableLayout({ fit: 620, paneWidth: 1280, savedWidth: "wide" }),
    ).toEqual({ fit: 620, full: 1216, width: 918, showGrip: true });
    expect(
      computeTableLayout({ fit: 620, paneWidth: 1280, savedWidth: "full" }),
    ).toEqual({ fit: 620, full: 1216, width: 1216, showGrip: true });

    // Custom 1040px clamps cleanly when Comments sidebar shrinks pane to 960px (full = 896px)
    expect(
      computeTableLayout({ fit: 620, paneWidth: 960, savedWidth: "1040px" }),
    ).toEqual({ fit: 620, full: 896, width: 896, showGrip: true });

    // Narrow pane (<768px) collapses to fit and hides grip
    expect(
      computeTableLayout({ fit: 358, paneWidth: 390, savedWidth: "full" }),
    ).toEqual({ fit: 358, full: 358, width: 358, showGrip: false });

    // Nested tables never break out of parent block
    expect(
      computeTableLayout({
        fit: 560,
        paneWidth: 1280,
        savedWidth: "full",
        nested: true,
      }),
    ).toEqual({ fit: 560, full: 560, width: 560, showGrip: false });
  });

  it("snaps drag bounds to Fit / Full and formats labels with a space before px", () => {
    expect(snapDraggedTableWidth(620, 620, 1216)).toBe("fit");
    expect(snapDraggedTableWidth(500, 620, 1216)).toBe("fit");
    expect(snapDraggedTableWidth(1216, 620, 1216)).toBe("full");
    expect(snapDraggedTableWidth(1500, 620, 1216)).toBe("full");
    expect(snapDraggedTableWidth(918.4, 620, 1216)).toBe("918px");

    expect(formatTableWidthLabel("fit")).toBe("Fit");
    expect(formatTableWidthLabel("wide")).toBe("Wide");
    expect(formatTableWidthLabel("full")).toBe("Full");
    expect(formatTableWidthLabel("918px")).toBe("918 px");
  });
});

describe("Doc table width toolbar, left grip, keyboard resize, clamping & persistence (#6207)", () => {
  it("opens preset menu, switches Fit -> Wide -> Full, preserves active cell, and supports keyboard menu navigation", () => {
    const { container, prov } = renderDoc({ initialWidth: "fit" });
    selectFirstBodyCell(container);

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-table-action="width"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain("Fit");
    expect(trigger?.getAttribute("aria-label")).toBe("Table width, Fit");

    act(() => {
      fireEvent.click(trigger!);
    });
    const menu = container.querySelector<HTMLElement>(
      "[data-table-width-menu]",
    );
    expect(menu).not.toBeNull();
    const fitOpt = menu!.querySelector<HTMLButtonElement>(
      '[data-table-width-option="fit"]',
    )!;
    const wideOpt = menu!.querySelector<HTMLButtonElement>(
      '[data-table-width-option="wide"]',
    )!;
    const fullOpt = menu!.querySelector<HTMLButtonElement>(
      '[data-table-width-option="full"]',
    )!;
    expect(fitOpt.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(fitOpt);

    // ArrowDown moves focus to Wide; Escape closes menu and returns focus to trigger.
    act(() => {
      fireEvent.keyDown(menu!, { key: "ArrowDown" });
    });
    expect(document.activeElement).toBe(wideOpt);
    act(() => {
      fireEvent.keyDown(menu!, { key: "Escape" });
    });
    expect(container.querySelector("[data-table-width-menu]")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Re-open and pick Wide.
    act(() => {
      fireEvent.click(trigger!);
    });
    act(() => {
      fireEvent.click(
        container.querySelector('[data-table-width-option="wide"]')!,
      );
    });
    const stage = container.querySelector<HTMLElement>(".oa-table-stage")!;
    expect(stage.getAttribute("data-table-width")).toBe("wide");
    expect(stage.style.getPropertyValue("--table-w")).toBe("918px");
    expect(trigger?.textContent).toContain("Wide");
    // Active cell highlight and toolbar stay intact after width change.
    expect(
      container.querySelector("table.oa-doc-table td.cell-selected"),
    ).not.toBeNull();
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(2).attrs.width).toBe(
      "wide",
    );

    // Pick Full via menu.
    act(() => {
      fireEvent.click(trigger!);
    });
    expect(
      container
        .querySelector('[data-table-width-option="wide"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
    act(() => {
      fireEvent.click(
        container.querySelector('[data-table-width-option="full"]')!,
      );
    });
    expect(stage.getAttribute("data-table-width")).toBe("full");
    expect(stage.style.getPropertyValue("--table-w")).toBe("1216px");
    expect(fullOpt).toBeTruthy();
  });

  it("resizes symmetrically via left grip drag, cancels on Escape, and commits one undoable custom pixel width", () => {
    const { container, prov } = renderDoc({ initialWidth: "fit" });
    selectFirstBodyCell(container);

    const stage = container.querySelector<HTMLElement>(".oa-table-stage")!;
    const grip = container.querySelector<HTMLElement>(
      "[data-table-resize-grip]",
    )!;
    expect(grip.getAttribute("role")).toBe("slider");
    expect(grip.getAttribute("aria-valuemin")).toBe("620");
    expect(grip.getAttribute("aria-valuemax")).toBe("1216");
    expect(grip.getAttribute("aria-valuenow")).toBe("620");
    expect(grip.getAttribute("aria-valuetext")).toBe("620 pixels");

    // Start dragging left by 100px -> +200px total width = 820px preview, then Escape cancels!
    act(() => {
      fireEvent.pointerDown(grip, {
        button: 0,
        isPrimary: true,
        pointerId: 1,
        clientX: 300,
      });
      fireEvent.pointerMove(document, { pointerId: 1, clientX: 200 });
    });
    expect(stage.style.getPropertyValue("--table-w")).toBe("820px");
    expect(document.body.classList.contains("oa-table-resizing")).toBe(true);
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(stage.style.getPropertyValue("--table-w")).toBe("620px");
    expect(document.body.classList.contains("oa-table-resizing")).toBe(false);
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(2).attrs.width).toBe(
      "fit",
    );

    // Drag left by 120px -> +240px total width = 860px, release pointer -> commits "860px"
    act(() => {
      fireEvent.pointerDown(grip, {
        button: 0,
        isPrimary: true,
        pointerId: 2,
        clientX: 300,
      });
      fireEvent.pointerMove(document, { pointerId: 2, clientX: 180 });
      fireEvent.pointerUp(document, { pointerId: 2, clientX: 180 });
    });
    expect(stage.getAttribute("data-table-width")).toBe("860px");
    expect(stage.style.getPropertyValue("--table-w")).toBe("860px");
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(2).attrs.width).toBe(
      "860px",
    );

    // Trigger label shows "860 px" and menu displays "Custom · 860 px".
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-table-action="width"]',
    )!;
    expect(trigger.textContent).toContain("860 px");
    act(() => {
      fireEvent.click(trigger);
    });
    expect(
      container.querySelector("[data-table-width-custom-note]")?.textContent,
    ).toBe("Custom · 860 px");

    // Single Undo reverses the completed drag back to "fit".
    act(() => {
      fireEvent.keyDown(grip, { key: "z", ctrlKey: true });
    });
    expect(stage.getAttribute("data-table-width")).toBe("fit");
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(2).attrs.width).toBe(
      "fit",
    );
  });

  it("supports keyboard resizing on the left grip (ArrowLeft/Right 8px, Shift+Arrow 1px, Home=Fit, End=Full)", () => {
    const { container, prov } = renderDoc({ initialWidth: "fit" });
    const stage = container.querySelector<HTMLElement>(".oa-table-stage")!;
    const grip = container.querySelector<HTMLElement>(
      "[data-table-resize-grip]",
    )!;

    act(() => {
      grip.focus();
      fireEvent.keyDown(grip, { key: "ArrowLeft" });
    });
    expect(stage.getAttribute("data-table-width")).toBe("628px");
    expect(grip.getAttribute("aria-valuenow")).toBe("628");

    act(() => {
      fireEvent.keyDown(grip, { key: "ArrowLeft", shiftKey: true });
    });
    expect(stage.getAttribute("data-table-width")).toBe("629px");

    act(() => {
      fireEvent.keyDown(grip, { key: "ArrowRight", shiftKey: true });
    });
    expect(stage.getAttribute("data-table-width")).toBe("628px");

    act(() => {
      fireEvent.keyDown(grip, { key: "End" });
    });
    expect(stage.getAttribute("data-table-width")).toBe("full");
    expect(stage.style.getPropertyValue("--table-w")).toBe("1216px");

    act(() => {
      fireEvent.keyDown(grip, { key: "Home" });
    });
    expect(stage.getAttribute("data-table-width")).toBe("fit");
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(2).attrs.width).toBe(
      "fit",
    );
  });

  it("clamps widened tables when the pane narrows (Comments open / 390px) and restores saved width without mutating Yjs", () => {
    const { container, prov, scrollEl, proseEl } = renderDoc({
      initialWidth: "1040px",
    });
    const stage = container.querySelector<HTMLElement>(".oa-table-stage")!;
    const grip = container.querySelector<HTMLElement>(
      "[data-table-resize-grip]",
    )!;
    expect(stage.style.getPropertyValue("--table-w")).toBe("1040px");
    expect(grip.hidden).toBe(false);

    let yUpdates = 0;
    prov.doc.on("update", () => {
      yUpdates += 1;
    });

    // Comments sidebar opens -> pane narrows to 960px (full = 896px) -> clamps visually to 896px.
    setMockWidth(scrollEl, 960);
    act(() => {
      triggerResize(scrollEl);
    });
    expect(stage.style.getPropertyValue("--table-w")).toBe("896px");
    expect(stage.getAttribute("data-table-width")).toBe("1040px");
    expect(yUpdates).toBe(0);

    // Mobile 390px -> pane < 768px -> collapses to fit (358px) and hides grip.
    setMockWidth(scrollEl, 390);
    setMockWidth(proseEl, 358);
    act(() => {
      triggerResize(scrollEl);
    });
    expect(stage.style.getPropertyValue("--table-w")).toBe("358px");
    expect(grip.hidden).toBe(true);
    expect(yUpdates).toBe(0);

    // Return to desktop 1280px -> restores saved 1040px cleanly.
    setMockWidth(scrollEl, 1280);
    setMockWidth(proseEl, 620);
    act(() => {
      triggerResize(scrollEl);
    });
    expect(stage.style.getPropertyValue("--table-w")).toBe("1040px");
    expect(grip.hidden).toBe(false);
    expect(yUpdates).toBe(0);
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(2).attrs.width).toBe(
      "1040px",
    );
  });

  it("renders persisted widened tables in Viewing and Suggesting modes without toolbar or grip", () => {
    const ro = renderDoc({
      initialWidth: "wide",
      canEdit: false,
      canComment: false,
      role: "read",
      docMode: "viewing",
    });
    const roStage = ro.container.querySelector<HTMLElement>(".oa-table-stage")!;
    expect(roStage.classList.contains("read-only")).toBe(true);
    expect(roStage.getAttribute("data-table-width")).toBe("wide");
    expect(roStage.style.getPropertyValue("--table-w")).toBe("918px");
    expect(ro.container.querySelector("[data-table-resize-grip]")).toBeNull();
    expect(ro.container.querySelector("[data-doc-table-toolbar]")).toBeNull();
    ro.unmount();

    const sug = renderDoc({
      initialWidth: "full",
      canEdit: true,
      canComment: true,
      role: "edit",
      docMode: "suggesting",
    });
    const sugStage =
      sug.container.querySelector<HTMLElement>(".oa-table-stage")!;
    expect(sugStage.classList.contains("read-only")).toBe(true);
    expect(sugStage.getAttribute("data-table-width")).toBe("full");
    expect(sugStage.style.getPropertyValue("--table-w")).toBe("1216px");
    expect(sug.container.querySelector("[data-table-resize-grip]")).toBeNull();
    expect(sug.container.querySelector("[data-doc-table-toolbar]")).toBeNull();
  });

  it("restores previous width and shows DoR v2 error toast when saving fails", () => {
    const { container, prov } = renderDoc({ initialWidth: "fit" });
    selectFirstBodyCell(container);

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-table-action="width"]',
    )!;
    act(() => {
      fireEvent.click(trigger);
    });
    act(() => {
      fireEvent.click(
        container.querySelector('[data-table-width-option="wide"]')!,
      );
    });

    const stage = container.querySelector<HTMLElement>(".oa-table-stage")!;
    expect(stage.getAttribute("data-table-width")).toBe("wide");

    // Simulate server error frame while width change is pending.
    act(() => {
      prov.frame(JSON.stringify({ type: "error", code: "save_failed" }));
    });

    expect(stage.getAttribute("data-table-width")).toBe("fit");
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: DOC_TABLE_WIDTH_SAVE_ERROR_MSG,
        tone: "danger",
      }),
    );
  });

  it("rolls back cleanly without RangeError when a preceding paragraph is deleted via Yjs before save_failed", () => {
    const { container, prov } = renderDoc({ initialWidth: "fit" });
    selectFirstBodyCell(container);

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-table-action="width"]',
    );
    if (!trigger) throw new Error("Missing width trigger");
    act(() => {
      fireEvent.click(trigger);
    });
    const wideBtn = container.querySelector<HTMLButtonElement>(
      '[data-table-width-option="wide"]',
    );
    if (!wideBtn) throw new Error("Missing Wide option");
    act(() => {
      fireEvent.click(wideBtn);
    });

    const stage = container.querySelector<HTMLElement>(".oa-table-stage");
    expect(stage?.getAttribute("data-table-width")).toBe("wide");

    // Delete both preceding heading and paragraph via remote Yjs transaction before save_failed,
    // shifting the table's ProseMirror position downward so the original pos is stale/out-of-bounds.
    act(() => {
      prov.doc.transact(() => {
        docFragment(prov.doc).delete(0, 2);
      }, prov);
    });

    expect(() => {
      act(() => {
        prov.frame(JSON.stringify({ type: "error", code: "save_failed" }));
      });
    }).not.toThrow();

    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("fit");
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(0).attrs.width).toBe(
      "fit",
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: DOC_TABLE_WIDTH_SAVE_ERROR_MSG,
        tone: "danger",
      }),
    );
  });

  it("is a clean no-op without RangeError when the table itself is deleted via Yjs before save_failed", () => {
    const { container, prov } = renderDoc({ initialWidth: "fit" });
    selectFirstBodyCell(container);

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-table-action="width"]',
    );
    if (!trigger) throw new Error("Missing width trigger");
    act(() => {
      fireEvent.click(trigger);
    });
    const fullBtn = container.querySelector<HTMLButtonElement>(
      '[data-table-width-option="full"]',
    );
    if (!fullBtn) throw new Error("Missing Full option");
    act(() => {
      fireEvent.click(fullBtn);
    });

    // Delete the table via remote Yjs transaction before save_failed arrives.
    act(() => {
      prov.doc.transact(() => {
        docFragment(prov.doc).delete(2, 1);
      }, prov);
    });
    expect(container.querySelector(".oa-table-stage")).toBeNull();

    expect(() => {
      act(() => {
        prov.frame(JSON.stringify({ type: "error", code: "save_failed" }));
      });
    }).not.toThrow();
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("rolls back chained un-ACKed width edits (Fit -> Wide -> Full) to the last acknowledged width Fit", () => {
    const { container, prov } = renderDoc({ initialWidth: "fit" });
    selectFirstBodyCell(container);

    const pick = (opt: "fit" | "wide" | "full") => {
      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-table-action="width"]',
      );
      if (!trigger) throw new Error("Missing width trigger");
      act(() => {
        fireEvent.click(trigger);
      });
      const btn = container.querySelector<HTMLButtonElement>(
        `[data-table-width-option="${opt}"]`,
      );
      if (!btn) throw new Error(`Missing ${opt} option`);
      act(() => {
        fireEvent.click(btn);
      });
    };

    // Fit -> Wide -> Full with no save ACK in between.
    pick("wide");
    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("wide");

    pick("full");
    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("full");

    // Save fails -> must roll back to last acknowledged width ("fit"), NOT unsaved "wide".
    act(() => {
      prov.frame(JSON.stringify({ type: "error", code: "save_failed" }));
    });

    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("fit");
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(2).attrs.width).toBe(
      "fit",
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: DOC_TABLE_WIDTH_SAVE_ERROR_MSG,
        tone: "danger",
      }),
    );
  });

  it("leaves a newly inserted Yjs replacement table at the same index untouched when save_failed arrives", () => {
    const { container, prov } = renderDoc({ initialWidth: "fit" });
    selectFirstBodyCell(container);

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-table-action="width"]',
    );
    if (!trigger) throw new Error("Missing width trigger");
    act(() => {
      fireEvent.click(trigger);
    });
    const fullBtn = container.querySelector<HTMLButtonElement>(
      '[data-table-width-option="full"]',
    );
    if (!fullBtn) throw new Error("Missing Full option");
    act(() => {
      fireEvent.click(fullBtn);
    });
    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("full");

    // Replace the pending table via Yjs with a brand-new Full table at the exact same index (2).
    act(() => {
      prov.doc.transact(() => {
        const frag = docFragment(prov.doc);
        frag.delete(2, 1);
        const replacement = new Y.XmlElement("table");
        replacement.setAttribute("width", "full");
        const row = new Y.XmlElement("tableRow");
        const cell = new Y.XmlElement("tableCell");
        const para = new Y.XmlElement("paragraph");
        const txt = new Y.XmlText();
        txt.insert(0, "Replacement table");
        para.insert(0, [txt]);
        cell.insert(0, [para]);
        row.insert(0, [cell]);
        replacement.insert(0, [row]);
        frag.insert(2, [replacement]);
      }, prov);
    });

    expect(
      container.querySelector("table.oa-doc-table")?.textContent,
    ).toContain("Replacement table");

    // save_failed for the old table must NOT touch the replacement table or show a toast.
    act(() => {
      prov.frame(JSON.stringify({ type: "error", code: "save_failed" }));
    });

    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("full");
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(2).attrs.width).toBe(
      "full",
    );
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("rolls back unsaved Wide to Fit after Fit -> Wide -> Full -> Undo -> save_failed", () => {
    const { container, prov } = renderDoc({ initialWidth: "fit" });
    selectFirstBodyCell(container);

    const pick = (opt: "fit" | "wide" | "full") => {
      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-table-action="width"]',
      );
      if (!trigger) throw new Error("Missing width trigger");
      act(() => {
        fireEvent.click(trigger);
      });
      const btn = container.querySelector<HTMLButtonElement>(
        `[data-table-width-option="${opt}"]`,
      );
      if (!btn) throw new Error(`Missing ${opt} option`);
      act(() => {
        fireEvent.click(btn);
      });
    };

    pick("wide");
    pick("full");
    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("full");

    // Undo once before save ACK -> reverts Full back to unsaved Wide.
    const grip = container.querySelector<HTMLElement>(
      "[data-table-resize-grip]",
    );
    if (!grip) throw new Error("Missing resize grip");
    act(() => {
      fireEvent.keyDown(grip, { key: "z", ctrlKey: true });
    });
    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("wide");

    // Now save_failed arrives -> must roll back unsaved Wide to last acknowledged Fit and show toast.
    act(() => {
      prov.frame(JSON.stringify({ type: "error", code: "save_failed" }));
    });

    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("fit");
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(2).attrs.width).toBe(
      "fit",
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: DOC_TABLE_WIDTH_SAVE_ERROR_MSG,
        tone: "danger",
      }),
    );
  });

  it("retires superseded pending local width when a concurrent peer Y.Doc width wins before save_failed", () => {
    const { container, prov } = renderDoc({ initialWidth: "fit" });
    // Ensure deterministic LWW tie-break so peerDoc's concurrent write wins over prov.doc.
    prov.doc.clientID = 1;
    const peerDoc = new Y.Doc();
    peerDoc.clientID = 2;
    Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(prov.doc));
    const forkedStateVector = Y.encodeStateVector(prov.doc);

    selectFirstBodyCell(container);

    // Local sets Fit -> Wide (un-ACKed pending edit).
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-table-action="width"]',
    );
    if (!trigger) throw new Error("Missing width trigger");
    act(() => {
      fireEvent.click(trigger);
    });
    const wideBtn = container.querySelector<HTMLButtonElement>(
      '[data-table-width-option="wide"]',
    );
    if (!wideBtn) throw new Error("Missing Wide option");
    act(() => {
      fireEvent.click(wideBtn);
    });
    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("wide");

    // Concurrent peer forked at Fit sets width = Full and syncs into local Y.Doc (peer wins).
    const peerTable = docFragment(peerDoc).get(2);
    if (!(peerTable instanceof Y.XmlElement)) {
      throw new Error("Expected peer Y.XmlElement table at index 2");
    }
    peerDoc.transact(() => {
      peerTable.setAttribute("width", "full");
    }, "peer");
    const peerDelta = Y.encodeStateAsUpdate(peerDoc, forkedStateVector);

    act(() => {
      Y.applyUpdate(prov.doc, peerDelta, prov);
    });

    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("full");
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(2).attrs.width).toBe(
      "full",
    );

    // Local save_failed arrives -> must NOT overwrite the peer's winning Full back to Fit.
    act(() => {
      prov.frame(JSON.stringify({ type: "error", code: "save_failed" }));
    });

    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("full");
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(2).attrs.width).toBe(
      "full",
    );
    expect(toastSpy).not.toHaveBeenCalled();

    peerDoc.destroy();
  });

  it("uses the peer's winning width as the new rollback baseline for a subsequent failed local edit", () => {
    const { container, prov } = renderDoc({ initialWidth: "fit" });
    prov.doc.clientID = 1;
    const peerDoc = new Y.Doc();
    peerDoc.clientID = 2;
    Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(prov.doc));
    const forkedStateVector = Y.encodeStateVector(prov.doc);

    selectFirstBodyCell(container);

    const pick = (opt: "fit" | "wide" | "full") => {
      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-table-action="width"]',
      );
      if (!trigger) throw new Error("Missing width trigger");
      act(() => {
        fireEvent.click(trigger);
      });
      const btn = container.querySelector<HTMLButtonElement>(
        `[data-table-width-option="${opt}"]`,
      );
      if (!btn) throw new Error(`Missing ${opt} option`);
      act(() => {
        fireEvent.click(btn);
      });
    };

    // Local sets Fit -> Wide (un-ACKed).
    pick("wide");

    // Concurrent peer sets Full and wins -> retires local's stale Fit baseline.
    const peerTable = docFragment(peerDoc).get(2);
    if (!(peerTable instanceof Y.XmlElement)) {
      throw new Error("Expected peer Y.XmlElement table at index 2");
    }
    peerDoc.transact(() => {
      peerTable.setAttribute("width", "full");
    }, "peer");
    const peerDelta = Y.encodeStateAsUpdate(peerDoc, forkedStateVector);
    act(() => {
      Y.applyUpdate(prov.doc, peerDelta, prov);
    });
    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("full");

    // Subsequent local edit (Full -> Wide) fails -> must roll back to peer's Full, not stale Fit.
    pick("wide");
    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("wide");

    act(() => {
      prov.frame(JSON.stringify({ type: "error", code: "save_failed" }));
    });

    expect(
      container
        .querySelector<HTMLElement>(".oa-table-stage")
        ?.getAttribute("data-table-width"),
    ).toBe("full");
    expect(yXmlFragmentToDoc(docFragment(prov.doc)).child(2).attrs.width).toBe(
      "full",
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: DOC_TABLE_WIDTH_SAVE_ERROR_MSG,
        tone: "danger",
      }),
    );

    peerDoc.destroy();
  });
});
