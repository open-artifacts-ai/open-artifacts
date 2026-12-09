import type { Format } from "@oa/shared";

// Mock mode only. The "Landing page" mock is not stored as format "doc", so
// ?mock=doc (and ?mock=doc-readonly / ?mock=doc-commenter / ?mock=doc-viewer)
// names its id here instead.
let mockDocId: string | null = null;
let mockReadOnly = false;
let mockCommenter = false;
let mockNoComment = false;

export function setMockDoc(
  id: string | null,
  readOnly = false,
  opts: { commenter?: boolean; noComment?: boolean } = {},
) {
  mockDocId = id;
  mockReadOnly = readOnly;
  mockCommenter = opts.commenter === true;
  mockNoComment = opts.noComment === true;
}

/** The mock forces a read-only viewer (?mock=doc-readonly / doc-commenter / doc-viewer). */
export const mockDocReadOnly = () => mockReadOnly;
/** The mock forces a Commenter role (?mock=doc-commenter). */
export const mockDocCommenter = () => mockCommenter;
/** The mock forces a viewer with no comment privilege (?mock=doc-viewer). */
export const mockDocNoComment = () => mockNoComment;

/** Is this artifact a collaborative doc (format "doc", #2089)? */
export function isDocArtifact(a: { id: string; format: Format }): boolean {
  return a.format === "doc" || a.id === mockDocId;
}
