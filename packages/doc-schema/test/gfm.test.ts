import { Transform } from "@tiptap/pm/transform";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyAcceptSuggestion,
  applyRejectSuggestion,
  docFragment,
  docFromJSON,
  docSchema,
  docToMarkdown,
  docToYXmlFragment,
  extractSuggestions,
  markdownToDoc,
  SUGGESTION_DELETE_MARK,
  SUGGESTION_INSERT_MARK,
  validateCommenterDocChange,
  yXmlFragmentToDoc,
} from "../src/index.ts";

function roundTripYjs(md: string) {
  const imp = markdownToDoc(md);
  const ydoc = new Y.Doc();
  docToYXmlFragment(imp.doc, docFragment(ydoc));
  const back = yXmlFragmentToDoc(docFragment(ydoc));
  expect(back.eq(imp.doc)).toBe(true);
  const out = docToMarkdown(back);
  const second = markdownToDoc(out);
  expect(second.changes).toEqual([]);
  expect(second.doc.eq(imp.doc)).toBe(true);
  expect(docToMarkdown(second.doc)).toBe(out);
  return { imp, back, out };
}

describe("GFM tables (#6117)", () => {
  it("round-trips a realistic multi-column customer table with inline code, marks, and alignment", () => {
    const md = [
      "## Webhook Payload Schema",
      "",
      "| Field | Type | Required | Description |",
      "| :--- | :---: | :---: | ---: |",
      "| `event_id` | `string` | **Yes** | Unique ID from [docs](https://example.com/webhooks) |",
      "| `amount_cents` | `integer` | **Yes** | Minor units, e.g. `1999` for **$19.99** |",
      "| `legacy_tag` | `string` | ~~No~~ | *Deprecated* field with `a \\| b` pipe |",
      "",
    ].join("\n");

    const { imp, out } = roundTripYjs(md);
    expect(imp.changes).toEqual([]);
    expect(out).toBe(md);

    const table = imp.json.content?.[1];
    expect(table?.type).toBe("table");
    expect(table?.content?.length).toBe(4);
    expect(table?.content?.[0]?.content?.[0]?.type).toBe("tableHeader");
    expect(table?.content?.[0]?.content?.[0]?.attrs?.textAlign).toBe("left");
    expect(table?.content?.[0]?.content?.[1]?.attrs?.textAlign).toBe("center");
    expect(table?.content?.[0]?.content?.[3]?.attrs?.textAlign).toBe("right");
    expect(table?.content?.[1]?.content?.[0]?.type).toBe("tableCell");
  });

  it("handles escaped pipes in text and code spans, <br> breaks, empty cells, and header-only tables", () => {
    const md = [
      "| Col A | Col B | Col C |",
      "| --- | --- | --- |",
      "| a \\| b | `x \\| y` |  |",
      "| line 1<br>line 2 |  | **end** |",
      "",
    ].join("\n");

    const { imp, out } = roundTripYjs(md);
    expect(imp.changes).toEqual([]);
    expect(out).toBe(md);

    const headerOnly = "| Only Header |\n| :--- |\n";
    const h = roundTripYjs(headerOnly);
    expect(h.imp.changes).toEqual([]);
    expect(h.out).toBe(headerOnly);
  });

  it("losslessly round-trips link titles/hrefs with pipes and code spans with boundary spaces inside table cells and prose", () => {
    const md = [
      "Prose `  hello  ` and `   hello   ` and ` ` and ` lead`.",
      "",
      "| Link | Code | Status |",
      "| --- | --- | --- |",
      '| [a](https://a.org "one \\| two") | `  hello  ` | ok |',
      "| [b](https://b.org/x%7Cy) | `   padded   ` | ` ` |",
      "",
    ].join("\n");

    const { imp, out } = roundTripYjs(md);
    expect(imp.changes).toEqual([]);
    expect(out).toBe(md);
    // Verify the exact decoded cell text and link title survived.
    const table = imp.json.content?.[1];
    expect(table?.type).toBe("table");
    const row1 = table?.content?.[1];
    expect(row1?.content?.length).toBe(3);
    expect(row1?.content?.[0]?.content?.[0]?.content?.[0]?.marks?.[0]).toEqual({
      type: "link",
      attrs: { href: "https://a.org", title: "one | two" },
    });
    expect(row1?.content?.[1]?.content?.[0]?.content?.[0]?.text).toBe(
      " hello ",
    );
    expect(row1?.content?.[2]?.content?.[0]?.content?.[0]?.text).toBe("ok");
    const row2 = table?.content?.[2];
    expect(row2?.content?.[1]?.content?.[0]?.content?.[0]?.text).toBe(
      "  padded  ",
    );

    // Direct JSON with literal pipe in link href/title inside a table cell also
    // exports without splitting cells.
    const direct = docFromJSON({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Link" }],
                    },
                  ],
                },
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Next" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "a",
                          marks: [
                            {
                              type: "link",
                              attrs: {
                                href: "https://a.org/x|y",
                                title: "one | two",
                              },
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "ok" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const directMd = docToMarkdown(direct);
    expect(directMd).toContain('(https://a.org/x\\|y "one \\| two")');
    const reimported = markdownToDoc(directMd);
    expect(reimported.changes).toEqual([]);
    const reRow = reimported.json.content?.[0]?.content?.[1];
    expect(reRow?.content?.length).toBe(2);
    expect(reRow?.content?.[1]?.content?.[0]?.content?.[0]?.text).toBe("ok");
  });

  it("losslessly round-trips headerless tables (all tableCell rows) with alignment and inline code", () => {
    const headerless = docFromJSON({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  attrs: { textAlign: "left" },
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "GET /v2/a",
                          marks: [{ type: "code" }],
                        },
                      ],
                    },
                  ],
                },
                {
                  type: "tableCell",
                  attrs: { textAlign: "right" },
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "42 ms" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  attrs: { textAlign: "left" },
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "POST /v2/b",
                          marks: [{ type: "code" }],
                        },
                      ],
                    },
                  ],
                },
                {
                  type: "tableCell",
                  attrs: { textAlign: "right" },
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "118 ms" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const exported = docToMarkdown(headerless);
    expect(exported).toContain("<!-- oa:table-no-header -->");
    expect(exported).toContain("| `GET /v2/a` | 42 ms |");
    expect(exported).toContain("| :--- | ---: |");

    const reimported = markdownToDoc(exported);
    expect(reimported.changes).toEqual([]);
    expect(reimported.doc.eq(headerless)).toBe(true);
    const row0 = reimported.json.content?.[0]?.content?.[0];
    expect(row0?.content?.[0]?.type).toBe("tableCell");
    expect(row0?.content?.[1]?.type).toBe("tableCell");
    expect(row0?.content?.[1]?.attrs?.textAlign).toBe("right");

    const ydoc = new Y.Doc();
    docToYXmlFragment(reimported.doc, docFragment(ydoc));
    const fromYjs = yXmlFragmentToDoc(docFragment(ydoc));
    expect(fromYjs.eq(headerless)).toBe(true);
    expect(docToMarkdown(fromYjs)).toBe(exported);

    // Standalone marker NOT followed by a table stays escaped raw HTML.
    const stray = markdownToDoc("<!-- oa:table-no-header -->\n\nJust text\n");
    expect(stray.changes.some((c) => c.kind === "html")).toBe(true);
  });

  it("preserves smart chips inside table cells and escapes pipes in chip labels", () => {
    const doc = docFromJSON({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Owner" }],
                    },
                  ],
                },
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Target" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "smartChip",
                          attrs: {
                            kind: "agent",
                            label: "Design | Lead",
                            agentKey: "agent:design",
                          },
                        },
                      ],
                    },
                  ],
                },
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "smartChip",
                          attrs: {
                            kind: "date",
                            label: "Dec 30, 2026",
                            date: "2026-12-30",
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const ydoc = new Y.Doc();
    docToYXmlFragment(doc, docFragment(ydoc));
    const back = yXmlFragmentToDoc(docFragment(ydoc));
    expect(back.eq(doc)).toBe(true);
    expect(docToMarkdown(back)).toBe(
      "| Owner | Target |\n| --- | --- |\n| @Design \\| Lead | 2026-12-30 |\n",
    );
  });

  it("supports tables nested inside blockquotes and list items", () => {
    const md = [
      "> | K | V |",
      "> | --- | --- |",
      "> | a | 1 |",
      "",
      "- Summary:",
      "",
      "  | Item | Count |",
      "  | :--- | ---: |",
      "  | apples | 3 |",
      "",
    ].join("\n");
    const { imp, out } = roundTripYjs(md);
    expect(imp.changes).toEqual([]);
    expect(out).toBe(md);
  });

  it("escapes raw HTML and strips unsafe links inside table cells (zero XSS)", () => {
    const md = [
      "| Payload | Link |",
      "| --- | --- |",
      "| <script>alert(1)</script> | [click](javascript:alert(1)) |",
      "| <img src=x onerror=alert(1)> | [ok](https://example.com) |",
      "",
    ].join("\n");
    const { imp, out } = roundTripYjs(md);
    expect(imp.changes.map((c) => c.kind)).toEqual([
      "html",
      "html",
      "link",
      "html",
    ]);
    expect(out).toContain("\\<script>alert(1)\\</script>");
    expect(out).not.toContain("javascript:");
    expect(out).toContain("[ok](https://example.com)");
  });

  it("rejects invalid table attributes in JSON", () => {
    const makeTable = (attrs: Record<string, unknown>) => ({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  attrs,
                  content: [{ type: "paragraph" }],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(() => docFromJSON(makeTable({ textAlign: "justify" }))).toThrow(
      RangeError,
    );
    expect(() => docFromJSON(makeTable({ colspan: 0 }))).toThrow(RangeError);
    expect(() => docFromJSON(makeTable({ rowspan: -1 }))).toThrow(RangeError);
    expect(() => docFromJSON(makeTable({ colwidth: ["100px"] }))).toThrow(
      RangeError,
    );
  });
});

