// Text frames the doc room (DocRoom) sends to every socket, besides the binary
// Yjs sync and awareness frames. Errors are { type: "error", code, message }.

/** Who made a version or restore. No user id: public viewers see frames. */
export type DocFrameActor = {
  kind: "person" | "agent";
  /** An agent's display name; null for a person. */
  name: string | null;
};

/** A version was saved (automatically, or named by someone). */
export type DocSavedFrame = {
  type: "saved";
  version: number;
  /** Set for a named save only. */
  name?: string;
  /** True for an automatic save (no name). */
  auto: boolean;
  by: DocFrameActor | null;
};

/** An earlier version was restored as a new version. */
export type DocRestoredFrame = {
  type: "restored";
  /** The version whose content was restored. */
  from: number;
  /** The new version the restore created. */
  version: number;
  by: DocFrameActor | null;
};

export type DocRoomTextFrame = DocSavedFrame | DocRestoredFrame;

/**
 * GET R.docState (#4270): the largest state vector, in bytes before base64url,
 * the `sv` query parameter takes. A caller whose state vector is larger leaves
 * `sv` out and reads the whole state.
 */
export const DOC_STATE_SV_MAX_BYTES = 8 * 1024;

/** GET R.docState (#4270): the response headers that describe the doc. */
export const DOC_STATE_HEADERS = {
  /** The artifact's current saved version (the state may hold newer edits). */
  version: "X-OA-Doc-Version",
  /** Bytes of Yjs state the room stores, counted against the cap. */
  bytes: "X-OA-Doc-Bytes",
  /** The cap on a doc's stored Yjs state, in bytes. */
  cap: "X-OA-Doc-Cap",
} as const;
