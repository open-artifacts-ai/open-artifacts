import {
  bytesHead,
  detectBinary,
  type FileEntry,
  INLINE_EDIT_SOURCE_LIMITS,
  type InlineEditSourceResult,
  InlineEditSourceResultSchema,
  inferLanguage,
  isSourceEditableMetadata,
  isUtf8Text,
  R,
} from "@oa/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiClientError, api, requestInit } from "../api/client";
import { apiFetch } from "../api/dashboardBuild";
import { newNonce } from "./frame";
import { INLINE_EDIT_DEBOUNCE_MS, type InlineEditError } from "./useInlineEdit";

export interface SourceFileMeta {
  path: string;
  size: number;
  contentType: string;
  language: string;
  editableByMeta: boolean;
}

export type LoadedSourceFile =
  | { status: "loading" }
  | { status: "ready"; text: string; baseText: string; baseDigest?: string }
  | { status: "binary"; reason: string }
  | { status: "too_large"; size: number }
  | { status: "error"; message: string };

export interface EditSourceFlushResult {
  ok: boolean;
  /** True if any save has persisted during this Edit Source session (including this flush). */
  saved: boolean;
  /** Latest version saved during this Edit Source session, if any. */
  version?: number;
}

export interface UseEditSourceOptions {
  artifactId: string;
  /** Version currently loaded in the viewer. */
  version: number;
  /** Latest known artifact version (for conflict detection). */
  currentVersion: number;
  /** Entry contentHash (SHA-256 hex) of the loaded version, if known (catches same-version coalesced races). */
  contentHash?: string | null;
  /** Artifact format eligible for Edit Source. */
  format: "html" | "markdown" | "code" | undefined;
  /** Entry file path from VersionInfo. */
  entry: string | undefined;
  /** Bundle file list from VersionInfo. */
  files: readonly FileEntry[] | undefined;
  /** True while the Edit Source view is open. */
  active: boolean;
  /** Called when a source save commits a new or coalesced version. */
  onSaved?: (res: InlineEditSourceResult) => void;
  /** Invoked synchronously before a source save starts; returns an idempotent disposer invoked on settle (#4202). */
  onSaveStart?: () => () => void;
  /** Called when the user clicks "Reload latest" after a 409 conflict. */
  onReloadLatest?: (targetVersion?: number) => void;
}

