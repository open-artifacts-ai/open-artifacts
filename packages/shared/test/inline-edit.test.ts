import { describe, expect, it } from "vitest";
import {
  InlineEditServerMessageSchema,
  inlineEditRoomLeafKey,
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
});
