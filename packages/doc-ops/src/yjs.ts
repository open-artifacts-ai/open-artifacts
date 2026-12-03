import { docFragment, docToMarkdown, yXmlFragmentToDoc } from "@oa/doc-schema";
import { updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { applyOpsToDoc, type DocOpError, type OpImportChange } from "./ops.ts";

/** Starting cap on a doc's stored Yjs state (design: about 2 MB). */
export const MAX_DOC_BYTES = 2 * 1024 * 1024;

export interface EditOptions {
  /** Cap on the doc's Yjs state, in bytes. Defaults to MAX_DOC_BYTES. */
  maxBytes?: number;
  /** Transaction origin, so the room can tell an agent's edit from others. */
  origin?: unknown;
}

export type EditResult =
  | {
      ok: true;
      applied: number;
      changes: OpImportChange[];
      /** ProseMirror positions in the updated doc spanning the changed region. */
      changedRange?: { from: number; to: number };
    }
  | { ok: false; error: DocOpError };

function tooLarge(size: number, limit: number): EditResult {
  return {
    ok: false,
    error: {
      code: "doc_too_large",
      message: `The doc would be about ${size} bytes; the limit is ${limit}. Remove content, or start a new doc for the rest.`,
      limitBytes: limit,
      sizeBytes: size,
    },
  };
}

/**
 * Apply edit_doc operations to the live doc. Quotes are looked up against the
 * doc as it is now, so text a person changed since the agent read it gives
 * quote_not_found and the person's edit stands. Every operation applies in
 * one Yjs transaction, or none do. Only the changed parts of the Yjs doc are
 * touched, so concurrent edits elsewhere merge.
 */
export function applyDocOps(
  ydoc: Y.Doc,
  ops: unknown,
  options: EditOptions = {},
): EditResult {
  const limit = options.maxBytes ?? MAX_DOC_BYTES;
  const size = Y.encodeStateAsUpdate(ydoc).byteLength;
  const fragment = docFragment(ydoc);
  const before = yXmlFragmentToDoc(fragment);
  const planned = applyOpsToDoc(before, ops);
  if (!planned.ok) return planned;
  if (size > limit) return tooLarge(size, limit);
  // Measure a disposable candidate: attributes and marks count as storage too.
  const candidate = new Y.Doc();
  try {
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(ydoc));
    candidate.clientID = ydoc.clientID;
    updateYFragment(candidate, docFragment(candidate), planned.doc, {
      mapping: new Map(),
      isOMark: new Map(),
    });
    const measured = Y.encodeStateAsUpdate(candidate).byteLength;
    if (measured > limit) return tooLarge(measured, limit);
  } finally {
    candidate.destroy();
  }
  const diffStart = before.content.findDiffStart(planned.doc.content);
  const diffEnd = before.content.findDiffEnd(planned.doc.content);
  const changedRange =
    diffStart !== null && diffEnd !== null
      ? {
          from: Math.max(0, Math.min(diffStart, diffEnd.b)),
          to: Math.min(
            planned.doc.content.size,
            Math.max(diffStart, diffEnd.b),
          ),
        }
      : undefined;
  ydoc.transact(() => {
    updateYFragment(ydoc, fragment, planned.doc, {
      mapping: new Map(),
      isOMark: new Map(),
    });
  }, options.origin);
  return {
    ok: true,
    applied: (ops as unknown[]).length,
    changes: planned.changes,
    ...(changedRange ? { changedRange } : {}),
  };
}

/** read_doc: the live doc as Markdown. */
export function readDoc(ydoc: Y.Doc): string {
  return docToMarkdown(yXmlFragmentToDoc(docFragment(ydoc)));
}