export interface UseEditSourceReturn {
  files: readonly SourceFileMeta[];
  activePath: string | null;
  selectPath: (path: string) => void;
  loadedByPath: ReadonlyMap<string, LoadedSourceFile>;
  dirtyPaths: ReadonlySet<string>;
  hasLocalEdits: boolean;
  savedInSession: boolean;
  flushing: boolean;
  error: InlineEditError | null;
  /** Current text of the entry file (if loaded), for HTML/Markdown live preview. */
  entryText: string | null;
  /** Edited CSS buffers keyed by normalized relative path, for live HTML bundle preview. */
  editedCssFiles: ReadonlyMap<string, string>;
  onFileChange: (path: string, nextText: string) => void;
  flush: () => Promise<EditSourceFlushResult>;
  retry: () => Promise<void>;
  keepMine: () => Promise<void>;
  reloadLatest: () => void;
  reloadFile: (path: string) => void;
  resetSession: () => void;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

async function sha256Hex(bytes: Uint8Array): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return undefined;
  try {
    const digest = new Uint8Array(
      await subtle.digest("SHA-256", bytes as BufferSource),
    );
    return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
}

function parseConflictVersion(details: unknown): number | undefined {
  if (!details || typeof details !== "object") return undefined;
  const v = (details as { currentVersion?: unknown }).currentVersion;
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined;
}

function defaultEntryName(
  format: "html" | "markdown" | "code" | undefined,
): string {
  if (format === "markdown") return "README.md";
  if (format === "code") return "source.txt";
  return "index.html";
}

function sortBundleFiles(
  rawFiles: readonly FileEntry[] | undefined,
  entry: string | undefined,
  format: "html" | "markdown" | "code" | undefined,
): SourceFileMeta[] {
  const list: FileEntry[] =
    rawFiles && rawFiles.length > 0
      ? [...rawFiles]
      : entry
        ? [{ path: entry, size: 0, contentType: "text/plain; charset=utf-8" }]
        : [
            {
              path: defaultEntryName(format),
              size: 0,
              contentType:
                format === "html"
                  ? "text/html; charset=utf-8"
                  : format === "markdown"
                    ? "text/markdown; charset=utf-8"
                    : "text/plain; charset=utf-8",
            },
          ];

  const mapped: SourceFileMeta[] = list.map((f) => ({
    path: f.path,
    size: f.size,
    contentType: f.contentType,
    language: inferLanguage(f.path),
    editableByMeta: isSourceEditableMetadata(f.path, f.contentType),
  }));

  mapped.sort((a, b) => {
    if (entry && a.path === entry) return -1;
    if (entry && b.path === entry) return 1;
    if (a.editableByMeta !== b.editableByMeta) {
      return a.editableByMeta ? -1 : 1;
    }
    return a.path.localeCompare(b.path);
  });

  return mapped;
}

export function useEditSource({
  artifactId,
  version,
  currentVersion,
  contentHash,
  format,
  entry,
  files: rawFiles,
  active,
  onSaved,
  onSaveStart,
  onReloadLatest,
}: UseEditSourceOptions): UseEditSourceReturn {
  const files = useMemo(
    () => sortBundleFiles(rawFiles, entry, format),
    [rawFiles, entry, format],
  );
  const entryPath = entry ?? files[0]?.path ?? null;

  const [activePath, setActivePath] = useState<string | null>(entryPath);
  const [loadedMap, setLoadedMap] = useState<Map<string, LoadedSourceFile>>(
    () => new Map(),
  );
  const [hasLocalEdits, setHasLocalEdits] = useState(false);
  const [savedInSession, setSavedInSession] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [error, setError] = useState<InlineEditError | null>(null);

  const loadedRef = useRef(loadedMap);
  const dirtyRef = useRef<Map<string, string>>(new Map());
  const inFlightFilesRef = useRef<Map<string, string>>(new Map());
  const uncertainPathsRef = useRef<Set<string>>(new Set());
  const sessionIdRef = useRef<string | null>(null);
  const sessionGenRef = useRef(0);
  const expectedVersionRef = useRef<number>(Math.max(version, currentVersion));
  const expectedContentHashRef = useRef<string | null>(contentHash ?? null);
  const skipHashCheckRef = useRef(false);
  const savedInSessionRef = useRef(false);
  const latestSavedVersionRef = useRef<number | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const inFlightRef = useRef<Promise<EditSourceFlushResult> | null>(null);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onSaveStartRef = useRef(onSaveStart);
  onSaveStartRef.current = onSaveStart;
  const onReloadLatestRef = useRef(onReloadLatest);
  onReloadLatestRef.current = onReloadLatest;
  const activeSaveDisposersRef = useRef(new Set<() => void>());

  const startSourceSave = useCallback(() => {
    const endExternal = onSaveStartRef.current?.();
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      activeSaveDisposersRef.current.delete(end);
      endExternal?.();
    };
    activeSaveDisposersRef.current.add(end);
    return end;
  }, []);

  const updateLoaded = useCallback(
    (mutate: (next: Map<string, LoadedSourceFile>) => void) => {
      const next = new Map(loadedRef.current);
      mutate(next);
      loadedRef.current = next;
      setLoadedMap(next);
    },
    [],
  );

  // Keep expectedVersion & expectedContentHash tracking fresh when Edit Source is not active.
  useEffect(() => {
    if (!active) {
      expectedVersionRef.current = Math.max(version, currentVersion);
      expectedContentHashRef.current = contentHash ?? null;
    }
  }, [active, version, currentVersion, contentHash]);

  const cancelAllLoads = useCallback(() => {
    for (const ctrl of abortControllersRef.current.values()) {
      ctrl.abort();
    }
    abortControllersRef.current.clear();
  }, []);

