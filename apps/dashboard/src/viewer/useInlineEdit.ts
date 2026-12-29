import {
  type BridgeInlineEditPatch,
  INLINE_EDIT_LIMITS,
  type InlineEditClientMessage,
  type InlineEditEditorPresence,
  type InlineEditLiveLeaf,
  type InlineEditLocator,
  type InlineEditMarkdownBlockKind,
  type InlineEditPatch,
  type InlineEditRemoteFocusEntry,
  type InlineEditResult,
  InlineEditResultSchema,
  InlineEditServerMessageSchema,
  inlineEditRoomLeafKey,
  R,
} from "@oa/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiClientError, api } from "../api/client";
import type { createBridge } from "./bridge";
import { newNonce } from "./frame";

type Bridge = ReturnType<typeof createBridge>;

/** Pause before silently auto-saving coalesced inline patches (Q1). */
export const INLINE_EDIT_DEBOUNCE_MS = 650;
/** Max wait for the iframe to acknowledge `inlineEdit.flush` on Done. */
const FLUSH_ACK_TIMEOUT_MS = 1_500;
/** Max wait for the WebSocket room to acknowledge `flush` on Done. */
const WS_FLUSH_TIMEOUT_MS = 3_000;
/** Max duration a WS room autosave guard stays held before auto-releasing (#4202). */
export const WS_AUTOSAVE_GUARD_TIMEOUT_MS = 15_000;
const WS_PING_INTERVAL_MS = 25_000;
const WS_RECONNECT_BASE_MS = 1_000;
const WS_RECONNECT_MAX_MS = 15_000;
const utf8Encoder = new TextEncoder();

function patchTextBytes(beforeText: string, afterText: string): number {
  return (
    utf8Encoder.encode(beforeText).byteLength +
    utf8Encoder.encode(afterText).byteLength
  );
}

