import { getSchema, Mark, Node } from "@tiptap/core";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vitest";
import {
  prosemirrorToYXmlFragment,
  yXmlFragmentToProseMirrorRootNode,
} from "y-prosemirror";
import * as Y from "yjs";
import {
  docFragment,
  docSchema,
  docToYXmlFragment,
  markdownToDoc,
  yXmlFragmentToDoc,
} from "../src/index.ts";
import { GOLDEN } from "./golden.ts";

const suggestionAttrs = {
  suggestionId: { default: null },
  authorId: { default: null },
  authorName: { default: "" },
  authorKind: { default: "user" },
  createdAt: { default: "" },
};

const smartChipSuggestionAttrs = {
  suggestionType: { default: null },
  suggestionId: { default: null },
  authorId: { default: null },
  authorName: { default: "" },
  authorKind: { default: "user" },
  createdAt: { default: "" },
};

const smartChipAttrs = {
  kind: { default: "agent" },
  label: { default: "" },
  agentKey: { default: null },
  product: { default: null },
  appKind: { default: null },
  personId: { default: null },
  handle: { default: null },
  artifactId: { default: null },
  artifactFormat: { default: null },
  date: { default: null },
  ...smartChipSuggestionAttrs,
};

// The Tiptap setup the editor must use to read and write the same docs. Kept
// here so a Tiptap upgrade that drifts from the schema fails this test.
const tableCellAttrs = {
  colspan: { default: 1 },
  rowspan: { default: 1 },
  colwidth: { default: null },
  textAlign: { default: null },
};

const tiptapSchema = getSchema([
  StarterKit.configure({
    underline: false,
    heading: { levels: [1, 2, 3, 4, 5, 6] },
  }).extend({
    addExtensions() {
      return (this.parent?.() ?? []).map((ext) => {
        if (ext.name === "doc")
          return ext.extend({
            addAttributes: () => ({ frontmatter: { default: null } }),
          });
        if (ext.name === "code") return ext.extend({ excludes: "" });
        if (ext.name === "heading") return ext.extend({ content: "text*" });
        if (ext.name === "blockquote")
          return ext.extend({
            addAttributes: () => ({ alert: { default: null } }),
          });
        if (ext.name === "bulletList")
          return ext.extend({ content: "(listItem | taskItem)+" });
        if (ext.name === "orderedList")
          return ext.extend({ content: "(listItem | taskItem)+" });
        return ext;
      });
    },
  }),
  TaskList,
  TaskItem.configure({ nested: true }),
  Node.create({
    name: "table",
    group: "block",
    content: "tableRow+",
    isolating: true,
    extendNodeSchema: (ext) =>
      ext.name === "table" ? { tableRole: "table" } : {},
  }),
  Node.create({
    name: "tableRow",
    content: "(tableCell | tableHeader)+",
    extendNodeSchema: (ext) =>
      ext.name === "tableRow" ? { tableRole: "row" } : {},
  }),
  Node.create({
    name: "tableHeader",
    content: "paragraph+",
    isolating: true,
    extendNodeSchema: (ext) =>
      ext.name === "tableHeader" ? { tableRole: "header_cell" } : {},
    addAttributes: () => tableCellAttrs,
  }),
  Node.create({
    name: "tableCell",
    content: "paragraph+",
    isolating: true,
    extendNodeSchema: (ext) =>
      ext.name === "tableCell" ? { tableRole: "cell" } : {},
    addAttributes: () => tableCellAttrs,
  }),
  Node.create({
    name: "footnoteDef",
    group: "block",
    content: "block+",
    defining: true,
    addAttributes: () => ({ label: { default: "1" } }),
  }),
  Node.create({
    name: "footnoteRef",
    inline: true,
    group: "inline",
    atom: true,
    selectable: true,
    addAttributes: () => ({ label: { default: "1" } }),
  }),
  Mark.create({
    name: "suggestionInsert",
    inclusive: false,
    excludes: "suggestionInsert suggestionDelete",
    addAttributes: () => suggestionAttrs,
  }),
  Mark.create({
    name: "suggestionDelete",
    inclusive: false,
    excludes: "suggestionDelete suggestionInsert",
    addAttributes: () => suggestionAttrs,
  }),
  Node.create({
    name: "docImage",
    group: "block",
    atom: true,
    selectable: true,
    draggable: true,
    addAttributes: () => ({
      src: { default: null },
      alt: { default: null },
      caption: { default: null },
      width: { default: "fit" },
      imageId: { default: null },
      ...smartChipSuggestionAttrs,
      pendingCaption: { default: null },
    }),
  }),
  Node.create({
    name: "smartChip",
    inline: true,
    group: "inline",
    atom: true,
    selectable: true,
    addAttributes: () => smartChipAttrs,
  }),
]);

