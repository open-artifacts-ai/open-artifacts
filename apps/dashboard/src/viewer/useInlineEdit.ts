import {
  type InlineEditLocator,
  type InlineEditPatch,
  type InlineEditResult,
  InlineEditResultSchema,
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

export type InlineEditError =
  | { kind: "error"; message: string }
  | { kind: "conflict"; message: string; currentVersion?: number };

/** Deterministic key for coalescing consecutive edits to the same leaf locator. */
export function locatorKey(locator: InlineEditLocator): string {
  switch (locator.kind) {
    case "oa_id":
      return `oa_id:${locator.oaId}:${locator.occurrence ?? ""}`;
    case "element_path":
      return `element_path:${locator.path}:${locator.occurrence ?? ""}`;
    case "markdown_block":
      return `markdown_block:${locator.line ?? ""}:${locator.blockKind ?? ""}:${locator.occurrence ?? ""}`;
  }
}

/**
 * Coalesces incoming leaf patches into an existing pending map:
 * - Preserves the original `beforeText` anchored to the last confirmed version.
 * - Updates `afterText` to the latest edit.
 * - Drops no-op entries where `afterText === beforeText`.
 */
export function coalesceInlinePatches(
  target: Map<string, InlineEditPatch>,
  incoming: readonly InlineEditPatch[],
): void {
  for (const patch of incoming) {
    const key = locatorKey(patch.locator);
    const existing = target.get(key);
    const beforeText = existing ? existing.beforeText : patch.beforeText;
    if (patch.afterText === beforeText) {
      target.delete(key);
    } else {
      target.set(key, {
        locator: existing ? existing.locator : patch.locator,
        beforeText,
        afterText: patch.afterText,
      });
    }
  }
}

function mergeFailedBatchFront(
  failedBatch: readonly InlineEditPatch[],
  newerPending: Map<string, InlineEditPatch>,
): Map<string, InlineEditPatch> {
  const merged = new Map<string, InlineEditPatch>();
  for (const p of failedBatch) {
    merged.set(locatorKey(p.locator), p);
  }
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
  /** Current latest version known on the artifact summary. */
  currentVersion: number;
  /** Whether inline editing is eligible (flag ON + Owner/Editor + HTML/Markdown + latest version). */
  eligible: boolean;
  /** Accessor for the live iframe bridge. */
  getBridge: () => Bridge | null;
  /** Invoked silently on 200 save (never shows a toast). */
  onSaved?: (result: InlineEditResult) => void;
  /** Invoked when the user chooses "Reload latest" from a version conflict banner. */
  onReloadLatest?: (targetVersion?: number) => void;
  /** Override debounce interval in unit tests. */
  debounceMs?: number;
}

export interface InlineEditController {
  active: boolean;
  flushing: boolean;
  error: InlineEditError | null;
  /** Highest version saved by this active/completed edit session, if any. */
  sessionVersion: number | null;
  /** Number of editable leaves reported by the iframe. */
  editableCount: number;
  enter: () => void;
  done: () => Promise<void>;
  toggle: () => void;
  retry: () => Promise<void>;
  keepMine: () => Promise<void>;
  reloadLatest: () => void;
  /** Bridge hook: call when iframe emits `inlineEdit.patch`. */
  onFramePatches: (patches: InlineEditPatch[]) => void;
  /** Bridge hook: call when iframe emits `inlineEdit.state`. */
  onFrameState: (active: boolean, editableCount: number) => void;
  /** Bridge hook: call when iframe emits `inlineEdit.flushed`. */
  onFrameFlushed: (requestId: string) => void;
  /** Resync edit mode after iframe `hello`. */
  resyncFrame: () => void;
}

export function useInlineEdit({
  artifactId,
  version,
  currentVersion,
  eligible,
  getBridge,
  onSaved,
  onReloadLatest,
  debounceMs = INLINE_EDIT_DEBOUNCE_MS,
}: UseInlineEditOptions): InlineEditController {
  const [active, setActive] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [error, setError] = useState<InlineEditError | null>(null);
  const [sessionVersion, setSessionVersion] = useState<number | null>(null);
  const [editableCount, setEditableCount] = useState(0);

  const activeRef = useRef(active);
  activeRef.current = active;
  const eligibleRef = useRef(eligible);
  eligibleRef.current = eligible;
  const errorRef = useRef(error);
  errorRef.current = error;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onReloadLatestRef = useRef(onReloadLatest);
  onReloadLatestRef.current = onReloadLatest;

  const sessionIdRef = useRef<string | null>(null);
  const expectedVersionRef = useRef<number>(Math.max(version, currentVersion));
  const pendingRef = useRef<Map<string, InlineEditPatch>>(new Map());
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const flushWaitersRef = useRef<Map<string, () => void>>(new Map());
  const unmountedRef = useRef(false);

  // Keep expectedVersion synced with external version when not actively editing.
  useEffect(() => {
    if (!activeRef.current) {
      expectedVersionRef.current = Math.max(version, currentVersion);
    }
  }, [version, currentVersion]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearTimeout(debounceTimerRef.current);
      for (const resolve of flushWaitersRef.current.values()) resolve();
      flushWaitersRef.current.clear();
    };
  }, []);

  // Fail closed: if eligibility turns off (flag off, older version, gone), exit cleanly.
  useEffect(() => {
    if (!eligible && activeRef.current) {
      clearTimeout(debounceTimerRef.current);
      pendingRef.current.clear();
      setError(null);
      setActive(false);
      getBridge()?.setInlineEditMode(false);
    }
  }, [eligible, getBridge]);

  const flushNow = useCallback(
    async (overrideExpectedVersion?: number): Promise<boolean> => {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = undefined;

      // Serialize saves so consecutive pauses never race on expectedVersion.
      while (inFlightRef.current) {
        await inFlightRef.current;
      }

      if (unmountedRef.current) return false;
      if (pendingRef.current.size === 0) return errorRef.current === null;

      if (!sessionIdRef.current) {
        sessionIdRef.current = `ie-${newNonce()}`;
      }
      const batch = Array.from(pendingRef.current.values());
      pendingRef.current = new Map();
      const expectedVersion =
        overrideExpectedVersion ?? expectedVersionRef.current;
      const editSessionId = sessionIdRef.current;

      const run = (async (): Promise<boolean> => {
        try {
          const result = await api.send(
            "POST",
            R.inlineEdit(artifactId),
            {
              editSessionId,
              expectedVersion,
              patches: batch,
            },
            InlineEditResultSchema,
          );
          if (unmountedRef.current) return true;
          expectedVersionRef.current = result.version;
          setSessionVersion((prev) =>
            prev === null ? result.version : Math.max(prev, result.version),
          );
          setError(null);
          onSavedRef.current?.(result);
          return true;
        } catch (err) {
          if (unmountedRef.current) return false;
          // Preserve failed batch at the front so user never loses edits.
          pendingRef.current = mergeFailedBatchFront(batch, pendingRef.current);
          if (
            err instanceof ApiClientError &&
            (err.status === 409 ||
              err.code === "version_conflict" ||
              err.code === "conflict")
          ) {
            const cv = conflictCurrentVersion(err);
            setError({
              kind: "conflict",
              currentVersion: cv,
              message:
                cv !== undefined
                  ? `Version v${cv} was published while you were editing. Your local edits are safe.`
                  : "This artifact changed while you were editing. Your local edits are safe.",
            });
          } else {
            const msg =
              err instanceof ApiClientError && err.status === 400
                ? err.message
                : "Couldn't save your last edit. Keep typing or retry.";
            setError({ kind: "error", message: msg });
          }
          return false;
        } finally {
          inFlightRef.current = null;
        }
      })();

      inFlightRef.current = run;
      const ok = await run;

      // If new patches arrived while this save was in flight and it succeeded, schedule another save.
      if (ok && !unmountedRef.current && pendingRef.current.size > 0) {
        return flushNow();
      }
      return ok;
    },
    [artifactId],
  );

  const scheduleSave = useCallback(() => {
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = undefined;
      void flushNow();
    }, debounceMs);
  }, [debounceMs, flushNow]);

  const onFramePatches = useCallback(
    (patches: InlineEditPatch[]) => {
      if (!activeRef.current || !eligibleRef.current || patches.length === 0) {
        return;
      }
      coalesceInlinePatches(pendingRef.current, patches);
      if (pendingRef.current.size > 0) {
        scheduleSave();
      } else {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
    },
    [scheduleSave],
  );

  const onFrameState = useCallback((frameActive: boolean, count: number) => {
    if (!eligibleRef.current) return;
    setEditableCount(frameActive ? count : 0);
  }, []);

  const onFrameFlushed = useCallback((requestId: string) => {
    const resolve = flushWaitersRef.current.get(requestId);
    if (resolve) {
      flushWaitersRef.current.delete(requestId);
      resolve();
    }
  }, []);

  const requestFrameFlush = useCallback(async (): Promise<void> => {
    const b = getBridge();
    if (!b) return;
    const reqId = `fl-${newNonce()}`;
    const sent = b.flushInlineEdit(reqId);
    if (!sent) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        flushWaitersRef.current.delete(reqId);
        resolve();
      };
      const timer = setTimeout(finish, FLUSH_ACK_TIMEOUT_MS);
      flushWaitersRef.current.set(reqId, finish);
    });
  }, [getBridge]);

  const enter = useCallback(() => {
    if (!eligibleRef.current || activeRef.current) return;
    sessionIdRef.current = `ie-${newNonce()}`;
    expectedVersionRef.current = Math.max(
      version,
      currentVersion,
      sessionVersion ?? 0,
    );
    pendingRef.current.clear();
    setError(null);
    setActive(true);
    getBridge()?.setInlineEditMode(true);
  }, [version, currentVersion, sessionVersion, getBridge]);

  const done = useCallback(async () => {
    if (!activeRef.current) return;
    setFlushing(true);
    try {
      await requestFrameFlush();
      const ok = await flushNow();
      if (unmountedRef.current) return;
      if (ok && pendingRef.current.size === 0 && errorRef.current === null) {
        getBridge()?.setInlineEditMode(false);
        setActive(false);
      }
    } finally {
      if (!unmountedRef.current) setFlushing(false);
    }
  }, [requestFrameFlush, flushNow, getBridge]);

  const toggle = useCallback(() => {
    if (activeRef.current) {
      void done();
    } else {
      enter();
    }
  }, [done, enter]);

  const retry = useCallback(async () => {
    await flushNow();
  }, [flushNow]);

  const keepMine = useCallback(async () => {
    const cur = errorRef.current;
    const target = cur?.kind === "conflict" ? cur.currentVersion : undefined;
    await flushNow(target);
  }, [flushNow]);

  const reloadLatest = useCallback(() => {
    const cur = errorRef.current;
    const target = cur?.kind === "conflict" ? cur.currentVersion : undefined;
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = undefined;
    pendingRef.current.clear();
    setError(null);
    setActive(false);
    getBridge()?.setInlineEditMode(false);
    onReloadLatestRef.current?.(target);
  }, [getBridge]);

  const resyncFrame = useCallback(() => {
    if (activeRef.current && eligibleRef.current) {
      getBridge()?.setInlineEditMode(true);
    }
  }, [getBridge]);

  return {
    active,
    flushing,
    error,
    sessionVersion,
    editableCount,
    enter,
    done,
    toggle,
    retry,
    keepMine,
    reloadLatest,
    onFramePatches,
    onFrameState,
    onFrameFlushed,
    resyncFrame,
  };
}