describe("H1-H6 headings, autolinks, strikethrough, and mixed task lists (#6117)", () => {
  it("imports and round-trips H1 through H6 losslessly", () => {
    const md = [
      "# One",
      "",
      "## Two",
      "",
      "### Three",
      "",
      "#### Four",
      "",
      "##### Five",
      "",
      "###### Six",
      "",
    ].join("\n");
    const { imp, out } = roundTripYjs(md);
    expect(imp.changes).toEqual([]);
    expect(out).toBe(md);
  });

  it("autolinks safe GFM literal URLs and emails without linking filenames or unsafe schemes", () => {
    const md =
      "Visit https://example.com/path, http://example.org, www.example.net, or team@example.com. Keep README.md, ftp://files.example, javascript:alert(1), data:text/html,hi, and foo.www.example.com plain.\n";
    const imp = markdownToDoc(md);
    expect(imp.changes).toEqual([]);
    const links: string[] = [];
    imp.doc.descendants((node) => {
      if (node.isText) {
        for (const m of node.marks) {
          if (m.type.name === "link") links.push(String(m.attrs.href));
        }
      }
      return true;
    });
    expect(links).toEqual([
      "https://example.com/path",
      "http://example.org",
      "https://www.example.net",
      "mailto:team@example.com",
    ]);
    const out = docToMarkdown(imp.doc);
    expect(markdownToDoc(out).changes).toEqual([]);
    expect(docToMarkdown(markdownToDoc(out).doc)).toBe(out);
  });

  it("imports and round-trips mixed task and bullet lists without data loss", () => {
    const md = "- [ ] First task\n- Regular bullet\n- [x] Done task\n";
    const { imp, out } = roundTripYjs(md);
    expect(imp.changes).toEqual([]);
    expect(out).toBe(md);
    expect(imp.json.content?.[0]?.type).toBe("bulletList");
    expect(imp.json.content?.[0]?.content?.map((n) => n.type)).toEqual([
      "taskItem",
      "listItem",
      "taskItem",
    ]);
  });

  it("imports and round-trips ordered mixed and ordered all-task lists without data loss", () => {
    const mixed = "1. [x] Done\n2. Pending\n3. [ ] TODO\n";
    const r1 = roundTripYjs(mixed);
    expect(r1.imp.changes).toEqual([]);
    expect(r1.out).toBe(mixed);
    expect(r1.imp.json.content?.[0]?.type).toBe("orderedList");
    expect(r1.imp.json.content?.[0]?.content?.map((n) => n.type)).toEqual([
      "taskItem",
      "listItem",
      "taskItem",
    ]);

    const allTasks = "5. [ ] Step five\n6. [x] Step six\n";
    const r2 = roundTripYjs(allTasks);
    expect(r2.imp.changes).toEqual([]);
    expect(r2.out).toBe(allTasks);
    expect(r2.imp.json.content?.[0]?.type).toBe("orderedList");
    expect(r2.imp.json.content?.[0]?.attrs?.start).toBe(5);
    expect(r2.imp.json.content?.[0]?.content?.map((n) => n.type)).toEqual([
      "taskItem",
      "taskItem",
    ]);
  });
});