describe("Tiptap compatibility", () => {
  it("has the same node and mark names, with the editor's extras only", () => {
    const ours = Object.keys(docSchema.nodes).sort();
    const theirs = Object.keys(tiptapSchema.nodes).sort();
    expect(theirs).toEqual(ours);
    expect(Object.keys(tiptapSchema.marks).sort()).toEqual(
      Object.keys(docSchema.marks).sort(),
    );
  });

  it("matches content expressions and attribute names", () => {
    for (const [name, type] of Object.entries(docSchema.nodes)) {
      const theirs = tiptapSchema.nodes[name];
      expect(theirs.spec.content, name).toBe(type.spec.content);
      expect(theirs.spec.tableRole, `${name}.tableRole`).toBe(
        type.spec.tableRole,
      );
      for (const attr of Object.keys(type.spec.attrs ?? {})) {
        expect(
          Object.keys(theirs.spec.attrs ?? {}),
          `${name}.${attr}`,
        ).toContain(attr);
      }
    }
    const { code, link } = tiptapSchema.marks;
    expect(code.excludes(link)).toBe(false);
    for (const attr of ["href", "title"]) {
      expect(Object.keys(tiptapSchema.marks.link.spec.attrs ?? {})).toContain(
        attr,
      );
    }
  });

  for (const [name, md] of Object.entries(GOLDEN)) {
    it(`${name}: Tiptap's schema accepts the doc, and reads it from Yjs unchanged`, () => {
      const { doc, json } = markdownToDoc(md);
      tiptapSchema.nodeFromJSON(json).check();

      const ydoc = new Y.Doc();
      docToYXmlFragment(doc, docFragment(ydoc));
      const inEditor = yXmlFragmentToProseMirrorRootNode(
        docFragment(ydoc),
        tiptapSchema,
      );
      inEditor.check();

      // Compare on our own schema: Tiptap adds default attrs (link target,
      // ordered list type) that ours ignores.
      const back = docSchema.nodeFromJSON(inEditor.toJSON());
      expect(back.eq(doc)).toBe(true);
    });
  }

  it("reads a fragment Tiptap wrote, with Tiptap's extra attributes", () => {
    const ydoc = new Y.Doc();
    const editorDoc = tiptapSchema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "orderedList",
          attrs: { start: 2, type: null },
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "hi",
                      marks: [
                        {
                          type: "link",
                          attrs: {
                            href: "https://e.example",
                            target: "_blank",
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
    const fragment = docFragment(ydoc);
    // Tiptap's own write path, as its Collaboration extension does it.
    prosemirrorToYXmlFragment(editorDoc, fragment);
    const doc = yXmlFragmentToDoc(fragment);
    expect(doc.toJSON()).toEqual({
      type: "doc",
      attrs: { frontmatter: null },
      content: [
        {
          type: "orderedList",
          attrs: { start: 2 },
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text: "hi",
                      marks: [
                        {
                          type: "link",
                          attrs: { href: "https://e.example", title: null },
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
  });
});