  const resetSession = useCallback(() => {
    sessionGenRef.current += 1;
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = undefined;
    cancelAllLoads();
    dirtyRef.current.clear();
    inFlightFilesRef.current.clear();
    uncertainPathsRef.current.clear();
    inFlightRef.current = null;
    sessionIdRef.current = null;
    expectedVersionRef.current = Math.max(version, currentVersion);
    expectedContentHashRef.current = contentHash ?? null;
    skipHashCheckRef.current = false;
    savedInSessionRef.current = false;
    latestSavedVersionRef.current = null;
    const empty = new Map<string, LoadedSourceFile>();
    loadedRef.current = empty;
    setLoadedMap(empty);
    setHasLocalEdits(false);
    setSavedInSession(false);
    setFlushing(false);
    setError(null);
  }, [cancelAllLoads, version, currentVersion, contentHash]);

  // Reset buffers whenever Edit Source closes or switches to a different artifact.
  // biome-ignore lint/correctness/useExhaustiveDependencies: session resets strictly on open/close or artifact switch, not on version bumps from our own autosaves
  useEffect(() => {
    if (!active) {
      resetSession();
      return;
    }
    sessionIdRef.current = `ies-${newNonce()}`;
    expectedVersionRef.current = Math.max(version, currentVersion);
    expectedContentHashRef.current = contentHash ?? null;
    skipHashCheckRef.current = false;
    setActivePath((prev) =>
      prev && files.some((f) => f.path === prev) ? prev : entryPath,
    );
  }, [active, artifactId, entryPath]);

  // Ensure activePath stays valid if versionInfo arrives after Edit Source opens.
  useEffect(() => {
    if (!active) return;
    if (!activePath || !files.some((f) => f.path === activePath)) {
      setActivePath(entryPath);
    }
  }, [active, activePath, entryPath, files]);

  // Clean up timers and in-flight file fetches on unmount.
  useEffect(() => {
    return () => {
      clearTimeout(debounceTimerRef.current);
      cancelAllLoads();
      for (const endSave of Array.from(activeSaveDisposersRef.current)) {
        endSave();
      }
    };
  }, [cancelAllLoads]);

  const loadFile = useCallback(
    (path: string, force = false) => {
      if (!active) return;
      const meta = files.find((f) => f.path === path);
      if (!meta) return;
      const existing = loadedRef.current.get(path);
      if (!force && existing && existing.status !== "error") return;

      if (!meta.editableByMeta) {
        updateLoaded((next) => {
          next.set(path, {
            status: "binary",
            reason: "Binary asset (read-only)",
          });
        });
        return;
      }

      if (meta.size > INLINE_EDIT_SOURCE_LIMITS.maxFileBytes) {
        updateLoaded((next) => {
          next.set(path, { status: "too_large", size: meta.size });
        });
        return;
      }

      abortControllersRef.current.get(path)?.abort();
      const ctrl = new AbortController();
      abortControllersRef.current.set(path, ctrl);

      updateLoaded((next) => {
        next.set(path, { status: "loading" });
      });

      const fetchVersion = expectedVersionRef.current;
      void apiFetch(
        R.versionFile(artifactId, fetchVersion, path),
        requestInit({ method: "GET", signal: ctrl.signal, cache: "no-store" }),
      )
        .then(async (res) => {
          if (!res.ok) {
            throw new Error(`Couldn't load ${path} (HTTP ${res.status})`);
          }
          const buf = await res.arrayBuffer();
          if (ctrl.signal.aborted) return;
          const bytes = new Uint8Array(buf);
          if (bytes.byteLength > INLINE_EDIT_SOURCE_LIMITS.maxFileBytes) {
            updateLoaded((next) => {
              next.set(path, { status: "too_large", size: bytes.byteLength });
            });
            return;
          }

          // Authoritative UTF-8 / binary validation via @oa/shared sniff.ts
          const head = bytesHead(bytes);
          const binKind = detectBinary(head.head);
          if (binKind) {
            updateLoaded((next) => {
              next.set(path, {
                status: "binary",
                reason: `This file is ${binKind} (read-only)`,
              });
            });
            return;
          }
          if (!isUtf8Text(bytes, false)) {
            updateLoaded((next) => {
              next.set(path, {
                status: "binary",
                reason: "Non-UTF-8 binary file (read-only)",
              });
            });
            return;
          }

          const text = utf8Decoder.decode(bytes);
          const baseDigest = await sha256Hex(bytes);
          if (ctrl.signal.aborted) return;
          if (
            path === entryPath &&
            baseDigest &&
            !expectedContentHashRef.current
          ) {
            expectedContentHashRef.current = baseDigest;
          }
          updateLoaded((next) => {
            next.set(path, {
              status: "ready",
              text,
              baseText: text,
              ...(baseDigest ? { baseDigest } : {}),
            });
          });
        })
        .catch((err: unknown) => {
          if (ctrl.signal.aborted) return;
          const message =
            err instanceof Error ? err.message : `Couldn't load ${path}`;
          updateLoaded((next) => {
            next.set(path, { status: "error", message });
          });
        })
        .finally(() => {
          if (abortControllersRef.current.get(path) === ctrl) {
            abortControllersRef.current.delete(path);
          }
        });
    },
    [active, artifactId, entryPath, files, updateLoaded],
  );