describe("GFM footnotes and GitHub-style alerts (#6117)", () => {
  it("round-trips footnotes with inline marks, multi-paragraph bodies, and preserves escaped or undefined refs", () => {
    const md = [
      "Fact[^1], repeated[^1], escaped \\[^1], and undefined [^missing].",
      "",
      "[^1]: Source with **bold** and [link](https://example.com).",
      "",
      "    Continuation paragraph.",
      "",
    ].join("\n");
    const { imp, out } = roundTripYjs(md);
    expect(imp.changes).toEqual([]);
    expect(out).toContain("Fact[^1], repeated[^1], escaped \\[^1\\]");
    expect(out).toContain(
      "[^1]: Source with **bold** and [link](https://example.com).",
    );
    expect(out).toContain("    Continuation paragraph.");

    let refCount = 0;
    let defCount = 0;
    imp.doc.descendants((node) => {
      if (node.type.name === "footnoteRef") refCount++;
      if (node.type.name === "footnoteDef") defCount++;
      return true;
    });
    expect(refCount).toBe(2);
    expect(defCount).toBe(1);
  });

  it("round-trips all five GitHub alert types including multi-block bodies and keeps escaped markers plain", () => {
    const md = [
      "> [!NOTE]",
      "> Single line note with `code`.",
      "",
      "> [!TIP]",
      ">",
      "> - First tip",
      "> - Second tip",
      "",
      "> [!IMPORTANT]",
      "> First paragraph.",
      ">",
      "> Second paragraph.",
      "",
      "> [!WARNING]",
      "> Watch out.",
      "",
      "> [!CAUTION]",
      "> Danger ahead.",
      "",
      "> \\[!NOTE\\] Plain blockquote.",
      "",
    ].join("\n");
    const { imp, out } = roundTripYjs(md);
    expect(imp.changes).toEqual([]);
    expect(out).toBe(md);
    const alerts = (imp.json.content ?? []).map((n) => n.attrs?.alert ?? null);
    expect(alerts).toEqual([
      "note",
      "tip",
      "important",
      "warning",
      "caution",
      null,
    ]);
  });
});

