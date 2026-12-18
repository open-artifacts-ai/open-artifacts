import { Transform } from "@tiptap/pm/transform";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  applyAcceptSuggestion,
  applyRejectSuggestion,
  type DocJSON,
  docFragment,
  docFromJSON,
  docSchema,
  docToMarkdown,
  docToYXmlFragment,
  extractSuggestions,
  formatSmartChipDate,
  isAllowedArtifactId,
  isAllowedIsoDate,
  markdownToDoc,
  validateCommenterDocChange,
  yXmlFragmentToDoc,
} from "../src/index.ts";

const ALL_CHIPS_DOC: DocJSON = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Owner: " },
        {
          type: "smartChip",
          attrs: {
            kind: "agent",
            label: "Product",
            agentKey: "role:product",
            product: "Antigravity",
            appKind: "antigravity",
          },
        },
        { type: "text", text: " · Approver: " },
        {
          type: "smartChip",
          attrs: {
            kind: "person",
            label: "Leonardo Urbina",
            personId: "usr_leo",
            handle: "leo",
          },
        },
        { type: "text", text: " · Spec: " },
        {
          type: "smartChip",
          attrs: {
            kind: "artifact",
            label: "Legal E-Signing: M3 Spec",
            artifactId: "m3SpecArtId99",
            artifactFormat: "doc",
          },
        },
        { type: "text", text: " · Target: " },
        {
          type: "smartChip",
          attrs: {
            kind: "date",
            label: "Dec 9, 2026",
            date: "2026-12-09",
          },
        },
      ],
    },
  ],
};

