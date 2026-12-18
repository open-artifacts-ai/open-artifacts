import {
  applyAcceptSuggestion,
  applyRejectSuggestion,
  docFragment,
  docToMarkdown,
  extractSuggestions,
  type SuggestionItem,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { Transform } from "prosemirror-transform";
import { updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import {
  applyOpsToDoc,
  type DocOpError,
  type OpImportChange,
  type SuggestOptions,
} from "./ops.ts";

/** Starting cap on a doc's stored Yjs state (design: about 2 MB). */
export const MAX_DOC_BYTES = 2 * 1024 * 1024;

export interface EditOptions {
  /** Cap on the doc's Yjs state, in bytes. Defaults to MAX_DOC_BYTES. */
  maxBytes?: number;
  /** Transaction origin, so the room can tell an agent's edit from others. */
  origin?: unknown;
  /** When set, apply operations as tracked suggestion marks (#4142). */
  suggest?: SuggestOptions;
}

export type EditResult =
  | {
      ok: true;
      applied: number;
      changes: OpImportChange[];
      /** Created suggestion IDs when `options.suggest` was set (#4142). */
      suggestionIds?: string[];
      /** Extracted suggestion items created by this call (#4142). */
      suggestions?: SuggestionItem[];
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
  if (size > limit) return tooLarge(size, limit);
  const fragment = docFragment(ydoc);
  const before = yXmlFragmentToDoc(fragment);
  const planned = applyOpsToDoc(
    before,
    ops,
    options.suggest ? { suggest: options.suggest } : undefined,
  );
  if (!planned.ok) return planned;
  // Growth estimate: one byte per added character or block token. Yjs adds
  // some bytes per item on top, so this errs low; the next call measures.
  const grown =
    size + Math.max(0, planned.doc.content.size - before.content.size);
  if (grown > limit) return tooLarge(grown, limit);
  ydoc.transact(() => {
    updateYFragment(ydoc, fragment, planned.doc, {
      mapping: new Map(),
      isOMark: new Map(),
    });
  }, options.origin);
  if (options.suggest && planned.suggestionIds) {
    const idSet = new Set(planned.suggestionIds);
    const authorId = options.suggest.authorId;
    const suggestions = extractSuggestions(planned.doc).filter(
      (s) => idSet.has(s.suggestionId) && s.authorId === authorId,
    );
    return {
      ok: true,
      applied: (ops as unknown[]).length,
      changes: planned.changes,
      suggestionIds: planned.suggestionIds,
      suggestions,
    };
  }
  return {
    ok: true,
    applied: (ops as unknown[]).length,
    changes: planned.changes,
  };
}

/** read_doc: the live doc as Markdown. */
export function readDoc(ydoc: Y.Doc): string {
  return docToMarkdown(yXmlFragmentToDoc(docFragment(ydoc)));
}

/**
 * Accept a tracked suggestion on a Y.Doc in ONE atomic Yjs transaction (#4142).
 * Returns true if any change was applied.
 */
export function acceptSuggestionOnYDoc(
  ydoc: Y.Doc,
  suggestionId: string,
  authorId?: string,
  origin?: unknown,
): boolean {
  const fragment = docFragment(ydoc);
  const tr = new Transform(yXmlFragmentToDoc(fragment));
  if (!applyAcceptSuggestion(tr, suggestionId, tr.doc.type.schema, authorId)) {
    return false;
  }
  ydoc.transact(() => {
    updateYFragment(ydoc, fragment, tr.doc, {
      mapping: new Map(),
      isOMark: new Map(),
    });
  }, origin);
  return true;
}

/**
 * Reject a tracked suggestion on a Y.Doc in ONE atomic Yjs transaction (#4142).
 * Returns true if any change was applied.
 */
export function rejectSuggestionOnYDoc(
  ydoc: Y.Doc,
  suggestionId: string,
  authorId?: string,
  origin?: unknown,
): boolean {
  const fragment = docFragment(ydoc);
  const tr = new Transform(yXmlFragmentToDoc(fragment));
  if (!applyRejectSuggestion(tr, suggestionId, tr.doc.type.schema, authorId)) {
    return false;
  }
  ydoc.transact(() => {
    updateYFragment(ydoc, fragment, tr.doc, {
      mapping: new Map(),
      isOMark: new Map(),
    });
  }, origin);
  return true;
}