describe("Backwards compatibility & suggestions inside tables (#6117)", () => {
  it("reads legacy persisted Yjs docs whose blockquote has no alert attribute", () => {
    const ydoc = new Y.Doc();
    const frag = docFragment(ydoc);
    const bq = new Y.XmlElement("blockquote");
    const p = new Y.XmlElement("paragraph");
    const t = new Y.XmlText();
    t.insert(0, "Legacy quote");
    p.insert(0, [t]);
    bq.insert(0, [p]);
    frag.insert(0, [bq]);

    const doc = yXmlFragmentToDoc(frag);
    expect(doc.firstChild?.type.name).toBe("blockquote");
    expect(doc.firstChild?.attrs.alert).toBeNull();
    expect(docToMarkdown(doc)).toBe("> Legacy quote\n");
  });

  it("handles tracked suggestions inside table cells without deleting tables with empty cells", () => {
    const base = markdownToDoc("| A | B |\n|---|---|\n| old |  |\n").doc;
    const attrs = {
      suggestionId: "sug_tbl_1",
      authorId: "u_commenter",
      authorName: "Commenter",
      authorKind: "user" as const,
      createdAt: "2026-12-30T12:00:00Z",
    };
    const delMark = docSchema.marks[SUGGESTION_DELETE_MARK].create(attrs);
    const insMark = docSchema.marks[SUGGESTION_INSERT_MARK].create(attrs);

    // Find "old" in base doc
    let oldFrom = -1;
    let oldTo = -1;
    base.descendants((node, pos) => {
      if (node.isText && node.text === "old") {
        oldFrom = pos;
        oldTo = pos + node.nodeSize;
      }
      return true;
    });
    expect(oldFrom).toBeGreaterThan(0);

    const tr = new Transform(base);
    tr.addMark(oldFrom, oldTo, delMark);
    tr.insert(oldTo, docSchema.text("new", [insMark]));
    const withSug = tr.doc;

    expect(
      validateCommenterDocChange(base, withSug, "u_commenter", "user"),
    ).toEqual({ ok: true });
    const items = extractSuggestions(withSug);
    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe("replace");
    expect(items[0]?.deletedText).toBe("old");
    expect(items[0]?.insertedText).toBe("new");

    const acc = new Transform(withSug);
    expect(applyAcceptSuggestion(acc, "sug_tbl_1")).toBe(true);
    expect(docToMarkdown(acc.doc)).toBe(
      "| A | B |\n| --- | --- |\n| new |  |\n",
    );

    const rej = new Transform(withSug);
    expect(applyRejectSuggestion(rej, "sug_tbl_1")).toBe(true);
    expect(docToMarkdown(rej.doc)).toBe(
      "| A | B |\n| --- | --- |\n| old |  |\n",
    );
  });
});
