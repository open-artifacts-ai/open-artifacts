import {
  applyAcceptSuggestion,
  applyRejectSuggestion,
  dedupeIdenticalHashedMarks,
  docFragment,
  docToMarkdown,
  extractSuggestions,
  isDocUnreadableError,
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

/** Yjs keeps unresolved updates in V2 format outside its integrated structs. */
export function hasPendingDocUpdates(doc: Y.Doc): boolean {
  const nonempty = (update: Uint8Array): boolean => {
    if (update.byteLength === 0) return false;
    const decoded = Y.decodeUpdateV2(update);
    return decoded.structs.length > 0 || decoded.ds.clients.size > 0;
  };
  try {
    const { pendingStructs, pendingDs } = doc.store;
    return !!(
      (pendingStructs &&
        (pendingStructs.missing.size > 0 || nonempty(pendingStructs.update))) ||
      (pendingDs && nonempty(pendingDs))
    );
  } catch {
    // An unreadable pending payload is not a fully integrated document.
    return true;
  }
}

function notReady(): EditResult {
  return {
    ok: false,
    error: {
      code: "doc_not_ready",
      message:
        "The doc is still syncing. Wait for its pending updates before editing.",
    },
  };
}

export interface EditOptions {
  /** Cap on the doc's Yjs state, in bytes. Defaults to MAX_DOC_BYTES. */
  maxBytes?: number;
  /** Caller owns a disposable copy and discards it on any error. */
  disposable?: boolean;
  onPlanned?: (doc: ReturnType<typeof yXmlFragmentToDoc>) => void;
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
      /** ProseMirror positions in the updated doc spanning the changed region. */
      changedRange?: { from: number; to: number };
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
  if (hasPendingDocUpdates(ydoc)) return notReady();
  const limit = options.maxBytes ?? MAX_DOC_BYTES;
  const initial = options.disposable ? null : Y.encodeStateAsUpdate(ydoc);
  const fragment = docFragment(ydoc);
  let before: ReturnType<typeof yXmlFragmentToDoc>;
  try {
    before = yXmlFragmentToDoc(fragment);
  } catch (e) {
    if (isDocUnreadableError(e)) {
      return {
        ok: false,
        error: {
          code: "doc_unreadable",
          message: e.message,
          diagnostic: e.diagnostic,
        },
      };
    }
    throw e;
  }
  const planned = applyOpsToDoc(
    before,
    ops,
    options.suggest ? { suggest: options.suggest } : undefined,
  );
  if (!planned.ok) return planned;
  if (initial) {
    if (initial.byteLength > limit) return tooLarge(initial.byteLength, limit);
    // Measure a disposable candidate: attributes and marks count as storage too.
    const candidate = new Y.Doc();
    try {
      Y.applyUpdate(candidate, initial);
      candidate.clientID = ydoc.clientID;
      const candFrag = docFragment(candidate);
      dedupeIdenticalHashedMarks(candFrag);
      updateYFragment(candidate, candFrag, planned.doc, {
        mapping: new Map(),
        isOMark: new Map(),
      });
      if (hasPendingDocUpdates(candidate)) return notReady();
      const measured = Y.encodeStateAsUpdate(candidate).byteLength;
      if (measured > limit) return tooLarge(measured, limit);
    } finally {
      candidate.destroy();
    }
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
    // Reconcile identical bare+hashed mark duplicates (e.g. `code` +
    // `code--<hash>`) inside the write transaction before `updateYFragment`,
    // so y-prosemirror's `equalYTextPText` key-count check never skips writing
    // a new mark (such as `suggestionDelete`) onto the run (#6170).
    dedupeIdenticalHashedMarks(fragment);
    updateYFragment(ydoc, fragment, planned.doc, {
      mapping: new Map(),
      isOMark: new Map(),
    });
  }, options.origin);
  if (options.disposable) {
    if (hasPendingDocUpdates(ydoc)) return notReady();
    const measured = Y.encodeStateAsUpdate(ydoc).byteLength;
    if (measured > limit) return tooLarge(measured, limit);
  }
  options.onPlanned?.(planned.doc);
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
    ...(changedRange ? { changedRange } : {}),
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
    dedupeIdenticalHashedMarks(fragment);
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
    dedupeIdenticalHashedMarks(fragment);
    updateYFragment(ydoc, fragment, tr.doc, {
      mapping: new Map(),
      isOMark: new Map(),
    });
  }, origin);
  return true;
}