describe("smartChip schema, Yjs round-trip, and Markdown/JSON export (#4142 Slice 3)", () => {
  it("serializes all 4 chip types cleanly to Markdown", () => {
    const doc = docFromJSON(ALL_CHIPS_DOC);
    expect(docToMarkdown(doc)).toBe(
      "Owner: @Product · Approver: @Leonardo Urbina · Spec: [Legal E-Signing: M3 Spec](/a/m3SpecArtId99) · Target: 2026-12-09\n",
    );
  });

  it("round-trips all 4 chip types through Yjs XmlFragment -> ProseMirror -> JSON & Markdown", () => {
    const node = docFromJSON(ALL_CHIPS_DOC);
    const ydoc = new Y.Doc();
    docToYXmlFragment(node, docFragment(ydoc));

    const roundTripped = yXmlFragmentToDoc(docFragment(ydoc));
    expect(roundTripped.eq(node)).toBe(true);
    expect(docToMarkdown(roundTripped)).toBe(
      "Owner: @Product · Approver: @Leonardo Urbina · Spec: [Legal E-Signing: M3 Spec](/a/m3SpecArtId99) · Target: 2026-12-09\n",
    );

    const json = roundTripped.toJSON() as DocJSON;
    const chips = (json.content?.[0]?.content ?? []).filter(
      (n) => n.type === "smartChip",
    );
    expect(chips).toHaveLength(4);
    expect(chips[0]?.attrs).toMatchObject({
      kind: "agent",
      label: "Product",
      agentKey: "role:product",
      product: "Antigravity",
    });
    expect(chips[1]?.attrs).toMatchObject({
      kind: "person",
      label: "Leonardo Urbina",
      personId: "usr_leo",
      handle: "leo",
    });
    expect(chips[2]?.attrs).toMatchObject({
      kind: "artifact",
      label: "Legal E-Signing: M3 Spec",
      artifactId: "m3SpecArtId99",
      artifactFormat: "doc",
    });
    expect(chips[3]?.attrs).toMatchObject({
      kind: "date",
      date: "2026-12-09",
    });
  });

  it("escapes brackets in artifact chip titles and never double-prefixes @", () => {
    const doc = docFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "smartChip",
              attrs: { kind: "agent", label: "@@Claude Review" },
            },
            { type: "text", text: " see " },
            {
              type: "smartChip",
              attrs: {
                kind: "artifact",
                label: "[Draft] Q3 Spec",
                artifactId: "art_123",
              },
            },
          ],
        },
      ],
    });
    expect(docToMarkdown(doc)).toBe(
      "@Claude Review see [\\[Draft\\] Q3 Spec](/a/art_123)\n",
    );
  });

  it("escapes Markdown metacharacters in agent, person, and artifact chip labels so reparsing produces no markup", () => {
    const doc = docFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "smartChip",
              attrs: { kind: "agent", label: "Team *North* `v2`" },
            },
            { type: "text", text: " and " },
            {
              type: "smartChip",
              attrs: { kind: "person", label: "Alex _South_ ~~old~~ <ops>" },
            },
            { type: "text", text: " on " },
            {
              type: "smartChip",
              attrs: {
                kind: "artifact",
                label: "[Spec] *Final* _v1_",
                artifactId: "art_esc_1",
              },
            },
          ],
        },
      ],
    });
    const md = docToMarkdown(doc);
    expect(md).toBe(
      "@Team \\*North\\* \\`v2\\` and @Alex \\_South\\_ \\~\\~old\\~\\~ \\<ops\\> on [\\[Spec\\] \\*Final\\* \\_v1\\_](/a/art_esc_1)\n",
    );
    // Reparsing must not create italic, code, strike, or HTML artifacts.
    const reparsed = markdownToDoc(md).doc;
    let hasFormattingMark = false;
    reparsed.descendants((node) => {
      if (node.isText && node.marks.length > 0) hasFormattingMark = true;
    });
    expect(hasFormattingMark).toBe(false);
    expect(reparsed.textContent).toContain("@Team *North* `v2`");
    expect(reparsed.textContent).toContain("@Alex _South_ ~~old~~ <ops>");
    expect(reparsed.textContent).toContain("[Spec] *Final* _v1_");
  });

  it("escapes ampersands so HTML entity-like chip labels (e.g. R&amp;D) round-trip literally", () => {
    const doc = docFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "smartChip",
              attrs: { kind: "agent", label: "R&amp;D" },
            },
            { type: "text", text: " and " },
            {
              type: "smartChip",
              attrs: {
                kind: "artifact",
                label: "R&amp;D Roadmap",
                artifactId: "art_rnd_1",
              },
            },
          ],
        },
      ],
    });
    const md = docToMarkdown(doc);
    expect(md).toBe("@R\\&amp;D and [R\\&amp;D Roadmap](/a/art_rnd_1)\n");
    const reparsed = markdownToDoc(md).doc;
    expect(reparsed.textContent).toBe("@R&amp;D and R&amp;D Roadmap");
  });

  it("validates artifactId, ISO date, and chip kind strictly", () => {
    expect(isAllowedArtifactId("Cd5fGhJkLm6nPqRs")).toBe(true);
    expect(isAllowedArtifactId("../escape")).toBe(false);
    expect(isAllowedArtifactId("javascript:alert(1)")).toBe(false);
    expect(isAllowedArtifactId("a/b")).toBe(false);

    expect(isAllowedIsoDate("2026-12-09")).toBe(true);
    expect(isAllowedIsoDate("2026-02-29")).toBe(false);
    expect(isAllowedIsoDate("2024-02-29")).toBe(true);
    expect(isAllowedIsoDate("2026-13-01")).toBe(false);
    expect(isAllowedIsoDate("Dec 9, 2026")).toBe(false);
    expect(formatSmartChipDate("2026-12-09")).toBe("Dec 9, 2026");

    expect(() =>
      docFromJSON({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "smartChip",
                attrs: {
                  kind: "artifact",
                  label: "Bad",
                  artifactId: "../../etc/passwd",
                },
              },
            ],
          },
        ],
      }),
    ).toThrow(RangeError);

    expect(() =>
      docFromJSON({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "smartChip",
                attrs: { kind: "date", label: "Bad", date: "2026-02-30" },
              },
            ],
          },
        ],
      }),
    ).toThrow(RangeError);
  });

  it("supports smartChip inside Suggesting mode (extract, accept, reject, Commenter ACL)", () => {
    const before = docFromJSON({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Owner: " }] },
      ],
    });

    const afterSuggested = docFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Owner: " },
            {
              type: "smartChip",
              attrs: {
                kind: "agent",
                label: "Product",
                agentKey: "role:product",
                suggestionType: "insert",
                suggestionId: "sug_chip_1",
                authorId: "usr_commenter",
                authorName: "Sam",
                authorKind: "user",
                createdAt: "2026-12-09T10:00:00Z",
              },
            },
          ],
        },
      ],
    });

    // Yjs round-trip with suggestion mark on smartChip.
    const ydoc = new Y.Doc();
    docToYXmlFragment(afterSuggested, docFragment(ydoc));
    expect(yXmlFragmentToDoc(docFragment(ydoc)).eq(afterSuggested)).toBe(true);

    // Commenter ACL allows inserting a smartChip wrapped in own suggestionInsert.
    expect(
      validateCommenterDocChange(before, afterSuggested, "usr_commenter"),
    ).toEqual({ ok: true });

    // Commenter ACL rejects inserting an unmarked smartChip directly.
    const afterDirect = docFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Owner: " },
            {
              type: "smartChip",
              attrs: { kind: "agent", label: "Product" },
            },
          ],
        },
      ],
    });
    expect(
      validateCommenterDocChange(before, afterDirect, "usr_commenter").ok,
    ).toBe(false);

    // Extract suggestion includes chip text.
    const suggestions = extractSuggestions(afterSuggested);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]?.kind).toBe("insert");
    expect(suggestions[0]?.insertedText).toBe("@Product");

    // Accept commits the smartChip without suggestion mark.
    const trAccept = new Transform(afterSuggested);
    expect(
      applyAcceptSuggestion(trAccept, "sug_chip_1", docSchema, "usr_commenter"),
    ).toBe(true);
    expect(extractSuggestions(trAccept.doc)).toHaveLength(0);
    expect(docToMarkdown(trAccept.doc)).toBe("Owner: @Product\n");

    // Reject deletes the suggested smartChip cleanly.
    const trReject = new Transform(afterSuggested);
    expect(
      applyRejectSuggestion(trReject, "sug_chip_1", docSchema, "usr_commenter"),
    ).toBe(true);
    expect(extractSuggestions(trReject.doc)).toHaveLength(0);
    expect(docToMarkdown(trReject.doc)).toBe("Owner:\n");
  });
});