  // Load the active file (and entry file for live HTML/Markdown preview) whenever activePath changes.
  useEffect(() => {
    if (!active) return;
    if (activePath) loadFile(activePath);
    if (entryPath && entryPath !== activePath && format !== "code") {
      loadFile(entryPath);
    }
  }, [active, activePath, entryPath, format, loadFile]);

  const flushOnce = useCallback(async (): Promise<boolean> => {
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = undefined;

    if (dirtyRef.current.size === 0) return true;

    const gen = sessionGenRef.current;
    const skipHash = skipHashCheckRef.current;
    const batch = Array.from(dirtyRef.current.entries()).map(
      ([path, content]) => {
        const cur = loadedRef.current.get(path);
        const expectedDigest =
          !skipHash && cur?.status === "ready" ? cur.baseDigest : undefined;
        return {
          path,
          content,
          ...(expectedDigest ? { expectedDigest } : {}),
        };
      },
    );
    const sessionId = sessionIdRef.current ?? `ies-${newNonce()}`;
    sessionIdRef.current = sessionId;

    inFlightFilesRef.current.clear();
    for (const f of batch) {
      inFlightFilesRef.current.set(f.path, f.content);
    }

    const endSave = startSourceSave();
    try {
      const payload: {
        editSessionId: string;
        expectedVersion: number;
        expectedContentHash?: string;
        files: Array<{
          path: string;
          content: string;
          expectedDigest?: string;
        }>;
      } = {
        editSessionId: sessionId,
        expectedVersion: expectedVersionRef.current,
        files: batch,
      };
      if (!skipHash && expectedContentHashRef.current) {
        payload.expectedContentHash = expectedContentHashRef.current;
      }

      const res = await api.send(
        "POST",
        R.inlineEditSource(artifactId),
        payload,
        InlineEditSourceResultSchema,
      );

      if (sessionGenRef.current !== gen) return true;

      inFlightFilesRef.current.clear();
      for (const f of batch) {
        uncertainPathsRef.current.delete(f.path);
      }
      expectedVersionRef.current = res.version;
      expectedContentHashRef.current = res.contentHash;
      skipHashCheckRef.current = false;
      savedInSessionRef.current = true;
      latestSavedVersionRef.current = res.version;
      setSavedInSession(true);
      setError(null);

      // Compute fallback per-file digests when server response omitted fileDigests (e.g. mocks).
      const savedDigests = new Map<string, string | undefined>();
      for (const f of batch) {
        const serverDigest = res.fileDigests?.[f.path];
        if (serverDigest) {
          savedDigests.set(f.path, serverDigest);
        } else {
          savedDigests.set(
            f.path,
            await sha256Hex(utf8Encoder.encode(f.content)),
          );
        }
      }
      if (sessionGenRef.current !== gen) return true;

      // Synchronously update baseText/baseDigest and reconcile dirtyRef so edits or
      // undos performed while this save was in flight are preserved for a follow-up flush.
      const savedByPath = new Map(batch.map((f) => [f.path, f.content]));
      updateLoaded((next) => {
        for (const [p, savedText] of savedByPath) {
          const cur = next.get(p);
          const nextDigest = savedDigests.get(p);
          if (cur && cur.status === "ready") {
            next.set(p, {
              ...cur,
              baseText: savedText,
              ...(nextDigest ? { baseDigest: nextDigest } : {}),
            });
            if (cur.text === savedText) {
              dirtyRef.current.delete(p);
            } else {
              dirtyRef.current.set(p, cur.text);
            }
          } else if (dirtyRef.current.get(p) === savedText) {
            dirtyRef.current.delete(p);
          }
        }
      });

      onSavedRef.current?.(res);
      return true;
    } catch (err) {
      if (sessionGenRef.current !== gen) return false;
      inFlightFilesRef.current.clear();
      // Never discard a queued undo/edit from dirtyRef after a failed save: the server
      // may have committed before the response was lost (or changed concurrently on 409),
      // so clicking Retry / Keep mine must still persist the user's current buffer.
      const isConflict =
        err instanceof ApiClientError &&
        (err.status === 409 || err.code === "version_conflict");
      const isDefiniteNonCommit4xx =
        err instanceof ApiClientError &&
        err.status >= 400 &&
        err.status < 500 &&
        !isConflict;
      if (!isDefiniteNonCommit4xx) {
        for (const f of batch) {
          uncertainPathsRef.current.add(f.path);
        }
      }
      if (isConflict) {
        const serverVer = parseConflictVersion(err.details);
        setError({
          kind: "conflict",
          message:
            serverVer !== undefined
              ? `Version ${serverVer} was published while you were editing. Your local edits are safe.`
              : err.message ||
                "A newer version was published while you were editing. Your local edits are safe.",
          currentVersion: serverVer,
        });
        return false;
      }
      const msg =
        err instanceof ApiClientError
          ? err.message
          : "Couldn't save your last source edit. Keep editing or retry.";
      setError({ kind: "error", message: msg });
      return false;
    } finally {
      if (sessionGenRef.current === gen) {
        inFlightFilesRef.current.clear();
      }
      endSave();
    }
  }, [artifactId, startSourceSave, updateLoaded]);

