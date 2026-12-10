import { MAX_DOC_BYTES, readDoc } from "@oa/doc-ops";
import {
  docFragment,
  docToYXmlFragment,
  type ImportChange,
  markdownToDoc,
} from "@oa/doc-schema";
import { updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { LocalSafetyError } from "./safety.ts";

export interface ApplyMarkdownOptions {
  /** Cap on stored Yjs state in bytes (defaults to `MAX_DOC_BYTES`, 2 MB). */
  maxBytes?: number;
  /** Transaction origin tag for Yjs observers. */
  origin?: unknown;
}

export type ApplyMarkdownResult =
  | {
      ok: true;
      changed: boolean;
      update: Uint8Array;
      markdown: string;
      importChanges: ImportChange[];
    }
  | {
      ok: false;
      code: "doc_too_large";
      sizeBytes: number;
      limitBytes: number;
    };

/**
 * Exports a Y.Doc's ProseMirror fragment as canonical Markdown using `@oa/doc-ops`.
 */
export function exportYDocToMarkdown(ydoc: Y.Doc): string {
  return readDoc(ydoc);
}

/**
 * Applies a disk `.md` file's Markdown content onto a Y.Doc through a single Yjs
 * transaction (`updateYFragment`), touching only changed spans so concurrent offline
 * or remote collaborator edits merge automatically via CRDT.
 *
 * Validates size against `maxBytes` (default 2 MB) on a cloned scratch Y.Doc first so
 * an oversized write fails closed without mutating the live `ydoc`.
 */
export function applyMarkdownToYDoc(
  ydoc: Y.Doc,
  nextMarkdown: string,
  opts: ApplyMarkdownOptions = {},
): ApplyMarkdownResult {
  const limitBytes = opts.maxBytes ?? MAX_DOC_BYTES;
  const rawBytes = Buffer.byteLength(nextMarkdown, "utf8");
  if (rawBytes > limitBytes) {
    return {
      ok: false,
      code: "doc_too_large",
      sizeBytes: rawBytes,
      limitBytes,
    };
  }

  const currentBytes = Y.encodeStateAsUpdate(ydoc).byteLength;
  if (currentBytes > limitBytes) {
    return {
      ok: false,
      code: "doc_too_large",
      sizeBytes: currentBytes,
      limitBytes,
    };
  }

  const imported = markdownToDoc(nextMarkdown);
  const fragment = docFragment(ydoc);
  const beforeMd = readDoc(ydoc);

  // Check for idempotent no-op when fragment already matches imported doc.
  if (fragment.length > 0) {
    const checkDoc = new Y.Doc();
    try {
      docToYXmlFragment(imported.doc, docFragment(checkDoc));
      const canonicalNext = readDoc(checkDoc);
      if (canonicalNext === beforeMd) {
        return {
          ok: true,
          changed: false,
          update: new Uint8Array(0),
          markdown: beforeMd,
          importChanges: imported.changes,
        };
      }
    } finally {
      checkDoc.destroy();
    }
  }

  // Dry-run against a clone so oversized updates never mutate the live Y.Doc.
  const scratch = new Y.Doc();
  try {
    try {
      Y.applyUpdate(scratch, Y.encodeStateAsUpdate(ydoc));
    } catch (err) {
      throw new LocalSafetyError(
        "malformed_yjs",
        `Failed to clone Y.Doc state: ${err instanceof Error ? err.message : "malformed Yjs update"}`,
      );
    }
    const scratchFrag = docFragment(scratch);
    scratch.transact(() => {
      if (scratchFrag.length === 0) {
        docToYXmlFragment(imported.doc, scratchFrag);
      } else {
        updateYFragment(scratch, scratchFrag, imported.doc, {
          mapping: new Map(),
          isOMark: new Map(),
        });
      }
    }, opts.origin);
    const projectedBytes = Y.encodeStateAsUpdate(scratch).byteLength;
    if (projectedBytes > limitBytes) {
      return {
        ok: false,
        code: "doc_too_large",
        sizeBytes: projectedBytes,
        limitBytes,
      };
    }
  } finally {
    scratch.destroy();
  }

  const stateVectorBefore = Y.encodeStateVector(ydoc);
  ydoc.transact(() => {
    if (fragment.length === 0) {
      docToYXmlFragment(imported.doc, fragment);
    } else {
      updateYFragment(ydoc, fragment, imported.doc, {
        mapping: new Map(),
        isOMark: new Map(),
      });
    }
  }, opts.origin);

  const afterMd = readDoc(ydoc);
  const changed = afterMd !== beforeMd;
  const update = changed
    ? Y.encodeStateAsUpdate(ydoc, stateVectorBefore)
    : new Uint8Array(0);

  return {
    ok: true,
    changed,
    update,
    markdown: afterMd,
    importChanges: imported.changes,
  };
}

export interface MergeYjsUpdatesOptions {
  /** Cumulative and final Yjs binary size cap in bytes (defaults to `MAX_DOC_BYTES`, 2 MB). */
  maxBytes?: number;
}

/**
 * Merges an array of Yjs binary state updates into a converged Y.Doc state and Markdown.
 * Throws `LocalSafetyError("oversized")` if inputs or merged state exceed `maxBytes`,
 * or `LocalSafetyError("malformed_yjs")` if any update binary is corrupted.
 */
export function mergeYjsUpdates(
  updates: readonly Uint8Array[],
  opts: MergeYjsUpdatesOptions = {},
): {
  state: Uint8Array;
  markdown: string;
} {
  const limitBytes = opts.maxBytes ?? MAX_DOC_BYTES;
  let totalBytes = 0;
  for (const update of updates) {
    if (update.byteLength > limitBytes) {
      throw new LocalSafetyError(
        "oversized",
        `Yjs update (${update.byteLength} bytes) exceeds limit (${limitBytes} bytes)`,
      );
    }
    totalBytes += update.byteLength;
    if (totalBytes > limitBytes) {
      throw new LocalSafetyError(
        "oversized",
        `Cumulative Yjs updates (${totalBytes} bytes) exceed limit (${limitBytes} bytes)`,
      );
    }
  }

  const merged = new Y.Doc();
  try {
    for (const update of updates) {
      if (update.byteLength > 0) {
        try {
          Y.applyUpdate(merged, update);
        } catch (err) {
          throw new LocalSafetyError(
            "malformed_yjs",
            `Malformed Yjs update binary: ${err instanceof Error ? err.message : "invalid encoding"}`,
          );
        }
      }
    }
    const state = Y.encodeStateAsUpdate(merged);
    if (state.byteLength > limitBytes) {
      throw new LocalSafetyError(
        "oversized",
        `Merged Yjs state (${state.byteLength} bytes) exceeds limit (${limitBytes} bytes)`,
      );
    }
    return {
      state,
      markdown: readDoc(merged),
    };
  } finally {
    merged.destroy();
  }
}
