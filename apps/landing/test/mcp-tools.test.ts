import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  AddCommentInputSchema,
  EditDocInputSchema,
  PublishInputSchema,
  SlidesManifestSchema,
} from "@oa/shared";
import { describe, expect, it } from "vitest";

// The publish_artifact table must list exactly the schema's fields.
const doc = readFileSync(
  fileURLToPath(new URL("../src/content/docs/mcp-tools.md", import.meta.url)),
  "utf8",
);

describe("mcp-tools docs", () => {
  it("gives valid Doc, Ask and slide manifest examples", () => {
    const example = (heading: string) => {
      const section = doc.split(`## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";
      return JSON.parse(section.split("```json\n")[1]?.split("\n```")[0] ?? "");
    };
    expect(EditDocInputSchema.parse(example("Docs")).ops).toHaveLength(1);
    expect(AddCommentInputSchema.parse(example("Asks")).ask).toBeDefined();
    expect(
      SlidesManifestSchema.parse(example("Publishing Slides")).slides,
    ).toHaveLength(1);
  });

  it("describes the upload flow and search lag", () => {
    const large = doc.split("## Large files")[1]?.split("\n## ")[0] ?? "";
    for (const word of [
      "`create_upload`",
      "`uploadId`",
      "`PUT`",
      "`publish_artifact`",
    ])
      expect(large).toContain(word);
    expect(doc).toMatch(
      /search_artifacts[^.]*within about \{LIMIT_INDEX_LAG\}/,
    );
    expect(doc).toContain(
      "For other text formats, only the first {LIMIT_INDEX_TEXT} of the entry file is indexed",
    );
    expect(doc).toContain(
      "Other formats keep the previous version's searchable text until indexing finishes",
    );
    expect(doc).toContain(
      "search uses the current version's `slides.json` text",
    );
    expect(doc).toContain(
      "Publishing or restoring to or from Slides clears the previous version's searchable body immediately",
    );
    // The 413 message isn't quoted: {LIMIT_INLINE} carries the number.
    expect(doc).not.toMatch(/Inline content is limited to/);
  });

  it("documents every PublishInputSchema field, and no others", () => {
    const table = doc.split("## Publishing")[1]?.split("\n## ")[0] ?? "";
    const rows = [...table.matchAll(/^\| `([A-Za-z]+)` \|/gm)].map(
      ([, k]) => k,
    );
    expect(new Set(rows)).toEqual(
      new Set(Object.keys(PublishInputSchema.shape)),
    );
  });

  it("documents edit_doc required ops and suggest: true format restriction", () => {
    const docsSection = doc.split("## Docs")[1]?.split("\n## ")[0] ?? "";
    expect(docsSection).toContain("`edit_doc`");
    expect(docsSection).toContain("`ops`");
    expect(docsSection).toContain("`suggest: true`");
    expect(docsSection).toMatch(/`format`[^.\n]*rejected when `suggest: true`/);
  });
});