  const flushRef = useRef<() => Promise<EditSourceFlushResult>>(async () => ({
    ok: true,
    saved: false,
  }));

  const scheduleAutosave = useCallback(() => {
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = undefined;
      void flushRef.current();
    }, INLINE_EDIT_DEBOUNCE_MS);
  }, []);

  const flush = useCallback(async (): Promise<EditSourceFlushResult> => {
    const gen = sessionGenRef.current;
    // Loop until any in-flight flush completes AND dirtyRef is completely drained
    // (or an error/conflict/session reset stops persistence), so Done never returns
    // ok: true while queued edits or undos remain unpersisted.
    while (inFlightRef.current || dirtyRef.current.size > 0) {
      if (inFlightRef.current) {
        const prev = await inFlightRef.current;
        if (!prev.ok || sessionGenRef.current !== gen) return prev;
        continue;
      }
      const run = (async (): Promise<EditSourceFlushResult> => {
        setFlushing(true);
        try {
          let ok = true;
          while (
            ok &&
            dirtyRef.current.size > 0 &&
            sessionGenRef.current === gen
          ) {
            ok = await flushOnce();
          }
          return {
            ok,
            saved: savedInSessionRef.current,
            ...(latestSavedVersionRef.current !== null
              ? { version: latestSavedVersionRef.current }
              : {}),
          };
        } finally {
          if (sessionGenRef.current === gen) {
            setFlushing(false);
          }
        }
      })();
      inFlightRef.current = run;
      try {
        const res = await run;
        if (!res.ok || sessionGenRef.current !== gen) return res;
      } finally {
        if (inFlightRef.current === run) {
          inFlightRef.current = null;
        }
      }
    }
    return {
      ok: true,
      saved: savedInSessionRef.current,
      ...(latestSavedVersionRef.current !== null
        ? { version: latestSavedVersionRef.current }
        : {}),
    };
  }, [flushOnce]);

  flushRef.current = flush;

  const onFileChange = useCallback(
    (path: string, nextText: string) => {
      const cur = loadedRef.current.get(path);
      if (cur?.status !== "ready") return;
      if (cur.text === nextText) return;

      setHasLocalEdits(true);
      const keepDirtyEvenAtBase =
        inFlightFilesRef.current.has(path) ||
        uncertainPathsRef.current.has(path);
      if (!keepDirtyEvenAtBase && nextText === cur.baseText) {
        dirtyRef.current.delete(path);
      } else {
        // Keep the file queued even when undoing back to pre-flight baseText so a
        // follow-up save (or Retry after an uncertain failure) persists the undo.
        dirtyRef.current.set(path, nextText);
      }

      updateLoaded((next) => {
        const item = next.get(path);
        if (item && item.status === "ready") {
          next.set(path, { ...item, text: nextText });
        }
      });

      setError((prev) => (prev?.kind === "error" ? null : prev));

      if (dirtyRef.current.size > 0) {
        scheduleAutosave();
      } else {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
    },
    [scheduleAutosave, updateLoaded],
  );

  const retry = useCallback(async () => {
    setError(null);
    await flush();
  }, [flush]);

  const keepMine = useCallback(async () => {
    if (error?.kind === "conflict") {
      if (error.currentVersion !== undefined) {
        expectedVersionRef.current = error.currentVersion;
      }
      // Start a fresh session ID so we allocate vN+1 cleanly instead of coalescing
      // onto the external version, and bypass stale hash guards for this explicit overwrite.
      sessionIdRef.current = `ies-${newNonce()}`;
      skipHashCheckRef.current = true;
    }
    setError(null);
    await flush();
  }, [error, flush]);

  const reloadLatest = useCallback(() => {
    const targetVer =
      error?.kind === "conflict" ? error.currentVersion : undefined;
    resetSession();
    onReloadLatestRef.current?.(targetVer);
  }, [error, resetSession]);

  const selectPath = useCallback(
    (path: string) => {
      setActivePath(path);
      loadFile(path);
    },
    [loadFile],
  );

  const reloadFile = useCallback(
    (path: string) => {
      loadFile(path, true);
    },
    [loadFile],
  );

  const dirtyPaths = useMemo(() => {
    const set = new Set<string>();
    for (const [p, item] of loadedMap) {
      if (item.status === "ready" && item.text !== item.baseText) {
        set.add(p);
      }
    }
    return set;
  }, [loadedMap]);

  const entryText = useMemo(() => {
    if (!entryPath) return null;
    const item = loadedMap.get(entryPath);
    return item && item.status === "ready" ? item.text : null;
  }, [entryPath, loadedMap]);

  const editedCssFiles = useMemo(() => {
    const map = new Map<string, string>();
    for (const [p, item] of loadedMap) {
      if (
        item.status === "ready" &&
        /\.css$/i.test(p) &&
        (hasLocalEdits || item.text !== item.baseText)
      ) {
        map.set(p, item.text);
      }
    }
    return map;
  }, [loadedMap, hasLocalEdits]);

  return {
    files,
    activePath,
    selectPath,
    loadedByPath: loadedMap,
    dirtyPaths,
    hasLocalEdits,
    savedInSession,
    flushing,
    error,
    entryText,
    editedCssFiles,
    onFileChange,
    flush,
    retry,
    keepMine,
    reloadLatest,
    reloadFile,
    resetSession,
  };
}