function inlineEditWsUrl(path: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${path}`;
}

function remoteFocusOf(
  editors: readonly InlineEditEditorPresence[],
  selfEditorKey: string | null,
): InlineEditRemoteFocusEntry[] {
  const out: InlineEditRemoteFocusEntry[] = [];
  for (const ed of editors) {
    if (ed.editorKey === selfEditorKey || !ed.focusedLeafId) continue;
    out.push({
      editorKey: ed.editorKey,
      displayName: ed.displayName,
      color: ed.color,
      leafId: ed.focusedLeafId,
      ...(ed.focusedLocator !== undefined
        ? { locator: ed.focusedLocator }
        : {}),
    });
  }
  return out;
}

export type InlineEditError =
  | { kind: "error"; message: string }
  | { kind: "conflict"; message: string; currentVersion?: number };

/** Deterministic key for coalescing consecutive edits to the same leaf locator. */
export function locatorKey(
  locator: InlineEditLocator,
  leafId?: string,
): string {
  if (leafId !== undefined && leafId.length > 0) {
    return `leaf:${leafId}`;
  }
  switch (locator.kind) {
    case "oa_id":
      return `oa_id:${locator.oaId}:${locator.occurrence ?? ""}`;
    case "element_path":
      return `element_path:${locator.path}:${locator.occurrence ?? ""}`;
    case "markdown_block":
      return `markdown_block:${locator.line ?? ""}:${locator.blockKind ?? ""}:${locator.occurrence ?? ""}`;
  }
}

function isWholeElementHtmlLocator(locator: InlineEditLocator): boolean {
  return (
    (locator.kind === "oa_id" || locator.kind === "element_path") &&
    locator.occurrence === undefined
  );
}

function isSingleLeafMarkdownLocator(
  locator: InlineEditLocator,
): locator is Extract<InlineEditLocator, { kind: "markdown_block" }> {
  return (
    locator.kind === "markdown_block" &&
    locator.line !== undefined &&
    Boolean(locator.blockKind) &&
    locator.blockKind !== "table_cell"
  );
}

function singleLeafMarkdownKey(
  locator: Extract<InlineEditLocator, { kind: "markdown_block" }>,
): string {
  return `markdown_block:${locator.line}:${locator.blockKind ?? ""}`;
}

function findLatestByBaseKey(
  target: ReadonlyMap<string, BridgeInlineEditPatch>,
  baseKey: string,
): { key: string; entry: BridgeInlineEditPatch } | undefined {
  const seqPrefix = `${baseKey}:seq:`;
  let found: { key: string; entry: BridgeInlineEditPatch } | undefined;
  for (const [k, v] of target) {
    if (k === baseKey || k.startsWith(seqPrefix)) {
      found = { key: k, entry: v };
    }
  }
  return found;
}

function findChainingEntry(
  target: ReadonlyMap<string, BridgeInlineEditPatch>,
  baseKey: string,
  beforeText: string,
): { key: string; entry: BridgeInlineEditPatch } | undefined {
  const anonPrefix = `${baseKey}:anon:`;
  const seqPrefix = `${baseKey}:seq:`;
  let found: { key: string; entry: BridgeInlineEditPatch } | undefined;
  for (const [k, v] of target) {
    if (
      (k === baseKey || k.startsWith(anonPrefix) || k.startsWith(seqPrefix)) &&
      v.afterText === beforeText
    ) {
      found = { key: k, entry: v };
    }
  }
  return found;
}

function nextAnonKey(
  target: ReadonlyMap<string, BridgeInlineEditPatch>,
  baseKey: string,
): string {
  const prefix = `${baseKey}:anon:`;
  let suffix = 0;
  let candidate = `${prefix}${suffix}`;
  while (target.has(candidate)) {
    suffix++;
    candidate = `${prefix}${suffix}`;
  }
  return candidate;
}

function nextSeqKey(
  target: ReadonlyMap<string, BridgeInlineEditPatch>,
  baseKey: string,
): string {
  const prefix = `${baseKey}:seq:`;
  let suffix = 1;
  let candidate = `${prefix}${suffix}`;
  while (target.has(candidate)) {
    suffix++;
    candidate = `${prefix}${suffix}`;
  }
  return candidate;
}

function nextSplitPrefixKey(
  target: ReadonlyMap<string, BridgeInlineEditPatch>,
  baseKey: string,
): string {
  const prefix = `${baseKey}:split:`;
  let suffix = 1;
  let candidate = `${prefix}${suffix}`;
  while (target.has(candidate)) {
    suffix++;
    candidate = `${prefix}${suffix}`;
  }
  return candidate;
}

function clearMarkdownOccurrence(
  locator: InlineEditLocator,
): InlineEditLocator {
  if (locator.kind !== "markdown_block" || locator.occurrence === undefined) {
    return locator;
  }
  return {
    kind: "markdown_block",
    ...(locator.line !== undefined ? { line: locator.line } : {}),
    ...(locator.blockKind !== undefined
      ? { blockKind: locator.blockKind }
      : {}),
  };
}

function extractMarkdownBlockLeafText(
  lineText: string,
  blockKind?: InlineEditMarkdownBlockKind,
): string | null {
  switch (blockKind) {
    case "heading": {
      const m = /^[ \t]{0,3}#{1,6}(?:[ \t]+|$)/.exec(lineText);
      return m ? lineText.slice(m[0].length) : null;
    }
    case "blockquote": {
      const m = /^[ \t]*(?:>[ \t]?)+/.exec(lineText);
      return m ? lineText.slice(m[0].length) : null;
    }
    case "list_item": {
      const m = /^[ \t]*(?:[-*+]|[0-9]{1,9}[.)])[ \t]+/.exec(lineText);
      return m ? lineText.slice(m[0].length) : null;
    }
    case "paragraph":
      return lineText;
    case "table_cell":
      return null;
    case undefined: {
      if (lineText.includes("|")) return null;
      const m =
        /^[ \t]{0,3}#{1,6}(?:[ \t]+|$)|^[ \t]*(?:>[ \t]?)+|^[ \t]*(?:[-*+]|[0-9]{1,9}[.)])[ \t]+/.exec(
          lineText,
        );
      return m ? lineText.slice(m[0].length) : lineText;
    }
  }
}

export function actualTextMatchesRevertTarget(
  actualText: string,
  target: string,
  locator: InlineEditLocator,
): boolean {
  if (locator.kind !== "markdown_block") {
    return actualText === target;
  }
  const leafText = extractMarkdownBlockLeafText(actualText, locator.blockKind);
  if (leafText === null) return false;
  if (leafText === target) return true;
  if (
    locator.blockKind === "heading" ||
    (locator.blockKind === undefined &&
      /^[ \t]{0,3}#{1,6}(?:[ \t]+|$)/.test(actualText))
  ) {
    return leafText.replace(/[ \t]+#+[ \t]*$/, "") === target;
  }
  return false;
}

function splitOversizedPatch(
  patch: BridgeInlineEditPatch,
  opts?: { clearStep1Occurrence?: boolean },
): BridgeInlineEditPatch[] {
  if (
    patchTextBytes(patch.beforeText, patch.afterText) <=
    INLINE_EDIT_LIMITS.maxRequestTextBytes
  ) {
    return [patch];
  }
  let intermediate = "";
  if (patch.locator.kind === "markdown_block") {
    do {
      intermediate = `oaie${newNonce().slice(0, 8)}`;
    } while (
      patch.beforeText.includes(intermediate) ||
      patch.afterText.includes(intermediate)
    );
  }
  const step1Locator: InlineEditLocator = opts?.clearStep1Occurrence
    ? clearMarkdownOccurrence(patch.locator)
    : patch.locator;
  const step2Locator: InlineEditLocator = clearMarkdownOccurrence(
    patch.locator,
  );
  return [
    {
      ...(patch.leafId ? { leafId: patch.leafId } : {}),
      locator: step1Locator,
      beforeText: patch.beforeText,
      afterText: intermediate,
    },
    {
      ...(patch.leafId ? { leafId: patch.leafId } : {}),
      locator: step2Locator,
      beforeText: intermediate,
      afterText: patch.afterText,
    },
  ];
}

function replaceWithSplitInMap(
  map: Map<string, BridgeInlineEditPatch>,
  targetKey: string,
  prefixKey: string,
  step1: BridgeInlineEditPatch,
  step2: BridgeInlineEditPatch,
): void {
  const entries = Array.from(map.entries());
  map.clear();
  for (const [k, v] of entries) {
    if (k === targetKey) {
      map.set(prefixKey, step1);
      map.set(targetKey, step2);
    } else {
      map.set(k, v);
    }
  }
}

function findSplitTailForPrefix(
  splitPrefixByTail: ReadonlyMap<string, string>,
  prefixKey: string,
): string | undefined {
  for (const [tailKey, pKey] of splitPrefixByTail) {
    if (pKey === prefixKey) return tailKey;
  }
  return undefined;
}

function rebasePendingEntryInMaps(
  pending: Map<string, BridgeInlineEditPatch>,
  splitPrefixByTail: Map<string, string>,
  rebasedRevertTargets: Map<string, string>,
  key: string,
  persistedText: string,
): void {
  const cur = pending.get(key);
  if (!cur) return;
  const existingPrefixKey = splitPrefixByTail.get(key);
  let baseLocator = cur.locator;
  let originalBeforeText = cur.beforeText;
  if (existingPrefixKey) {
    const existingPrefix = pending.get(existingPrefixKey);
    if (existingPrefix) {
      baseLocator = existingPrefix.locator;
      originalBeforeText = existingPrefix.beforeText;
      pending.delete(existingPrefixKey);
    }
    splitPrefixByTail.delete(key);
  }
  rebasedRevertTargets.delete(key);
  const changedBeforeText = persistedText !== originalBeforeText;
  const rebasedLocator = changedBeforeText
    ? clearMarkdownOccurrence(baseLocator)
    : baseLocator;
  const rebased: BridgeInlineEditPatch = {
    ...cur,
    locator: rebasedLocator,
    beforeText: persistedText,
  };
  const parts = splitOversizedPatch(rebased, {
    clearStep1Occurrence: changedBeforeText,
  });
  if (parts.length === 2 && parts[0] && parts[1]) {
    const prefixKey = nextSplitPrefixKey(pending, key);
    replaceWithSplitInMap(pending, key, prefixKey, parts[0], parts[1]);
    splitPrefixByTail.set(key, prefixKey);
  } else {
    pending.set(key, rebased);
  }
}

function findRestoredPatchKey(
  pending: ReadonlyMap<string, BridgeInlineEditPatch>,
  patch: BridgeInlineEditPatch,
): string | undefined {
  const targetRoomKey = inlineEditRoomLeafKey(patch.locator, patch.leafId);
  for (const [k, v] of pending) {
    if (
      v.beforeText === patch.beforeText &&
      v.afterText === patch.afterText &&
      inlineEditRoomLeafKey(v.locator, v.leafId) === targetRoomKey
    ) {
      return k;
    }
  }
  return undefined;
}

function findExistingTailKey(
  target: ReadonlyMap<string, BridgeInlineEditPatch>,
  patch: BridgeInlineEditPatch,
): string | undefined {
  const key = locatorKey(patch.locator, patch.leafId);
  if (patch.leafId && patch.leafId.length > 0) {
    return findLatestByBaseKey(target, key)?.key;
  }
  if (
    isWholeElementHtmlLocator(patch.locator) ||
    isSingleLeafMarkdownLocator(patch.locator)
  ) {
    const baseKey =
      patch.locator.kind === "markdown_block"
        ? singleLeafMarkdownKey(patch.locator)
        : key;
    return findChainingEntry(target, baseKey, patch.beforeText)?.key;
  }
  return undefined;
}

/**
 * Coalesces incoming leaf patches into an existing pending map:
 * - Preserves the original `beforeText` anchored to the last confirmed version.
 * - Updates `afterText` to the latest edit.
 * - Drops no-op entries where `afterText === beforeText` unless `preserveNoOp` is set
 *   (used while an earlier WS edit for this leaf is still unacked / may be flushing).
 * - If coalescing `prev.beforeText` + `next.afterText` would exceed the 128 KiB
 *   single-request text limit (e.g. 72 KiB -> 1 char -> 72 KiB), keeps the earlier
 *   entry and appends `next` as a sequential queue entry so HTTP fallback flushes
 *   each step sequentially within 128 KiB.
 * - Coalesces when both patches share the same explicit `leafId`, OR when a
 *   whole-element HTML locator (`oa_id` / `element_path` without `occurrence`)
 *   or explicit single-leaf Markdown block (`markdown_block` with `line`,
 *   defined `blockKind`, and `blockKind !== "table_cell"`) chains cleanly
 *   (`prev.afterText === next.beforeText`).
 *   NEVER collides or coalesces distinct `table_cell` or omitted-`blockKind`
 *   patches when `leafId` is absent (including same-row cells that both carry
 *   `occurrence: 0` for different `beforeText`).
 */
function coalesceSingleInlinePatch(
  target: Map<string, BridgeInlineEditPatch>,
  patch: BridgeInlineEditPatch,
  opts?: { preserveNoOp?: boolean },
): string {
  let key = locatorKey(patch.locator, patch.leafId);
  let seqBaseKey = key;
  let existing: BridgeInlineEditPatch | undefined;
  if (patch.leafId && patch.leafId.length > 0) {
    const latest = findLatestByBaseKey(target, key);
    if (latest) {
      key = latest.key;
      existing = latest.entry;
    }
  } else if (
    isWholeElementHtmlLocator(patch.locator) ||
    isSingleLeafMarkdownLocator(patch.locator)
  ) {
    const baseKey =
      patch.locator.kind === "markdown_block"
        ? singleLeafMarkdownKey(patch.locator)
        : key;
    seqBaseKey = baseKey;
    const chained = findChainingEntry(target, baseKey, patch.beforeText);
    if (chained) {
      key = chained.key;
      existing = chained.entry;
    } else if (!target.has(baseKey)) {
      key = baseKey;
    } else {
      key = nextAnonKey(target, baseKey);
    }
  } else {
    key = nextAnonKey(target, key);
  }
  const beforeText = existing ? existing.beforeText : patch.beforeText;
  if (
    existing &&
    patch.afterText !== beforeText &&
    patchTextBytes(beforeText, patch.afterText) >
      INLINE_EDIT_LIMITS.maxRequestTextBytes
  ) {
    // Keep earlier step and queue this edit sequentially so each HTTP request
    // stays within the 128 KiB single-request byte budget.
    const seqKey = nextSeqKey(target, seqBaseKey);
    const leafId = existing.leafId ?? patch.leafId;
    target.set(seqKey, {
      ...(leafId ? { leafId } : {}),
      locator: patch.locator,
      beforeText: patch.beforeText,
      afterText: patch.afterText,
    });
    return seqKey;
  }
  if (patch.afterText === beforeText && !opts?.preserveNoOp) {
    target.delete(key);
  } else {
    const leafId = existing?.leafId ?? patch.leafId;
    target.set(key, {
      ...(leafId ? { leafId } : {}),
      locator: existing ? existing.locator : patch.locator,
      beforeText,
      afterText: patch.afterText,
    });
  }
  return key;
}

export function coalesceInlinePatches(
  target: Map<string, BridgeInlineEditPatch>,
  incoming: readonly BridgeInlineEditPatch[],
): void {
  for (const patch of incoming) {
    coalesceSingleInlinePatch(target, patch);
  }
}

function mergeFailedBatchFront(
  failedBatch: readonly BridgeInlineEditPatch[],
  newerPending: Map<string, BridgeInlineEditPatch>,
): Map<string, BridgeInlineEditPatch> {
  const merged = new Map<string, BridgeInlineEditPatch>();
  coalesceInlinePatches(merged, failedBatch);
  coalesceInlinePatches(merged, Array.from(newerPending.values()));
  return merged;
}

function conflictCurrentVersion(err: ApiClientError): number | undefined {
  if (!err.details || typeof err.details !== "object") return undefined;
  const v = (err.details as { currentVersion?: unknown }).currentVersion;
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined;
}

export interface UseInlineEditOptions {
  artifactId: string;
  /** Baseline version currently displayed in the viewer. */
  version: number;
  /** Current latest version known on the artifact summary / live feed. */
  currentVersion: number;
  /** Whether inline editing is eligible (flag ON + Owner/Editor + HTML/Markdown + not gone/sealed). */
  eligible: boolean;
  /** Whether the viewer is currently on the latest version (required to enter edit mode). Defaults to true. */
  viewingLatest?: boolean;
  /** Accessor for the live iframe bridge. */
  getBridge: () => Bridge | null;
  /** Invoked silently on 200 save (never shows a toast). */
  onSaved?: (result: InlineEditResult) => void;
  /** Invoked synchronously before a save/flush starts; returns an idempotent disposer invoked on settle (#4202). */
  onSaveStart?: () => () => void;
  /** Invoked when the user chooses "Reload latest" from a version conflict banner. */
  onReloadLatest?: (targetVersion?: number) => void;
  /** Invoked when the live room closes with 4403 (access revoked) so callers do not auto-re-enter. */
  onRevoked?: () => void;
  /** Override debounce interval in unit tests. */
  debounceMs?: number;
  /** Override frame flush ack timeout in unit tests. */
  flushAckTimeoutMs?: number;
  /** Optional custom WebSocket factory (used in unit tests). */
  createWebSocket?: (url: string) => WebSocket;
}

export interface InlineEditController {
  active: boolean;
  flushing: boolean;
  /** True while an inline auto-save request or Done flush is in flight (#4202). */
  saving: boolean;
  /** Typed text is not saved yet: a reload now would lose it (#5685). */
  unsaved: boolean;
  error: InlineEditError | null;
  /** Highest version saved by this active/completed edit session, if any. */
  sessionVersion: number | null;
  /** Number of editable leaves reported by the iframe. */
  editableCount: number;
  /** Connected live editors in the room (#4143 Slice 3). */
  editors: InlineEditEditorPresence[];
  /** This client's editorKey in the room, or null when offline / HTTP-only fallback. */
  selfEditorKey: string | null;
  /** Whether the real-time multi-editor WebSocket room is currently connected. */
  liveConnected: boolean;
  enter: () => void;
  done: () => Promise<boolean>;
  /** Flushes dirty inline edits if any exist, then exits direct inline mode so Edit Source can open immediately (even if the iframe runtime failed to boot). */
  exitForSource: () => Promise<boolean>;
  /** Flushes the iframe's active editable leaf immediately without exiting inline-edit mode (used on slide switch). */
  flushFrameOnly: () => void;
  /** Flushes iframe + pending WS/HTTP saves without exiting inline-edit mode. */
  flushAndSave: () => Promise<boolean>;
  /** Re-anchors expectedVersion after a same-tab companion save (e.g. Slides speaker notes) to avoid false 409 conflict banners. */
  syncAfterSameTabSave: (nextVersion: number) => void;
  toggle: () => void;
  retry: () => Promise<void>;
  keepMine: () => Promise<void>;
  reloadLatest: () => void;
  /** Bridge hook: call when iframe emits `inlineEdit.patch`. */
  onFramePatches: (patches: BridgeInlineEditPatch[]) => void;
  /** Bridge hook: call when iframe emits `inlineEdit.state`. */
  onFrameState: (active: boolean, editableCount: number) => void;
  /** Bridge hook: call when iframe emits `inlineEdit.flushed`. */
  onFrameFlushed: (requestId: string, hasError?: boolean) => void;
  /** Bridge hook: call when iframe emits `inlineEdit.error`. */
  onFrameError: (code: string, message: string, leafId?: string) => void;
  /** Bridge hook: call when iframe emits `inlineEdit.errorCleared`. */
  onFrameErrorCleared: (leafId: string) => void;
  /** Bridge hook: call when iframe emits `inlineEdit.dirty` (zero-debounce edit signal). */
  onFrameDirty: (dirty: boolean) => void;
  /** Bridge hook: call when iframe emits `inlineEdit.focus` (#4143 Slice 3). */
  onFrameFocus: (
    leafId: string | null,
    locator?: InlineEditLocator | null,
  ) => void;
  /** Resync edit mode after iframe `hello`. */
  resyncFrame: () => void;
}

export function useInlineEdit({
  artifactId,
  version,
  currentVersion,
  eligible,
  viewingLatest = true,
  getBridge,
  onSaved,
  onSaveStart,
  onReloadLatest,
  onRevoked,
  debounceMs = INLINE_EDIT_DEBOUNCE_MS,
  flushAckTimeoutMs = FLUSH_ACK_TIMEOUT_MS,
  createWebSocket,
}: UseInlineEditOptions): InlineEditController {
  const [active, setActive] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  const [error, setError] = useState<InlineEditError | null>(null);
  const [sessionVersion, setSessionVersion] = useState<number | null>(null);
  const [editableCount, setEditableCount] = useState(0);
  const [editors, setEditors] = useState<InlineEditEditorPresence[]>([]);
  const [selfEditorKey, setSelfEditorKey] = useState<string | null>(null);
  const [liveConnected, setLiveConnected] = useState(false);
  const [wsGeneration, setWsGeneration] = useState(0);

  const activeRef = useRef(active);
  activeRef.current = active;
  const eligibleRef = useRef(eligible);
  eligibleRef.current = eligible;
  const viewingLatestRef = useRef(viewingLatest);
  viewingLatestRef.current = viewingLatest;
  const errorRef = useRef(error);
  errorRef.current = error;
  const errorSourceRef = useRef<
    "api" | "flush_timeout" | "frame" | "conflict" | null
  >(null);
  const sessionVersionRef = useRef<number | null>(sessionVersion);
  sessionVersionRef.current = sessionVersion;
  const editedInCurrentSessionRef = useRef(false);
  const frameDirtyRef = useRef(false);
  const frameEventSeqRef = useRef(0);
  const frameLeafErrorsRef = useRef<
    Map<string, { message: string; seq: number }>
  >(new Map());
  const pendingLeafSeqRef = useRef<Map<string, number>>(new Map());
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onSaveStartRef = useRef(onSaveStart);
  onSaveStartRef.current = onSaveStart;
  const onReloadLatestRef = useRef(onReloadLatest);
  onReloadLatestRef.current = onReloadLatest;
  const onRevokedRef = useRef(onRevoked);
  onRevokedRef.current = onRevoked;
  const activeSaveCountRef = useRef(0);
  const activeSaveDisposersRef = useRef(new Set<() => void>());
  const getBridgeRef = useRef(getBridge);
  getBridgeRef.current = getBridge;

  const sessionIdRef = useRef<string | null>(null);
  const expectedVersionRef = useRef<number>(Math.max(version, currentVersion));
  const pendingRef = useRef<Map<string, BridgeInlineEditPatch>>(new Map());
  /** Per-pending-key history of WS-sent `{ seq, afterText, locator }` for partial-ack reconciliation. */
  const pendingWsHistoryRef = useRef<
    Map<
      string,
      Array<{ seq: number; afterText: string; locator: InlineEditLocator }>
    >
  >(new Map());
  /** Maps a split tail pending key -> its synthetic split prefix key (created for >128 KiB rebases). */
  const splitPrefixByTailRef = useRef<Map<string, string>>(new Map());
  /** Tracks final target text for pending entries rebased from an unacked WS revert (`A -> B -> A`). */
  const rebasedRevertTargetsRef = useRef<Map<string, string>>(new Map());
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const flushWaitersRef = useRef<
    Map<string, (acked: boolean, hasError: boolean) => void>
  >(new Map());
  const wsRef = useRef<WebSocket | null>(null);
  const wsReadyRef = useRef(false);
  const wsEverConnectedRef = useRef(false);
  const wsReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const wsPingTimerRef = useRef<ReturnType<typeof setInterval> | undefined>(
    undefined,
  );
  const wsReconnectAttemptRef = useRef(0);
  const wsFlushWaitersRef = useRef<
    Map<
      string,
      (res: { ok: boolean; version?: number; error?: string }) => void
    >
  >(new Map());
  const clientSeqRef = useRef(0);
  const editorsRef = useRef<InlineEditEditorPresence[]>([]);
  const selfEditorKeyRef = useRef<string | null>(null);
  const liveLeavesRef = useRef<InlineEditLiveLeaf[]>([]);
  const localFocusRef = useRef<{
    leafId: string | null;
    locator: InlineEditLocator | null;
  }>({ leafId: null, locator: null });
  const createWebSocketRef = useRef(createWebSocket);
  createWebSocketRef.current = createWebSocket;
  const unmountedRef = useRef(false);

  /**
   * #5685: typed text that is not saved yet, as state. It reads refs: every
   * render calls it, and so must any change to them that renders nothing.
   */
  const syncUnsaved = useCallback(() => {
    if (unmountedRef.current) return;
    setUnsaved(
      activeRef.current &&
        (frameDirtyRef.current ||
          pendingRef.current.size > 0 ||
          frameLeafErrorsRef.current.size > 0 ||
          errorRef.current !== null),
    );
  }, []);
  useEffect(syncUnsaved);

  const startInlineSave = useCallback(() => {
    activeSaveCountRef.current += 1;
    if (!unmountedRef.current) setSaving(true);
    const endExternal = onSaveStartRef.current?.();
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      activeSaveDisposersRef.current.delete(end);
      activeSaveCountRef.current = Math.max(0, activeSaveCountRef.current - 1);
      if (activeSaveCountRef.current === 0 && !unmountedRef.current) {
        setSaving(false);
      }
      endExternal?.();
    };
    activeSaveDisposersRef.current.add(end);
    return end;
  }, []);

  const wsAutosaveGuardRef = useRef<(() => void) | null>(null);
  const wsAutosaveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const releaseWsAutosaveGuard = useCallback(() => {
    clearTimeout(wsAutosaveTimerRef.current);
    wsAutosaveTimerRef.current = undefined;
    const end = wsAutosaveGuardRef.current;
    wsAutosaveGuardRef.current = null;
    end?.();
  }, []);

  const acquireWsAutosaveGuard = useCallback(() => {
    const prev = wsAutosaveGuardRef.current;
    wsAutosaveGuardRef.current = startInlineSave();
    prev?.();
    clearTimeout(wsAutosaveTimerRef.current);
    wsAutosaveTimerRef.current = setTimeout(() => {
      releaseWsAutosaveGuard();
    }, WS_AUTOSAVE_GUARD_TIMEOUT_MS);
  }, [startInlineSave, releaseWsAutosaveGuard]);

  const sendWsMessage = useCallback((msg: InlineEditClientMessage): boolean => {
    const ws = wsRef.current;
    if (ws?.readyState !== 1 /* WebSocket.OPEN */) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }, []);

  const syncRemoteFocusToFrame = useCallback(
    (
      nextEditors: readonly InlineEditEditorPresence[],
      selfKey: string | null,
    ) => {
      getBridgeRef
        .current()
        ?.setInlineEditRemoteFocus?.(remoteFocusOf(nextEditors, selfKey));
    },
    [],
  );

  const teardownWs = useCallback(() => {
    releaseWsAutosaveGuard();
    clearTimeout(wsReconnectTimerRef.current);
    wsReconnectTimerRef.current = undefined;
    clearInterval(wsPingTimerRef.current);
    wsPingTimerRef.current = undefined;
    wsReadyRef.current = false;
    wsEverConnectedRef.current = false;
    wsReconnectAttemptRef.current = 0;
    const prev = wsRef.current;
    wsRef.current = null;
    if (prev) {
      prev.onopen = null;
      prev.onmessage = null;
      prev.onerror = null;
      prev.onclose = null;
      try {
        prev.close(1000, "done");
      } catch {
        // ignore
      }
    }
    for (const resolve of wsFlushWaitersRef.current.values()) {
      resolve({ ok: false });
    }
    wsFlushWaitersRef.current.clear();
    const hadPresence =
      editorsRef.current.length > 0 || selfEditorKeyRef.current !== null;
    editorsRef.current = [];
    selfEditorKeyRef.current = null;
    liveLeavesRef.current = [];
    if (!unmountedRef.current && hadPresence) {
      setEditors([]);
      setSelfEditorKey(null);
      setLiveConnected(false);
    }
    getBridgeRef.current()?.setInlineEditRemoteFocus?.([]);
  }, [releaseWsAutosaveGuard]);

  const setErrorSync = useCallback(
    (
      next: InlineEditError | null,
      source: "api" | "flush_timeout" | "frame" | "conflict" | null = null,
    ) => {
      errorRef.current = next;
      errorSourceRef.current = next ? source : null;
      setError(next);
    },
    [],
  );

  // Keep expectedVersion synced when idle; if a newer remote version arrives
  // while actively editing, preserve local edits and surface the conflict banner
  // (only auto-advancing silently when there are zero local edits/dirty state).
  useEffect(() => {
    const remoteVersion = Math.max(version, currentVersion);
    if (!activeRef.current) {
      expectedVersionRef.current = remoteVersion;
      return;
    }
    if (remoteVersion > expectedVersionRef.current) {
      const hasLocalEdits =
        frameDirtyRef.current ||
        pendingRef.current.size > 0 ||
        inFlightRef.current !== null ||
        editedInCurrentSessionRef.current ||
        frameLeafErrorsRef.current.size > 0 ||
        errorRef.current !== null;
      if (hasLocalEdits) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
        setErrorSync(
          {
            kind: "conflict",
            currentVersion: remoteVersion,
            message: `Version v${remoteVersion} was published while you were editing. Your local edits are safe.`,
          },
          "conflict",
        );
      } else {
        expectedVersionRef.current = remoteVersion;
      }
    }
  }, [version, currentVersion, setErrorSync]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearTimeout(debounceTimerRef.current);
      teardownWs();
      for (const resolve of flushWaitersRef.current.values()) {
        resolve(false, false);
      }
      flushWaitersRef.current.clear();
      for (const endSave of Array.from(activeSaveDisposersRef.current)) {
        endSave();
      }
    };
  }, [teardownWs]);

  // Fail closed: if hard eligibility turns off (flag off, gone, access revoked), exit cleanly.
  useEffect(() => {
    if (!eligible && activeRef.current) {
      clearTimeout(debounceTimerRef.current);
      teardownWs();
      for (const resolve of flushWaitersRef.current.values()) {
        resolve(false, false);
      }
      flushWaitersRef.current.clear();
      pendingRef.current.clear();
      pendingWsHistoryRef.current.clear();
      splitPrefixByTailRef.current.clear();
      rebasedRevertTargetsRef.current.clear();
      pendingLeafSeqRef.current.clear();
      editedInCurrentSessionRef.current = false;
      frameDirtyRef.current = false;
      frameLeafErrorsRef.current.clear();
      setErrorSync(null);
      activeRef.current = false;
      setActive(false);
      getBridge()?.setInlineEditMode(false);
    }
  }, [eligible, getBridge, setErrorSync, teardownWs]);

  const flushNow = useCallback(
    async (overrideExpectedVersion?: number): Promise<boolean> => {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = undefined;

      // Serialize saves so consecutive pauses never race on expectedVersion.
      while (inFlightRef.current) {
        await inFlightRef.current;
      }

      if (unmountedRef.current) return false;
      // Do not send against a stale expectedVersion while a conflict banner is active
      // unless the user explicitly clicked "Keep my edits".
      if (
        errorRef.current?.kind === "conflict" &&
        overrideExpectedVersion === undefined
      ) {
        return false;
      }
      // Reconcile preserved no-op revert entries (beforeText === afterText) before
      // constructing HTTP requests:
      // - If no unacked intermediate WS text exists, prune as a true no-op.
      // - If an unacked intermediate WS edit (e.g. A -> B) may have been persisted
      //   by the room before WS dropped, rebase `beforeText` onto that last unacked
      //   intermediate text (`B -> A`) so HTTP fallback never silently drops the revert.
      for (const [key, patch] of Array.from(pendingRef.current.entries())) {
        if (patch.beforeText !== patch.afterText) continue;
        const wsHistory = pendingWsHistoryRef.current.get(key);
        let lastUnackedIdx = -1;
        if (wsHistory) {
          for (let i = wsHistory.length - 1; i >= 0; i--) {
            if (wsHistory[i]?.afterText !== patch.afterText) {
              lastUnackedIdx = i;
              break;
            }
          }
        }
        if (lastUnackedIdx === -1) {
          const splitPrefix = splitPrefixByTailRef.current.get(key);
          if (splitPrefix) {
            pendingRef.current.delete(splitPrefix);
            splitPrefixByTailRef.current.delete(key);
          }
          pendingRef.current.delete(key);
          pendingWsHistoryRef.current.delete(key);
          rebasedRevertTargetsRef.current.delete(key);
          if (patch.leafId) {
            const hasOther = Array.from(pendingRef.current.values()).some(
              (entry) => entry.leafId === patch.leafId,
            );
            if (!hasOther) {
              pendingLeafSeqRef.current.delete(patch.leafId);
            }
          }
        } else {
          const lastUnacked = wsHistory?.[lastUnackedIdx];
          if (lastUnacked) {
            const nextAfterUnacked = wsHistory?.[lastUnackedIdx + 1];
            const rebasedRevert: BridgeInlineEditPatch = {
              ...patch,
              locator:
                nextAfterUnacked?.locator ??
                clearMarkdownOccurrence(patch.locator),
              beforeText: lastUnacked.afterText,
              afterText: patch.afterText,
            };
            pendingRef.current.set(key, rebasedRevert);
            rebasedRevertTargetsRef.current.set(key, patch.afterText);
          }
        }
      }
      if (pendingRef.current.size === 0) {
        if (
          overrideExpectedVersion !== undefined &&
          errorRef.current?.kind === "conflict"
        ) {
          expectedVersionRef.current = overrideExpectedVersion;
          setErrorSync(null);
          return true;
        }
        return errorRef.current === null;
      }

      if (!sessionIdRef.current) {
        sessionIdRef.current = `ie-${newNonce()}`;
      }
      // Guard against any single oversized pending patch (>128 KiB, e.g. from a
      // rebased edit or unacked revert) by splitting it into two sequential <=128 KiB
      // steps before batching so no request can ever exceed maxRequestTextBytes.
      for (const [key, patch] of Array.from(pendingRef.current.entries())) {
        if (
          patchTextBytes(patch.beforeText, patch.afterText) >
          INLINE_EDIT_LIMITS.maxRequestTextBytes
        ) {
          const parts = splitOversizedPatch(patch);
          if (parts.length === 2 && parts[0] && parts[1]) {
            const prefixKey = nextSplitPrefixKey(pendingRef.current, key);
            replaceWithSplitInMap(
              pendingRef.current,
              key,
              prefixKey,
              parts[0],
              parts[1],
            );
            splitPrefixByTailRef.current.set(key, prefixKey);
            const revertTarget = rebasedRevertTargetsRef.current.get(key);
            if (revertTarget !== undefined) {
              rebasedRevertTargetsRef.current.set(prefixKey, revertTarget);
            }
          }
        }
      }
      // Take a prefix of pendingRef that fits within the server's 128 KiB /
      // maxPatches single-request caps; remaining entries stay queued and are
      // flushed sequentially once this save advances expectedVersion.
      const batchEntries: Array<[string, BridgeInlineEditPatch]> = [];
      let batchBytes = 0;
      for (const entry of pendingRef.current.entries()) {
        const [, patch] = entry;
        const bytes = patchTextBytes(patch.beforeText, patch.afterText);
        if (bytes > INLINE_EDIT_LIMITS.maxRequestTextBytes) {
          if (batchEntries.length === 0) {
            setErrorSync(
              { kind: "error", message: "Edit payload exceeds size limit." },
              "api",
            );
            return false;
          }
          break;
        }
        if (
          batchEntries.length > 0 &&
          (batchEntries.length >= INLINE_EDIT_LIMITS.maxPatches ||
            batchBytes + bytes > INLINE_EDIT_LIMITS.maxRequestTextBytes)
        ) {
          break;
        }
        batchEntries.push(entry);
        batchBytes += bytes;
      }
      const batch = batchEntries.map(([, patch]) => patch);
      const saveStartedSeq = frameEventSeqRef.current;
      const batchLeafSeqs = new Map<string, number>();
      const batchRevertTargets = new Map<
        number,
        { key: string; target: string }
      >();
      const pairedTailByPrefixKey = new Map<
        string,
        { key: string; patch: BridgeInlineEditPatch }
      >();
      for (let i = 0; i < batchEntries.length; i++) {
        const entry = batchEntries[i];
        if (!entry) continue;
        const [key, p] = entry;
        const revertTarget = rebasedRevertTargetsRef.current.get(key);
        if (revertTarget !== undefined) {
          batchRevertTargets.set(i, { key, target: revertTarget });
          rebasedRevertTargetsRef.current.delete(key);
        }
        const splitTail = findSplitTailForPrefix(
          splitPrefixByTailRef.current,
          key,
        );
        if (splitTail) {
          const splitTailPatch = pendingRef.current.get(splitTail);
          if (splitTailPatch) {
            pairedTailByPrefixKey.set(key, {
              key: splitTail,
              patch: splitTailPatch,
            });
          }
          splitPrefixByTailRef.current.delete(splitTail);
        }
        splitPrefixByTailRef.current.delete(key);
        pendingRef.current.delete(key);
        pendingWsHistoryRef.current.delete(key);
        if (p.leafId) {
          batchLeafSeqs.set(
            p.leafId,
            pendingLeafSeqRef.current.get(p.leafId) ?? saveStartedSeq,
          );
          pendingLeafSeqRef.current.delete(p.leafId);
        }
      }
      const wirePatches: InlineEditPatch[] = batch.map(
        ({ locator, beforeText, afterText }) => ({
          locator,
          beforeText,
          afterText,
        }),
      );
      const expectedVersion =
        overrideExpectedVersion ?? expectedVersionRef.current;
      const editSessionId = sessionIdRef.current;
      let retryAfterDroppedRevert = false;

      const run = (async (): Promise<boolean> => {
        const endSave = startInlineSave();
        try {
          const result = await api.send(
            "POST",
            R.inlineEdit(artifactId),
            {
              editSessionId,
              expectedVersion,
              patches: wirePatches,
            },
            InlineEditResultSchema,
          );
          if (unmountedRef.current) return true;
          expectedVersionRef.current = result.version;
          const nextSessionVer =
            sessionVersionRef.current === null
              ? result.version
              : Math.max(sessionVersionRef.current, result.version);
          sessionVersionRef.current = nextSessionVer;
          setSessionVersion(nextSessionVer);
          for (const p of batch) {
            if (p.leafId) {
              const leafErr = frameLeafErrorsRef.current.get(p.leafId);
              const patchSeq = batchLeafSeqs.get(p.leafId) ?? saveStartedSeq;
              if (leafErr && leafErr.seq <= patchSeq) {
                frameLeafErrorsRef.current.delete(p.leafId);
              }
            }
          }
          const stillNewerConflict =
            errorRef.current?.kind === "conflict" &&
            errorRef.current.currentVersion !== undefined &&
            errorRef.current.currentVersion > result.version;
          if (!stillNewerConflict) {
            if (frameLeafErrorsRef.current.size > 0) {
              const remaining = frameLeafErrorsRef.current
                .values()
                .next().value;
              if (remaining) {
                setErrorSync(
                  { kind: "error", message: remaining.message },
                  "frame",
                );
              }
            } else {
              setErrorSync(null);
            }
          }
          onSavedRef.current?.(result);
          return true;
        } catch (err) {
          if (unmountedRef.current) return false;
          // If a rebased unacked WS revert (`B -> A`) got `before_text_mismatch`
          // where storage ALREADY has `actualText === A`, drop that already-satisfied
          // revert entry cleanly and retry any remaining edits in the batch.
          if (
            err instanceof ApiClientError &&
            err.status === 409 &&
            err.code === "conflict" &&
            err.details &&
            typeof err.details === "object"
          ) {
            const details = err.details as {
              reason?: unknown;
              patchIndex?: unknown;
              actualText?: unknown;
            };
            if (
              details.reason === "before_text_mismatch" &&
              typeof details.patchIndex === "number" &&
              typeof details.actualText === "string"
            ) {
              const revertMeta = batchRevertTargets.get(details.patchIndex);
              const failedPatch = batch[details.patchIndex];
              if (
                revertMeta &&
                failedPatch &&
                actualTextMatchesRevertTarget(
                  details.actualText,
                  revertMeta.target,
                  failedPatch.locator,
                )
              ) {
                const pairedTail = pairedTailByPrefixKey.get(revertMeta.key);
                if (pairedTail) {
                  const curTail = pendingRef.current.get(pairedTail.key);
                  if (curTail) {
                    const isExactUnmodifiedTail =
                      curTail === pairedTail.patch ||
                      (curTail.beforeText === pairedTail.patch.beforeText &&
                        curTail.afterText === pairedTail.patch.afterText);
                    if (isExactUnmodifiedTail) {
                      pendingRef.current.delete(pairedTail.key);
                      pendingWsHistoryRef.current.delete(pairedTail.key);
                      rebasedRevertTargetsRef.current.delete(pairedTail.key);
                    } else if (
                      curTail.beforeText === pairedTail.patch.beforeText
                    ) {
                      // A newer edit coalesced onto the split tail while the
                      // split prefix was in flight; preserve that edit and
                      // rebase its `beforeText` from the unapplied synthetic
                      // intermediate back onto the confirmed storage text.
                      rebasePendingEntryInMaps(
                        pendingRef.current,
                        splitPrefixByTailRef.current,
                        rebasedRevertTargetsRef.current,
                        pairedTail.key,
                        revertMeta.target,
                      );
                    }
                  }
                }
                const remainingBatch = batch.filter(
                  (_, idx) => idx !== details.patchIndex,
                );
                if (remainingBatch.length > 0) {
                  pendingRef.current = mergeFailedBatchFront(
                    remainingBatch,
                    pendingRef.current,
                  );
                  for (const [tailKey, prefixKey] of Array.from(
                    splitPrefixByTailRef.current.entries(),
                  )) {
                    if (
                      !pendingRef.current.has(tailKey) ||
                      !pendingRef.current.has(prefixKey)
                    ) {
                      splitPrefixByTailRef.current.delete(tailKey);
                    }
                  }
                  for (const [idx, meta] of batchRevertTargets) {
                    if (idx === details.patchIndex) continue;
                    const restPatch = batch[idx];
                    if (restPatch) {
                      const restoredKey = findRestoredPatchKey(
                        pendingRef.current,
                        restPatch,
                      );
                      if (restoredKey) {
                        rebasedRevertTargetsRef.current.set(
                          restoredKey,
                          meta.target,
                        );
                      }
                    }
                  }
                }
                for (const [leafId, seq] of batchLeafSeqs) {
                  const hasStillPending = Array.from(
                    pendingRef.current.values(),
                  ).some((entry) => entry.leafId === leafId);
                  if (hasStillPending) {
                    const newer = pendingLeafSeqRef.current.get(leafId);
                    if (newer === undefined || newer < seq) {
                      pendingLeafSeqRef.current.set(leafId, seq);
                    }
                  }
                }
                retryAfterDroppedRevert = true;
                if (pendingRef.current.size === 0) {
                  if (
                    overrideExpectedVersion !== undefined &&
                    errorRef.current?.kind === "conflict"
                  ) {
                    expectedVersionRef.current = overrideExpectedVersion;
                  }
                  if (frameLeafErrorsRef.current.size === 0) {
                    setErrorSync(null);
                  }
                }
                return true;
              }
            }
          }
          // Preserve failed batch at the front so user never loses edits.
          pendingRef.current = mergeFailedBatchFront(batch, pendingRef.current);
          for (const [tailKey, prefixKey] of Array.from(
            splitPrefixByTailRef.current.entries(),
          )) {
            if (
              !pendingRef.current.has(tailKey) ||
              !pendingRef.current.has(prefixKey)
            ) {
              splitPrefixByTailRef.current.delete(tailKey);
            }
          }
          for (const [idx, meta] of batchRevertTargets) {
            const failedPatch = batch[idx];
            if (failedPatch) {
              const restoredKey = findRestoredPatchKey(
                pendingRef.current,
                failedPatch,
              );
              if (restoredKey) {
                rebasedRevertTargetsRef.current.set(restoredKey, meta.target);
                const pairedTail = pairedTailByPrefixKey.get(meta.key);
                if (pairedTail) {
                  const restoredTailKey = findRestoredPatchKey(
                    pendingRef.current,
                    pairedTail.patch,
                  );
                  if (restoredTailKey && restoredTailKey !== restoredKey) {
                    splitPrefixByTailRef.current.set(
                      restoredTailKey,
                      restoredKey,
                    );
                  }
                }
              }
            }
          }
          for (const [leafId, seq] of batchLeafSeqs) {
            const newer = pendingLeafSeqRef.current.get(leafId);
            if (newer === undefined || newer < seq) {
              pendingLeafSeqRef.current.set(leafId, seq);
            }
          }
          if (
            err instanceof ApiClientError &&
            (err.status === 409 ||
              err.code === "version_conflict" ||
              err.code === "conflict")
          ) {
            const cv = conflictCurrentVersion(err);
            setErrorSync(
              {
                kind: "conflict",
                currentVersion: cv,
                message:
                  cv !== undefined
                    ? `Version v${cv} was published while you were editing. Your local edits are safe.`
                    : "This artifact changed while you were editing. Your local edits are safe.",
              },
              "conflict",
            );
          } else {
            const msg =
              err instanceof ApiClientError && err.status === 400
                ? err.message
                : "Couldn't save your last edit. Keep typing or retry.";
            setErrorSync({ kind: "error", message: msg }, "api");
          }
          return false;
        } finally {
          inFlightRef.current = null;
          endSave();
        }
      })();

      inFlightRef.current = run;
      const ok = await run;

      // If new patches arrived while this save was in flight and it succeeded,
      // or an already-satisfied unacked revert was dropped, flush remaining work.
      if (ok && !unmountedRef.current && pendingRef.current.size > 0) {
        return flushNow(
          retryAfterDroppedRevert ? overrideExpectedVersion : undefined,
        );
      }
      return ok;
    },
    [artifactId, setErrorSync, startInlineSave],
  );

  const scheduleSave = useCallback(() => {
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = undefined;
      void flushNow();
    }, debounceMs);
  }, [debounceMs, flushNow]);

  // Connect to InlineEditRoom WebSocket while edit mode is active (#4143 Slice 3).
  // Gracefully falls back to Slice 2 HTTP-only saves when WS is unavailable.
  useEffect(() => {
    // Reading wsGeneration triggers a clean room reconnect after keepMine/conflict recovery.
    void wsGeneration;
    if (!active || !eligible) {
      teardownWs();
      return;
    }
    const wsFactory =
      createWebSocketRef.current ??
      (typeof WebSocket !== "undefined"
        ? (url: string) => new WebSocket(url)
        : null);
    if (!wsFactory) return;

    let cancelled = false;
    const connect = () => {
      if (cancelled || unmountedRef.current || !activeRef.current) return;
      let ws: WebSocket;
      try {
        ws = wsFactory(inlineEditWsUrl(R.inlineEditWs(artifactId)));
      } catch {
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled || wsRef.current !== ws) {
          try {
            ws.close(1000, "stale");
          } catch {
            // ignore
          }
          return;
        }
        clearInterval(wsPingTimerRef.current);
        wsPingTimerRef.current = setInterval(() => {
          sendWsMessage({ type: "ping" });
        }, WS_PING_INTERVAL_MS);
      };

      const receive = (ev: MessageEvent) => {
        if (cancelled || wsRef.current !== ws || typeof ev.data !== "string") {
          return;
        }
        let raw: unknown;
        try {
          raw = JSON.parse(ev.data);
        } catch {
          return;
        }
        const parsed = InlineEditServerMessageSchema.safeParse(raw);
        if (!parsed.success) return;
        const msg = parsed.data;

        if (msg.type === "hello") {
          wsReadyRef.current = true;
          wsEverConnectedRef.current = true;
          wsReconnectAttemptRef.current = 0;
          setLiveConnected(true);
          selfEditorKeyRef.current = msg.editorKey;
          setSelfEditorKey(msg.editorKey);
          sessionIdRef.current = msg.editSessionId;
          expectedVersionRef.current = Math.max(
            expectedVersionRef.current,
            msg.baseVersion,
          );
          editorsRef.current = msg.editors;
          setEditors(msg.editors);
          liveLeavesRef.current = msg.liveLeaves;

          const b = getBridgeRef.current();
          if (b) {
            for (const leaf of msg.liveLeaves) {
              b.applyInlineEditRemotePatch?.({
                leafId: leaf.leafId,
                locator: leaf.locator,
                afterText: leaf.text,
                editorKey: leaf.updatedBy,
              });
            }
            b.setInlineEditRemoteFocus?.(
              remoteFocusOf(msg.editors, msg.editorKey),
            );
          }
          if (localFocusRef.current.leafId !== null) {
            sendWsMessage({
              type: "focus",
              leafId: localFocusRef.current.leafId,
              locator: localFocusRef.current.locator,
            });
          }
          return;
        }

        if (msg.type === "presence") {
          editorsRef.current = msg.editors;
          setEditors(msg.editors);
          syncRemoteFocusToFrame(msg.editors, selfEditorKeyRef.current);
          return;
        }

        if (msg.type === "focus") {
          let found = false;
          const next = editorsRef.current.map((ed) => {
            if (ed.editorKey !== msg.editorKey) return ed;
            found = true;
            return {
              ...ed,
              focusedLeafId: msg.leafId,
              focusedLocator: msg.locator ?? null,
            };
          });
          if (!found) {
            next.push({
              editorKey: msg.editorKey,
              userId: msg.userId,
              displayName: msg.displayName,
              initials: msg.initials,
              color: msg.color,
              focusedLeafId: msg.leafId,
              focusedLocator: msg.locator ?? null,
            });
          }
          editorsRef.current = next;
          setEditors(next);
          syncRemoteFocusToFrame(next, selfEditorKeyRef.current);
          return;
        }

        if (msg.type === "patch") {
          // Never clobber a conflicted editor's local DOM with patches from a newer version.
          if (errorRef.current?.kind === "conflict") {
            return;
          }
          // Update cached live leaves keyed by canonical locator so an iframe
          // reload/resync keeps remote edits without duplicating mismatched leafIds.
          const incomingRoomKey = inlineEditRoomLeafKey(
            msg.locator,
            msg.leafId,
          );
          const prevLeaves = liveLeavesRef.current.filter(
            (l) =>
              inlineEditRoomLeafKey(l.locator, l.leafId) !== incomingRoomKey,
          );
          prevLeaves.push({
            leafId: msg.leafId,
            locator: msg.locator,
            baseText: msg.beforeText,
            text: msg.afterText,
            updatedBy: msg.editorKey,
          });
          liveLeavesRef.current = prevLeaves;
          getBridgeRef.current()?.applyInlineEditRemotePatch?.({
            leafId: msg.leafId,
            locator: msg.locator,
            afterText: msg.afterText,
            editorKey: msg.editorKey,
          });
          return;
        }

        if (msg.type === "saved") {
          expectedVersionRef.current = Math.max(
            expectedVersionRef.current,
            msg.version,
          );
          const nextSessionVer =
            sessionVersionRef.current === null
              ? msg.version
              : Math.max(sessionVersionRef.current, msg.version);
          sessionVersionRef.current = nextSessionVer;
          setSessionVersion(nextSessionVer);
          if (!msg.hasMoreDirty) {
            liveLeavesRef.current = [];
          } else if (msg.persistedLeaves) {
            const persistedMap = msg.persistedLeaves;
            liveLeavesRef.current = liveLeavesRef.current.filter((l) => {
              const rk = inlineEditRoomLeafKey(l.locator, l.leafId);
              return (
                !Object.hasOwn(persistedMap, rk) || l.text !== persistedMap[rk]
              );
            });
          }

          // Clear/rebase ONLY pending patches whose clientSeq was actually
          // persisted in this batch; preserve newer, reverted-in-flight, or
          // rate-limited unpersisted edits in pendingRef and rebase `beforeText`
          // onto the ACTUAL persisted leaf text from `msg.persistedLeaves`.
          const selfKey = selfEditorKeyRef.current;
          const myAcked = selfKey ? msg.ackedSeqs?.[selfKey] : undefined;
          if (myAcked && myAcked.length > 0) {
            const ackSet = new Set(myAcked);
            for (const [key, history] of Array.from(
              pendingWsHistoryRef.current.entries(),
            )) {
              let lastAckIdx = -1;
              for (let i = history.length - 1; i >= 0; i--) {
                const item = history[i];
                if (item && ackSet.has(item.seq)) {
                  lastAckIdx = i;
                  break;
                }
              }
              if (lastAckIdx === -1) continue;
              const ackedItem = history[lastAckIdx];
              if (!ackedItem) continue;
              const remainingHistory = history.slice(lastAckIdx + 1);
              const cur = pendingRef.current.get(key);
              if (!cur) {
                pendingWsHistoryRef.current.delete(key);
                continue;
              }
              const roomKey = inlineEditRoomLeafKey(cur.locator, cur.leafId);
              const persistedText =
                msg.persistedLeaves &&
                Object.hasOwn(msg.persistedLeaves, roomKey)
                  ? (msg.persistedLeaves[roomKey] as string)
                  : ackedItem.afterText;
              if (
                remainingHistory.length === 0 &&
                cur.afterText === ackedItem.afterText
              ) {
                const splitPrefix = splitPrefixByTailRef.current.get(key);
                if (splitPrefix) {
                  pendingRef.current.delete(splitPrefix);
                  splitPrefixByTailRef.current.delete(key);
                }
                pendingRef.current.delete(key);
                pendingWsHistoryRef.current.delete(key);
                rebasedRevertTargetsRef.current.delete(key);
                if (cur.leafId) {
                  const hasOther = Array.from(pendingRef.current.values()).some(
                    (entry) => entry.leafId === cur.leafId,
                  );
                  if (!hasOther) {
                    pendingLeafSeqRef.current.delete(cur.leafId);
                  }
                }
              } else {
                rebasePendingEntryInMaps(
                  pendingRef.current,
                  splitPrefixByTailRef.current,
                  rebasedRevertTargetsRef.current,
                  key,
                  persistedText,
                );
                if (remainingHistory.length > 0) {
                  pendingWsHistoryRef.current.set(key, remainingHistory);
                } else {
                  pendingWsHistoryRef.current.delete(key);
                }
              }
            }
          }

          // Also rebase the head pending entry for any leaf persisted by another
          // editor in this batch so HTTP fallback always carries the actual
          // persisted `beforeText` for `msg.version` (splitting into two sequential
          // <=128 KiB patches if the rebased patch would exceed maxRequestTextBytes).
          if (msg.persistedLeaves) {
            const rebasedRoomKeys = new Set<string>();
            for (const [key, cur] of Array.from(pendingRef.current.entries())) {
              const roomKey = inlineEditRoomLeafKey(cur.locator, cur.leafId);
              if (rebasedRoomKeys.has(roomKey)) continue;
              rebasedRoomKeys.add(roomKey);
              if (Object.hasOwn(msg.persistedLeaves, roomKey)) {
                const persistedText = msg.persistedLeaves[roomKey] as string;
                if (cur.beforeText !== persistedText) {
                  const splitTailKey = findSplitTailForPrefix(
                    splitPrefixByTailRef.current,
                    key,
                  );
                  rebasePendingEntryInMaps(
                    pendingRef.current,
                    splitPrefixByTailRef.current,
                    rebasedRevertTargetsRef.current,
                    splitTailKey ?? key,
                    persistedText,
                  );
                }
              }
            }
          }

          const stillNewerConflict =
            errorRef.current?.kind === "conflict" &&
            errorRef.current.currentVersion !== undefined &&
            errorRef.current.currentVersion > msg.version;
          const supersededConflict =
            errorRef.current?.kind === "conflict" && !stillNewerConflict;
          if (
            !stillNewerConflict &&
            (supersededConflict ||
              (frameLeafErrorsRef.current.size === 0 &&
                pendingRef.current.size === 0))
          ) {
            if (frameLeafErrorsRef.current.size > 0) {
              const remaining = frameLeafErrorsRef.current
                .values()
                .next().value;
              if (remaining) {
                setErrorSync(
                  { kind: "error", message: remaining.message },
                  "frame",
                );
              }
            } else {
              setErrorSync(null);
            }
          }
          onSavedRef.current?.({
            id: artifactId,
            version: msg.version,
            previousVersion: msg.previousVersion,
            coalesced: msg.coalesced,
            editSessionId: msg.editSessionId,
            contentHash: msg.contentHash,
            appliedPatches: 1,
            url: "",
          });
          if (
            msg.hasMoreDirty === true ||
            pendingWsHistoryRef.current.size > 0
          ) {
            acquireWsAutosaveGuard();
          } else {
            releaseWsAutosaveGuard();
          }
          return;
        }

        if (msg.type === "reset") {
          releaseWsAutosaveGuard();
          liveLeavesRef.current = [];
          if (msg.baseVersion > expectedVersionRef.current) {
            clearTimeout(debounceTimerRef.current);
            debounceTimerRef.current = undefined;
            setErrorSync(
              {
                kind: "conflict",
                currentVersion: msg.baseVersion,
                message: `Version v${msg.baseVersion} was published while you were editing. Your local edits are safe.`,
              },
              "conflict",
            );
          }
          return;
        }

        if (msg.type === "conflict") {
          // Ignore stale WS conflict notifications superseded by a same-tab save re-anchor.
          if (msg.currentVersion <= expectedVersionRef.current) {
            return;
          }
          releaseWsAutosaveGuard();
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = undefined;
          setErrorSync(
            {
              kind: "conflict",
              currentVersion: msg.currentVersion,
              message: msg.message,
            },
            "conflict",
          );
          return;
        }

        if (msg.type === "flushed") {
          releaseWsAutosaveGuard();
          const resolve = wsFlushWaitersRef.current.get(msg.requestId);
          if (resolve) {
            wsFlushWaitersRef.current.delete(msg.requestId);
            resolve({
              ok: msg.ok,
              ...(msg.version !== undefined ? { version: msg.version } : {}),
              ...(msg.error !== undefined ? { error: msg.error } : {}),
            });
          }
          return;
        }

        if (msg.type === "error") {
          releaseWsAutosaveGuard();
          if (errorRef.current?.kind !== "conflict") {
            setErrorSync({ kind: "error", message: msg.message }, "api");
          }
        }
      };
      ws.onmessage = (ev) => {
        receive(ev);
        syncUnsaved();
      };

      ws.onclose = (ev) => {
        if (wsRef.current !== ws) return;
        releaseWsAutosaveGuard();
        clearInterval(wsPingTimerRef.current);
        wsPingTimerRef.current = undefined;
        wsRef.current = null;
        const wasReady = wsReadyRef.current;
        wsReadyRef.current = false;
        if (!unmountedRef.current) {
          setLiveConnected(false);
          setEditors([]);
          setSelfEditorKey(null);
        }
        editorsRef.current = [];
        selfEditorKeyRef.current = null;
        getBridgeRef.current()?.setInlineEditRemoteFocus?.([]);
        for (const resolve of wsFlushWaitersRef.current.values()) {
          resolve({ ok: false });
        }
        wsFlushWaitersRef.current.clear();

        if (cancelled || unmountedRef.current || !activeRef.current) return;

        // Access revoked: fail closed and exit edit mode cleanly.
        if (ev.code === 4403) {
          clearTimeout(debounceTimerRef.current);
          pendingRef.current.clear();
          pendingWsHistoryRef.current.clear();
          splitPrefixByTailRef.current.clear();
          rebasedRevertTargetsRef.current.clear();
          pendingLeafSeqRef.current.clear();
          editedInCurrentSessionRef.current = false;
          frameDirtyRef.current = false;
          frameLeafErrorsRef.current.clear();
          setErrorSync(null);
          activeRef.current = false;
          setActive(false);
          getBridgeRef.current()?.setInlineEditMode(false);
          onRevokedRef.current?.();
          return;
        }

        // If edits were queued while WS dropped, fall back to HTTP auto-save so nothing is lost.
        if (
          pendingRef.current.size > 0 &&
          errorRef.current?.kind !== "conflict"
        ) {
          scheduleSave();
        }

        // Only reconnect if the WS endpoint previously succeeded (avoid noisy reconnect loops in HTTP-only fallback).
        if (wasReady || wsEverConnectedRef.current) {
          const delay =
            ev.code === 4408
              ? 250
              : Math.min(
                  WS_RECONNECT_MAX_MS,
                  WS_RECONNECT_BASE_MS * 2 ** wsReconnectAttemptRef.current,
                );
          wsReconnectAttemptRef.current += 1;
          wsReconnectTimerRef.current = setTimeout(connect, delay);
        }
      };

      ws.onerror = () => {
        // Close event follows and triggers graceful fallback/reconnect.
      };
    };

    connect();
    return () => {
      cancelled = true;
      teardownWs();
    };
  }, [
    active,
    eligible,
    artifactId,
    wsGeneration,
    scheduleSave,
    sendWsMessage,
    setErrorSync,
    syncRemoteFocusToFrame,
    teardownWs,
    acquireWsAutosaveGuard,
    releaseWsAutosaveGuard,
    syncUnsaved,
  ]);

  const applyFramePatches = useCallback(
    (patches: BridgeInlineEditPatch[]) => {
      if (!activeRef.current || !eligibleRef.current || patches.length === 0) {
        return;
      }
      editedInCurrentSessionRef.current = true;
      frameDirtyRef.current = false;
      const patchSeq = ++frameEventSeqRef.current;
      const keyedPatches: Array<{ key: string; patch: BridgeInlineEditPatch }> =
        [];
      let clearedCancelledError = false;
      for (const p of patches) {
        const existingTailKey = findExistingTailKey(pendingRef.current, p);
        const hasUnackedWs =
          existingTailKey !== undefined &&
          pendingWsHistoryRef.current.has(existingTailKey);
        const key = coalesceSingleInlinePatch(pendingRef.current, p, {
          preserveNoOp: hasUnackedWs,
        });
        keyedPatches.push({ key, patch: p });
        rebasedRevertTargetsRef.current.delete(key);
        if (!pendingRef.current.has(key)) {
          pendingWsHistoryRef.current.delete(key);
          splitPrefixByTailRef.current.delete(key);
        }
        if (!p.leafId) continue;
        if (pendingRef.current.has(key)) {
          pendingLeafSeqRef.current.set(p.leafId, patchSeq);
        } else {
          const hasOther = Array.from(pendingRef.current.values()).some(
            (entry) => entry.leafId === p.leafId,
          );
          if (!hasOther) {
            pendingLeafSeqRef.current.delete(p.leafId);
            const leafErr = frameLeafErrorsRef.current.get(p.leafId);
            if (leafErr && leafErr.seq < patchSeq) {
              frameLeafErrorsRef.current.delete(p.leafId);
              clearedCancelledError = true;
            }
          }
        }
      }
      if (clearedCancelledError && errorRef.current?.kind !== "conflict") {
        if (frameLeafErrorsRef.current.size > 0) {
          const remaining = frameLeafErrorsRef.current.values().next().value;
          if (remaining) {
            setErrorSync(
              { kind: "error", message: remaining.message },
              "frame",
            );
          }
        } else if (errorSourceRef.current === "frame") {
          setErrorSync(null);
        }
      }
      if (errorRef.current?.kind === "conflict") {
        // Hold local edits safely until user picks "Keep my edits" or "Reload latest".
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
        return;
      }

      // Live multi-editor sync (Q2): broadcast immediately over WS when room is connected;
      // the room DO handles coalesced persistence on pause / Done / disconnect.
      if (wsReadyRef.current) {
        let allSent = true;
        let anySent = false;
        for (const { key, patch: p } of keyedPatches) {
          const leafId = p.leafId ?? locatorKey(p.locator);
          const seq = ++clientSeqRef.current;
          const sent = sendWsMessage({
            type: "patch",
            leafId,
            locator: p.locator,
            beforeText: p.beforeText,
            afterText: p.afterText,
            clientSeq: seq,
          });
          if (sent) {
            anySent = true;
            if (pendingRef.current.has(key)) {
              const history = pendingWsHistoryRef.current.get(key);
              if (history) {
                history.push({
                  seq,
                  afterText: p.afterText,
                  locator: p.locator,
                });
              } else {
                pendingWsHistoryRef.current.set(key, [
                  { seq, afterText: p.afterText, locator: p.locator },
                ]);
              }
            }
          } else {
            allSent = false;
          }
        }
        if (anySent) {
          acquireWsAutosaveGuard();
        }
        if (allSent) {
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = undefined;
          return;
        }
      }

      if (pendingRef.current.size > 0) {
        scheduleSave();
      } else {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
    },
    [acquireWsAutosaveGuard, scheduleSave, sendWsMessage, setErrorSync],
  );
  const onFramePatches = useCallback(
    (patches: BridgeInlineEditPatch[]) => {
      applyFramePatches(patches);
      syncUnsaved();
    },
    [applyFramePatches, syncUnsaved],
  );

  const onFrameState = useCallback(
    (frameActive: boolean, count: number) => {
      if (!eligibleRef.current) return;
      setEditableCount(frameActive ? count : 0);
      if (frameActive && wsReadyRef.current) {
        const b = getBridge();
        if (b) {
          for (const leaf of liveLeavesRef.current) {
            b.applyInlineEditRemotePatch?.({
              leafId: leaf.leafId,
              locator: leaf.locator,
              afterText: leaf.text,
              editorKey: leaf.updatedBy,
            });
          }
          b.setInlineEditRemoteFocus?.(
            remoteFocusOf(editorsRef.current, selfEditorKeyRef.current),
          );
        }
      }
    },
    [getBridge],
  );

  const onFrameFocus = useCallback(
    (leafId: string | null, locator?: InlineEditLocator | null) => {
      localFocusRef.current = { leafId, locator: locator ?? null };
      if (!activeRef.current || !eligibleRef.current || !wsReadyRef.current) {
        return;
      }
      sendWsMessage({
        type: "focus",
        leafId,
        locator: locator ?? null,
      });
    },
    [sendWsMessage],
  );

  const onFrameFlushed = useCallback(
    (requestId: string, hasError?: boolean) => {
      const resolve = flushWaitersRef.current.get(requestId);
      if (resolve) {
        flushWaitersRef.current.delete(requestId);
        resolve(true, Boolean(hasError));
      }
    },
    [],
  );

  const onFrameError = useCallback(
    (_code: string, message: string, leafId?: string) => {
      if (!activeRef.current || !eligibleRef.current) return;
      editedInCurrentSessionRef.current = true;
      const seq = ++frameEventSeqRef.current;
      frameLeafErrorsRef.current.set(leafId ?? "__global__", { message, seq });
      if (errorRef.current?.kind !== "conflict") {
        setErrorSync({ kind: "error", message }, "frame");
      }
    },
    [setErrorSync],
  );

  const onFrameErrorCleared = useCallback(
    (leafId: string) => {
      if (!activeRef.current || !eligibleRef.current) return;
      frameLeafErrorsRef.current.delete(leafId);
      if (errorRef.current?.kind === "conflict") return;
      if (frameLeafErrorsRef.current.size > 0) {
        const remaining = frameLeafErrorsRef.current.values().next().value;
        if (remaining) {
          setErrorSync({ kind: "error", message: remaining.message }, "frame");
        }
      } else if (errorSourceRef.current === "frame") {
        setErrorSync(null);
      }
      syncUnsaved();
    },
    [setErrorSync, syncUnsaved],
  );

  const onFrameDirty = useCallback(
    (isDirty: boolean) => {
      if (!activeRef.current || !eligibleRef.current) return;
      frameDirtyRef.current = isDirty;
      syncUnsaved();
    },
    [syncUnsaved],
  );

  const requestFrameFlush = useCallback(async (): Promise<{
    acked: boolean;
    hasError: boolean;
  }> => {
    const b = getBridge();
    if (!b) return { acked: false, hasError: false };
    const reqId = `fl-${newNonce()}`;
    let sent = false;
    try {
      sent = b.flushInlineEdit(reqId);
    } catch {
      sent = false;
    }
    if (!sent) return { acked: false, hasError: false };
    return new Promise<{ acked: boolean; hasError: boolean }>((resolve) => {
      let settled = false;
      const finish = (acked: boolean, hasError: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        flushWaitersRef.current.delete(reqId);
        resolve({ acked, hasError });
      };
      const timer = setTimeout(() => finish(false, false), flushAckTimeoutMs);
      flushWaitersRef.current.set(reqId, finish);
    });
  }, [getBridge, flushAckTimeoutMs]);

  const enter = useCallback(() => {
    if (
      !eligibleRef.current ||
      !viewingLatestRef.current ||
      activeRef.current
    ) {
      return;
    }
    sessionIdRef.current = `ie-${newNonce()}`;
    expectedVersionRef.current = Math.max(
      version,
      currentVersion,
      sessionVersionRef.current ?? 0,
    );
    pendingRef.current.clear();
    pendingWsHistoryRef.current.clear();
    splitPrefixByTailRef.current.clear();
    rebasedRevertTargetsRef.current.clear();
    pendingLeafSeqRef.current.clear();
    editedInCurrentSessionRef.current = false;
    frameDirtyRef.current = false;
    frameLeafErrorsRef.current.clear();
    setErrorSync(null);
    activeRef.current = true;
    setActive(true);
    getBridge()?.setInlineEditMode(true);
  }, [version, currentVersion, getBridge, setErrorSync]);

  const requestWsFlush = useCallback(async (): Promise<boolean> => {
    if (!wsReadyRef.current) return false;
    const reqId = `wsfl-${newNonce()}`;
    if (!sendWsMessage({ type: "flush", requestId: reqId })) {
      return false;
    }
    const res = await new Promise<{
      ok: boolean;
      version?: number;
      error?: string;
    }>((resolve) => {
      let settled = false;
      const finish = (v: { ok: boolean; version?: number; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        wsFlushWaitersRef.current.delete(reqId);
        resolve(v);
      };
      const timer = setTimeout(
        () => finish({ ok: false }),
        WS_FLUSH_TIMEOUT_MS,
      );
      wsFlushWaitersRef.current.set(reqId, finish);
    });
    if (res.ok) {
      // Server confirmed all in-flight and queued flushes completed with zero
      // dirty leaves remaining: safe to clear any locally-preserved no-op
      // reverts (A -> B -> A cancelled on the room before any flush ran).
      for (const [key, patch] of Array.from(pendingRef.current.entries())) {
        if (patch.beforeText === patch.afterText) {
          const splitPrefix = splitPrefixByTailRef.current.get(key);
          if (splitPrefix) {
            pendingRef.current.delete(splitPrefix);
            splitPrefixByTailRef.current.delete(key);
          }
          pendingRef.current.delete(key);
          pendingWsHistoryRef.current.delete(key);
          rebasedRevertTargetsRef.current.delete(key);
          if (patch.leafId) {
            const hasOther = Array.from(pendingRef.current.values()).some(
              (entry) => entry.leafId === patch.leafId,
            );
            if (!hasOther) {
              pendingLeafSeqRef.current.delete(patch.leafId);
            }
          }
        }
      }
      return true;
    }
    return false;
  }, [sendWsMessage]);

  const done = useCallback(async (): Promise<boolean> => {
    if (!activeRef.current) return true;
    const endSave = startInlineSave();
    setFlushing(true);
    try {
      const flushRes = await requestFrameFlush();
      if (unmountedRef.current || !eligibleRef.current) return false;
      if (!flushRes.acked) {
        // Flush send failed or timed out: keep edit mode open and surface error
        // banner so no unsent edit in the frame is silently discarded (#4143).
        if (errorRef.current === null) {
          setErrorSync(
            {
              kind: "error",
              message: "Couldn't save your last edit. Keep typing or retry.",
            },
            "flush_timeout",
          );
        }
        return false;
      }
      frameDirtyRef.current = false;
      if (flushRes.hasError) {
        return false;
      }
      if (pendingRef.current.size === 0) {
        frameLeafErrorsRef.current.clear();
        if (errorSourceRef.current === "frame") {
          setErrorSync(null);
        }
      }
      let ok: boolean;
      if (wsReadyRef.current && errorRef.current?.kind !== "conflict") {
        ok = await requestWsFlush();
        const errAfterFlush = errorRef.current as InlineEditError | null;
        if (
          !unmountedRef.current &&
          errAfterFlush?.kind !== "conflict" &&
          pendingRef.current.size > 0 &&
          (!ok || errAfterFlush === null || errorSourceRef.current === "api")
        ) {
          ok = await flushNow();
        }
      } else {
        ok = await flushNow();
      }
      if (unmountedRef.current) return false;
      if (
        ok &&
        pendingRef.current.size === 0 &&
        frameLeafErrorsRef.current.size === 0 &&
        errorRef.current === null
      ) {
        teardownWs();
        getBridge()?.setInlineEditMode(false);
        editedInCurrentSessionRef.current = false;
        frameDirtyRef.current = false;
        localFocusRef.current = { leafId: null, locator: null };
        activeRef.current = false;
        setActive(false);
        return true;
      }
      return false;
    } finally {
      if (!unmountedRef.current) setFlushing(false);
      endSave();
    }
  }, [
    requestFrameFlush,
    requestWsFlush,
    flushNow,
    teardownWs,
    getBridge,
    setErrorSync,
    startInlineSave,
  ]);

  const exitForSource = useCallback(async (): Promise<boolean> => {
    if (!activeRef.current) return true;
    const hasPendingOrDirty =
      frameDirtyRef.current ||
      pendingRef.current.size > 0 ||
      frameLeafErrorsRef.current.size > 0 ||
      errorRef.current !== null;
    if (hasPendingOrDirty) {
      return done();
    }
    teardownWs();
    getBridge()?.setInlineEditMode(false);
    editedInCurrentSessionRef.current = false;
    frameDirtyRef.current = false;
    localFocusRef.current = { leafId: null, locator: null };
    activeRef.current = false;
    setActive(false);
    return true;
  }, [done, getBridge, teardownWs]);

  const flushFrameOnly = useCallback(() => {
    if (!activeRef.current) return;
    const b = getBridge();
    if (!b) return;
    try {
      b.flushInlineEdit(`fl-${newNonce()}`);
    } catch {
      // ignore if iframe is already unmounted or navigating
    }
  }, [getBridge]);

  const flushEdits = useCallback(async (): Promise<boolean> => {
    if (!activeRef.current) return true;
    const flushRes = await requestFrameFlush();
    if (unmountedRef.current || !flushRes.acked) {
      return false;
    }
    frameDirtyRef.current = false;
    if (flushRes.hasError) {
      return false;
    }
    if (wsReadyRef.current && errorRef.current?.kind !== "conflict") {
      const wsOk = await requestWsFlush();
      const errAfterFlush = errorRef.current as InlineEditError | null;
      if (
        !unmountedRef.current &&
        pendingRef.current.size > 0 &&
        errAfterFlush?.kind !== "conflict"
      ) {
        return flushNow();
      }
      return wsOk;
    }
    return flushNow();
  }, [flushNow, requestFrameFlush, requestWsFlush]);
  const flushAndSave = useCallback(async (): Promise<boolean> => {
    const ok = await flushEdits();
    syncUnsaved();
    return ok;
  }, [flushEdits, syncUnsaved]);

  const syncAfterSameTabSave = useCallback(
    (nextVersion: number) => {
      if (nextVersion > expectedVersionRef.current) {
        expectedVersionRef.current = nextVersion;
      }
      const nextSessionVer =
        sessionVersionRef.current === null
          ? nextVersion
          : Math.max(sessionVersionRef.current, nextVersion);
      sessionVersionRef.current = nextSessionVer;
      if (!unmountedRef.current) {
        setSessionVersion(nextSessionVer);
      }
      const hasLocalEdits =
        frameDirtyRef.current ||
        pendingRef.current.size > 0 ||
        inFlightRef.current !== null ||
        frameLeafErrorsRef.current.size > 0;
      if (!hasLocalEdits) {
        editedInCurrentSessionRef.current = false;
        if (
          errorRef.current?.kind === "conflict" &&
          (errorRef.current.currentVersion === undefined ||
            errorRef.current.currentVersion <= nextVersion)
        ) {
          setErrorSync(null);
        }
        // Reconnect an active live WS room cleanly so its baseVersion advances
        // to match the same-tab save instead of broadcasting a false conflict.
        if (
          activeRef.current &&
          (wsReadyRef.current || wsEverConnectedRef.current)
        ) {
          teardownWs();
          if (!unmountedRef.current) {
            setWsGeneration((g) => g + 1);
          }
        }
      }
    },
    [setErrorSync, teardownWs],
  );

  const toggle = useCallback(() => {
    if (activeRef.current) {
      void done();
    } else {
      enter();
    }
  }, [done, enter]);

  const retry = useCallback(async () => {
    if (
      pendingRef.current.size === 0 &&
      (errorSourceRef.current === "flush_timeout" ||
        errorSourceRef.current === "frame")
    ) {
      setFlushing(true);
      try {
        const flushRes = await requestFrameFlush();
        if (unmountedRef.current) return;
        if (!flushRes.acked) {
          setErrorSync(
            {
              kind: "error",
              message: "Couldn't save your last edit. Keep typing or retry.",
            },
            "flush_timeout",
          );
          return;
        }
        if (flushRes.hasError) return;
        frameDirtyRef.current = false;
        if (pendingRef.current.size === 0) {
          frameLeafErrorsRef.current.clear();
          setErrorSync(null);
          return;
        }
      } finally {
        if (!unmountedRef.current) setFlushing(false);
      }
    }
    await flushNow();
  }, [flushNow, requestFrameFlush, setErrorSync]);

  const keepMine = useCallback(async () => {
    const cur = errorRef.current;
    const target = cur?.kind === "conflict" ? cur.currentVersion : undefined;
    const hadWs = wsReadyRef.current || wsEverConnectedRef.current;
    if (hadWs) teardownWs();
    if (frameDirtyRef.current && pendingRef.current.size === 0) {
      setFlushing(true);
      try {
        const flushRes = await requestFrameFlush();
        if (unmountedRef.current) return;
        if (!flushRes.acked || flushRes.hasError) return;
        frameDirtyRef.current = false;
      } finally {
        if (!unmountedRef.current) setFlushing(false);
      }
    }
    const ok = await flushNow(target);
    if (ok && hadWs && !unmountedRef.current && activeRef.current) {
      setWsGeneration((g) => g + 1);
    }
  }, [flushNow, requestFrameFlush, teardownWs]);

  const reloadLatest = useCallback(() => {
    const cur = errorRef.current;
    const target = cur?.kind === "conflict" ? cur.currentVersion : undefined;
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = undefined;
    teardownWs();
    pendingRef.current.clear();
    pendingWsHistoryRef.current.clear();
    splitPrefixByTailRef.current.clear();
    rebasedRevertTargetsRef.current.clear();
    pendingLeafSeqRef.current.clear();
    editedInCurrentSessionRef.current = false;
    frameDirtyRef.current = false;
    frameLeafErrorsRef.current.clear();
    localFocusRef.current = { leafId: null, locator: null };
    setErrorSync(null);
    activeRef.current = false;
    setActive(false);
    getBridge()?.setInlineEditMode(false);
    onReloadLatestRef.current?.(target);
  }, [getBridge, setErrorSync, teardownWs]);

  const resyncFrame = useCallback(() => {
    if (activeRef.current && eligibleRef.current) {
      getBridge()?.setInlineEditMode(true);
    }
  }, [getBridge]);

  return {
    active,
    flushing,
    saving,
    unsaved,
    error,
    sessionVersion,
    editableCount,
    editors,
    selfEditorKey,
    liveConnected,
    enter,
    done,
    exitForSource,
    flushFrameOnly,
    flushAndSave,
    syncAfterSameTabSave,
    toggle,
    retry,
    keepMine,
    reloadLatest,
    onFramePatches,
    onFrameState,
    onFrameFlushed,
    onFrameError,
    onFrameErrorCleared,
    onFrameDirty,
    onFrameFocus,
    resyncFrame,
  };
}
