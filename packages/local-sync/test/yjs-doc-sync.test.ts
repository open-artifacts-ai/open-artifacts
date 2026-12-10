import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { LocalSafetyError } from "../src/safety.ts";
import {
  applyMarkdownToYDoc,
  exportYDocToMarkdown,
  mergeYjsUpdates,
} from "../src/yjs-doc-sync.ts";

describe("Yjs CRDT markdown sync for Docs", () => {
  it("initializes an empty Y.Doc from markdown and detects idempotent no-op updates", () => {
    const ydoc = new Y.Doc();
    const first = applyMarkdownToYDoc(
      ydoc,
      "# Q4 Board Summary\n\nRevenue reached $2.48M.\n",
      { origin: "local-disk" },
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.changed).toBe(true);
    expect(first.update.byteLength).toBeGreaterThan(0);
    expect(exportYDocToMarkdown(ydoc)).toContain("Q4 Board Summary");
    expect(exportYDocToMarkdown(ydoc)).toContain("Revenue reached $2.48M.");

    const second = applyMarkdownToYDoc(ydoc, exportYDocToMarkdown(ydoc), {
      origin: "local-disk",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.changed).toBe(false);
    expect(second.update.byteLength).toBe(0);
  });

  it("auto-merges concurrent offline edits to different paragraphs without manual conflict UI", () => {
    const base = new Y.Doc();
    applyMarkdownToYDoc(
      base,
      "# Operating Plan\n\nFirst paragraph original.\n\nSecond paragraph original.\n",
    );
    const baseState = Y.encodeStateAsUpdate(base);

    const offlineHuman = new Y.Doc();
    Y.applyUpdate(offlineHuman, baseState);
    const humanEdit = applyMarkdownToYDoc(
      offlineHuman,
      "# Operating Plan\n\nFirst paragraph updated by human offline.\n\nSecond paragraph original.\n",
      { origin: "human-offline" },
    );
    expect(humanEdit.ok).toBe(true);

    const localDisk = new Y.Doc();
    Y.applyUpdate(localDisk, baseState);
    const diskEdit = applyMarkdownToYDoc(
      localDisk,
      "# Operating Plan\n\nFirst paragraph original.\n\nSecond paragraph updated on disk.\n",
      { origin: "local-disk" },
    );
    expect(diskEdit.ok).toBe(true);

    const merged = mergeYjsUpdates([
      baseState,
      Y.encodeStateAsUpdate(offlineHuman),
      Y.encodeStateAsUpdate(localDisk),
    ]);
    expect(merged.markdown).toContain(
      "First paragraph updated by human offline.",
    );
    expect(merged.markdown).toContain("Second paragraph updated on disk.");
  });

  it("allows near-cap merges of two full replica states whose sum exceeds maxBytes while each input and merged output stay within cap", () => {
    const base = new Y.Doc();
    const sharedBody = `${"Shared section prose for near-cap CRDT merge. ".repeat(35)}`;
    applyMarkdownToYDoc(
      base,
      `# Near Cap\n\n${sharedBody}\n\nAlpha original.\n\nBeta original.\n`,
    );
    const baseState = Y.encodeStateAsUpdate(base);

    const repA = new Y.Doc();
    Y.applyUpdate(repA, baseState);
    applyMarkdownToYDoc(
      repA,
      `# Near Cap\n\n${sharedBody}\n\nAlpha edited A.\n\nBeta original.\n`,
    );
    const stateA = Y.encodeStateAsUpdate(repA);

    const repB = new Y.Doc();
    Y.applyUpdate(repB, baseState);
    applyMarkdownToYDoc(
      repB,
      `# Near Cap\n\n${sharedBody}\n\nAlpha original.\n\nBeta edited B.\n`,
    );
    const stateB = Y.encodeStateAsUpdate(repB);

    // Pick a cap above each individual state + merged result, yet strictly below stateA + stateB.
    const cap = Math.max(stateA.byteLength, stateB.byteLength) + 256;
    expect(stateA.byteLength + stateB.byteLength).toBeGreaterThan(cap);

    const merged = mergeYjsUpdates([stateA, stateB], { maxBytes: cap });
    expect(merged.state.byteLength).toBeLessThanOrEqual(cap);
    expect(merged.markdown).toContain("Alpha edited A.");
    expect(merged.markdown).toContain("Beta edited B.");
  });

  it("fails closed when a markdown edit exceeds maxBytes without mutating the live Y.Doc", () => {
    const ydoc = new Y.Doc();
    const init = applyMarkdownToYDoc(ydoc, "# Small Doc\n\nInitial text.\n");
    expect(init.ok).toBe(true);
    const beforeMd = exportYDocToMarkdown(ydoc);

    const hugeMd = `# Small Doc\n\n${"word ".repeat(2000)}\n`;
    const rejected = applyMarkdownToYDoc(ydoc, hugeMd, { maxBytes: 1024 });
    expect(rejected).toMatchObject({
      ok: false,
      code: "doc_too_large",
      limitBytes: 1024,
    });
    expect(exportYDocToMarkdown(ydoc)).toBe(beforeMd);
  });

  it("rejects oversized or malformed Yjs binary updates with typed LocalSafetyError", () => {
    const oversized = new Uint8Array(2048);
    expect(() => mergeYjsUpdates([oversized], { maxBytes: 1024 })).toThrow(
      LocalSafetyError,
    );
    try {
      mergeYjsUpdates([oversized], { maxBytes: 1024 });
    } catch (err) {
      expect((err as LocalSafetyError).reason).toBe("oversized");
    }

    const malformed = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x7f, 0x00]);
    expect(() => mergeYjsUpdates([malformed])).toThrow(LocalSafetyError);
    try {
      mergeYjsUpdates([malformed]);
    } catch (err) {
      expect((err as LocalSafetyError).reason).toBe("malformed_yjs");
    }
  });
});
