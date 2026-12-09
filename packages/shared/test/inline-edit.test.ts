import { describe, expect, it } from "vitest";
import {
  InlineEditServerMessageSchema,
  InlineEditSourceInputSchema,
  InlineEditSourceResultSchema,
  inlineEditRoomLeafKey,
  isSourceEditableMetadata,
} from "../src/inline-edit.js";

describe("inline-edit shared helpers (#4143)", () => {
  it("keys Markdown table_cell by stable row + leafId independent of mutable occurrence (Codex v2 #2)", () => {
    const leafId = "markdown_block:5:table_cell:c1";
    const keyWithOcc1 = inlineEditRoomLeafKey(
      {
        kind: "markdown_block",
        line: 5,
        blockKind: "table_cell",
        occurrence: 1,
      },
      leafId,
    );
    const keyWithNoOcc = inlineEditRoomLeafKey(
      { kind: "markdown_block", line: 5, blockKind: "table_cell" },
      leafId,
    );
    const keyWithOcc0 = inlineEditRoomLeafKey(
      {
        kind: "markdown_block",
        line: 5,
        blockKind: "table_cell",
        occurrence: 0,
      },
      leafId,
    );
    const siblingKey = inlineEditRoomLeafKey(
      {
        kind: "markdown_block",
        line: 5,
        blockKind: "table_cell",
        occurrence: 0,
      },
      "markdown_block:5:table_cell:c0",
    );

    expect(keyWithOcc1).toBe(keyWithNoOcc);
    expect(keyWithOcc0).toBe(keyWithNoOcc);
    expect(keyWithOcc1).not.toBe(siblingKey);
  });

  it("validates saved.persistedLeaves and reset server messages (Codex v2 #4, #5)", () => {
    const saved = InlineEditServerMessageSchema.parse({
      type: "saved",
      version: 3,
      previousVersion: 2,
      coalesced: false,
      contentHash: "a".repeat(64),
      editSessionId: "ie-session-1234",
      ackedSeqs: { "ed-1": [1], "ed-2": [1] },
      persistedLeaves: { "oa_id:h1:0": "Persisted By B" },
      hasMoreDirty: true,
    });
    expect(saved.type).toBe("saved");

    const reset = InlineEditServerMessageSchema.parse({
      type: "reset",
      baseVersion: 2,
      editSessionId: "ie-session-5678",
    });
    expect(reset.type).toBe("reset");
  });

  it("validates Edit Source input/result schemas and binary metadata guard (#4143 Slice 4)", () => {
    const input = InlineEditSourceInputSchema.parse({
      editSessionId: "ie-source-session-1",
      expectedVersion: 2,
      expectedContentHash: "a".repeat(64),
      files: [
        {
          path: "index.html",
          content: "<h1>Hi</h1>",
          expectedDigest: "b".repeat(64),
        },
        { path: "styles.css", content: "h1 { color: red; }" },
      ],
    });
    expect(input.files).toHaveLength(2);
    expect(input.expectedContentHash).toBe("a".repeat(64));
    expect(input.files[0]?.expectedDigest).toBe("b".repeat(64));

    // Rejects NUL bytes in source file content
    expect(
      InlineEditSourceInputSchema.safeParse({
        editSessionId: "ie-source-session-1",
        expectedVersion: 2,
        files: [{ path: "index.html", content: "hello\u0000world" }],
      }).success,
    ).toBe(false);

    // Rejects empty files array
    expect(
      InlineEditSourceInputSchema.safeParse({
        editSessionId: "ie-source-session-1",
        expectedVersion: 2,
        files: [],
      }).success,
    ).toBe(false);

    const res = InlineEditSourceResultSchema.parse({
      id: "Cd5fGhJkLm6nPqRs",
      version: 3,
      previousVersion: 2,
      coalesced: false,
      editSessionId: "ie-source-session-1",
      contentHash: "a".repeat(64),
      updatedFiles: ["index.html"],
      fileDigests: { "index.html": "a".repeat(64) },
      url: "https://app.example.com/a/Cd5fGhJkLm6nPqRs",
    });
    expect(res.updatedFiles).toEqual(["index.html"]);
    expect(res.fileDigests?.["index.html"]).toBe("a".repeat(64));

    expect(isSourceEditableMetadata("index.html", "text/html")).toBe(true);
    expect(isSourceEditableMetadata("app.ts", "text/plain")).toBe(true);
    expect(isSourceEditableMetadata("icon.svg", "image/svg+xml")).toBe(true);
    expect(isSourceEditableMetadata("logo.png", "image/png")).toBe(false);
    expect(isSourceEditableMetadata("font.woff2", "font/woff2")).toBe(false);
    expect(isSourceEditableMetadata("module.wasm", "application/wasm")).toBe(
      false,
    );
    expect(
      isSourceEditableMetadata("data.png", "application/octet-stream"),
    ).toBe(false);
  });
});
