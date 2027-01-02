import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  docFragment,
  docFromJSON,
  docSchema,
  docToMarkdown,
  docToYXmlFragment,
  isAllowedTableWidth,
  MAX_TABLE_WIDTH_PX,
  MIN_TABLE_WIDTH_PX,
  markdownToDoc,
  normalizeTableWidth,
  parseTableWidthPx,
  validateCommenterDocChange,
  yXmlFragmentToDoc,
} from "../src/index.ts";

const SAMPLE_MD = `# Spec

| Endpoint | Status | Latency |
| :--- | :---: | ---: |
| \`GET /v2/accounts\` | Stable | 42 ms |
`;

describe("Doc table width attribute (#6207)", () => {
  it("validates presets and custom pixel widths within bounds and rejects malformed values", () => {
    for (const preset of ["fit", "wide", "full"]) {
      expect(isAllowedTableWidth(preset)).toBe(true);
      expect(normalizeTableWidth(preset)).toBe(preset);
      expect(parseTableWidthPx(preset)).toBeNull();
    }

    expect(isAllowedTableWidth(`${MIN_TABLE_WIDTH_PX}px`)).toBe(true);
    expect(isAllowedTableWidth("864px")).toBe(true);
    expect(isAllowedTableWidth(`${MAX_TABLE_WIDTH_PX}px`)).toBe(true);
    expect(parseTableWidthPx("864px")).toBe(864);

    for (const bad of [
      null,
      undefined,
      "",
      "Fit",
      "WIDE",
      "100%",
      "0px",
      `${MIN_TABLE_WIDTH_PX - 1}px`,
      `${MAX_TABLE_WIDTH_PX + 1}px`,
      "864 px",
      "-200px",
      "864.5px",
      "calc(100% + 20px)",
      864,
    ]) {
      expect(isAllowedTableWidth(bad), String(bad)).toBe(false);
      expect(normalizeTableWidth(bad), String(bad)).toBe("fit");
    }
  });

  it("defaults missing table width to 'fit' for legacy JSON and legacy Yjs tables", () => {
    const { doc, json } = markdownToDoc(SAMPLE_MD);
    const tableNode = doc.child(1);
    expect(tableNode.type.name).toBe("table");
    expect(tableNode.attrs.width).toBe("fit");

    // Strip width attr from JSON to simulate pre-#6207 saved docs.
    const headingJson = json.content?.[0];
    const tableJson = json.content?.[1];
    if (!headingJson || !tableJson) {
      throw new Error("Expected heading and table in fixture");
    }
    const { attrs: _attrs, ...legacyTable } = tableJson;
    const rebuilt = docFromJSON({
      type: "doc",
      content: [headingJson, legacyTable],
    });
    expect(rebuilt.child(1).attrs.width).toBe("fit");

    // Build a raw Y.XmlElement("table") without a width attribute (pre-#6207 Yjs state).
    const ydoc = new Y.Doc();
    const frag = docFragment(ydoc);
    const tableEl = new Y.XmlElement("table");
    const rowEl = new Y.XmlElement("tableRow");
    const cellEl = new Y.XmlElement("tableCell");
    const pEl = new Y.XmlElement("paragraph");
    const txt = new Y.XmlText();
    txt.insert(0, "Legacy");
    pEl.insert(0, [txt]);
    cellEl.insert(0, [pEl]);
    rowEl.insert(0, [cellEl]);
    tableEl.insert(0, [rowEl]);
    frag.insert(0, [tableEl]);

    const parsed = yXmlFragmentToDoc(frag);
    expect(parsed.child(0).type.name).toBe("table");
    expect(parsed.child(0).attrs.width).toBe("fit");
  });

  it("round-trips fit, wide, full, and custom pixel widths through ProseMirror JSON and Yjs while keeping GFM Markdown clean", () => {
    const { json } = markdownToDoc(SAMPLE_MD);
    for (const width of ["fit", "wide", "full", "920px"] as const) {
      const updatedJson = {
        ...json,
        content: (json.content ?? []).map((n) =>
          n.type === "table" ? { ...n, attrs: { width } } : n,
        ),
      };
      const pmDoc = docFromJSON(updatedJson);
      expect(pmDoc.child(1).attrs.width).toBe(width);

      const ydoc = new Y.Doc();
      docToYXmlFragment(pmDoc, docFragment(ydoc));
      const fromYjs = yXmlFragmentToDoc(docFragment(ydoc));
      expect(fromYjs.eq(pmDoc)).toBe(true);
      expect(fromYjs.child(1).attrs.width).toBe(width);

      // GFM Markdown export stays a plain table with zero width metadata leakage.
      const md = docToMarkdown(fromYjs);
      expect(md).toContain("| Endpoint | Status | Latency |");
      expect(md).toContain("| `GET /v2/accounts` | Stable | 42 ms |");
      expect(md).not.toContain("920px");
      expect(md).not.toContain("oa:table-width");
      expect(md).not.toContain("data-width");
    }
  });

  it("rejects invalid table width values in docFromJSON", () => {
    const { json } = markdownToDoc(SAMPLE_MD);
    const badJson = {
      ...json,
      content: (json.content ?? []).map((n) =>
        n.type === "table" ? { ...n, attrs: { width: "huge" } } : n,
      ),
    };
    expect(() => docFromJSON(badJson)).toThrow(RangeError);
  });

  it("rejects commenter attempts to change table width via validateCommenterDocChange", () => {
    const { doc: before } = markdownToDoc(SAMPLE_MD);
    const after = docSchema.nodeFromJSON({
      ...before.toJSON(),
      content: (before.toJSON().content as Record<string, unknown>[]).map(
        (n) => (n.type === "table" ? { ...n, attrs: { width: "full" } } : n),
      ),
    });
    const res = validateCommenterDocChange(before, after, "u_commenter");
    expect(res.ok).toBe(false);
  });
});
