import {
  docFragment,
  docSchema,
  markdownToDoc,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { Editor, getSchema } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { contentExtensions } from "../src/viewer/doc/extensions";

describe("Tiptap contentExtensions <-> @oa/doc-schema Yjs parity (#6170)", () => {
  it("matches docSchema mark self-exclusion and node attribute parity", () => {
    const schema = getSchema(contentExtensions());
    expect(Object.keys(schema.nodes).sort()).toEqual(
      Object.keys(docSchema.nodes).sort(),
    );
    expect(Object.keys(schema.marks).sort()).toEqual(
      Object.keys(docSchema.marks).sort(),
    );

    // Code mark must exclude itself (so y-prosemirror writes `code`, not `code--<hash>`)
    // while still allowing bold/italic/link marks inside inline code.
    expect(schema.marks.code.excludes(schema.marks.code)).toBe(true);
    expect(schema.marks.code.excludes(schema.marks.link)).toBe(false);
    expect(schema.marks.code.excludes(schema.marks.bold)).toBe(false);

    // orderedList must not carry Tiptap's extra `type` attr.
    expect(Object.keys(schema.nodes.orderedList.spec.attrs ?? {})).toEqual([
      "start",
    ]);
  });

  it("writes plain `code` marks (not hashed) and valid docImage updates via live Collaboration sync", () => {
    const ydoc = new Y.Doc();
    const editor = new Editor({
      extensions: [
        ...contentExtensions(),
        Collaboration.configure({ document: ydoc, field: "default" }),
      ],
    });
    try {
      editor.commands.setContent(
        '<p>Use <code>docs.images</code> with <a href="https://example.com"><strong><code>api</code></strong></a>.</p>',
      );
      const frag = docFragment(ydoc);
      expect(frag.toString()).not.toMatch(/code--[A-Za-z0-9+/=]{8}/);

      const parsed = yXmlFragmentToDoc(frag);
      expect(parsed.textContent).toBe("Use docs.images with api.");

      // Insert and mutate a docImage (width, alt, caption) like the browser UI does.
      const imgType = editor.schema.nodes.docImage;
      const tr = editor.state.tr.insert(
        editor.state.doc.content.size,
        imgType.create({ imageId: "TzxyVvNKHSWPqQcG", width: "fit" }),
      );
      editor.view.dispatch(tr);
      let imgPos = -1;
      editor.state.doc.descendants((n, pos) => {
        if (n.type.name === "docImage") imgPos = pos;
      });
      expect(imgPos).toBeGreaterThanOrEqual(0);
      editor.view.dispatch(
        editor.state.tr.setNodeMarkup(imgPos, undefined, {
          ...editor.state.doc.nodeAt(imgPos)?.attrs,
          width: "320px",
          alt: "Settings panel",
          caption: "Updated screenshot",
        }),
      );

      const afterImg = yXmlFragmentToDoc(frag);
      const foundImgs: Record<string, unknown>[] = [];
      afterImg.descendants((n) => {
        if (n.type.name === "docImage") {
          foundImgs.push(n.attrs as Record<string, unknown>);
        }
      });
      expect(foundImgs).toHaveLength(1);
      expect(foundImgs[0]?.imageId).toBe("TzxyVvNKHSWPqQcG");
      expect(foundImgs[0]?.width).toBe("320px");
      expect(foundImgs[0]?.alt).toBe("Settings panel");
      expect(foundImgs[0]?.caption).toBe("Updated screenshot");
    } finally {
      editor.destroy();
      ydoc.destroy();
    }
  });

  it("sanitizes hazardous pasted HTML across lists, links, code blocks, tables, images, and suggestions", () => {
    const ydoc = new Y.Doc();
    const editor = new Editor({
      extensions: [
        ...contentExtensions(),
        Collaboration.configure({ document: ydoc, field: "default" }),
      ],
    });
    try {
      const hazardousHtml = [
        '<ol type="a" start="abc"><li><p>List item</p></li></ol>',
        '<ol start="0"><li><p>Zero start</p></li></ol>',
        '<ol start="-2"><li><p>Negative start</p></li></ol>',
        '<p><a href="https://example.com" title=\'Say "hi"\'>quoted title</a> and <a href="https://example.com" title="123">numeric title</a></p>',
        '<pre><code class="language-bad/lang:extra">const x = 1;</code></pre>',
        '<table><tbody><tr><th colspan="abc" rowspan="999" colwidth="100">H</th><td colspan="0" colwidth="bad">C</td></tr></tbody></table>',
        '<figure data-doc-image="" width="50%" alt="2026" caption="true" imageid="bad id!"></figure>',
        '<figure data-doc-image="" width="fit" alt="2026" caption="123" imageid="TzxyVvNKHSWPqQcG"></figure>',
        '<p><ins data-suggestion-id="s1">missing authorId</ins></p>',
      ].join("");

      editor.commands.setContent(hazardousHtml);
      const parsed = yXmlFragmentToDoc(docFragment(ydoc));
      expect(parsed.childCount).toBeGreaterThanOrEqual(8);

      // Verify valid orderedList start integers (0 and -2) are preserved while invalid "abc" falls back to 1.
      const orderedStarts: number[] = [];
      parsed.descendants((n) => {
        if (n.type.name === "orderedList") {
          orderedStarts.push(n.attrs.start as number);
        }
      });
      expect(orderedStarts).toEqual([1, 0, -2]);

      // Verify docImage numeric alt/caption stayed strings (not coerced by Tiptap fromString).
      let foundValidImg = false;
      parsed.descendants((n) => {
        if (
          n.type.name === "docImage" &&
          n.attrs.imageId === "TzxyVvNKHSWPqQcG"
        ) {
          foundValidImg = true;
          expect(n.attrs.alt).toBe("2026");
          expect(n.attrs.caption).toBe("123");
          expect(n.attrs.width).toBe("fit");
        }
      });
      expect(foundValidImg).toBe(true);

      // Round-trip via docSchema -> Tiptap Collaboration -> Yjs -> yXmlFragmentToDoc stays lossless.
      const { doc } = markdownToDoc(
        "# Settings\n\nUse `code` and [`api`](https://example.com).\n",
      );
      const y2 = new Y.Doc();
      const editor2 = new Editor({
        extensions: [
          ...contentExtensions(),
          Collaboration.configure({ document: y2, field: "default" }),
        ],
      });
      try {
        editor2.commands.setContent(doc.toJSON());
        expect(yXmlFragmentToDoc(docFragment(y2)).eq(doc)).toBe(true);
      } finally {
        editor2.destroy();
        y2.destroy();
      }
    } finally {
      editor.destroy();
      ydoc.destroy();
    }
  });
});
