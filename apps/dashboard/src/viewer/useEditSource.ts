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
  | { status: "ready"; text: string; baseText: string }
  | { status: "binary"; reason: string }
  | { status: "too_large"; size: number }
  | { status: "error"; message: string };

export interface UseEditSourceOptions {
  artifactId: string;
  /** Version currently loaded in the viewer. */
  version: number;
  /** Latest known artifact version (for conflict detection). */
  currentVersion: number;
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
  flush: () => Promise<boolean>;
  retry: () => Promise<void>;
  keepMine: () => Promise<void>;
  reloadLatest: () => void;
  reloadFile: (path: string) => void;
  resetSession: () => void;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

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
  format,
  entry,
  files: rawFiles,
  active,
  onSaved,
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
  loadedRef.current = loadedMap;
  const dirtyRef = useRef<Map<string, string>>(new Map());
  const sessionIdRef = useRef<string | null>(null);
  const expectedVersionRef = useRef<number>(Math.max(version, currentVersion));
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const pendingAgainRef = useRef(false);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onReloadLatestRef = useRef(onReloadLatest);
  onReloadLatestRef.current = onReloadLatest;

  // Keep expectedVersion tracking fresh when Edit Source is not active.
  useEffect(() => {
    if (!active) {
      expectedVersionRef.current = Math.max(version, currentVersion);
    }
  }, [active, version, currentVersion]);

  const cancelAllLoads = useCallback(() => {
    for (const ctrl of abortControllersRef.current.values()) {
      ctrl.abort();
    }
    abortControllersRef.current.clear();
  }, []);

  const resetSession = useCallback(() => {
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = undefined;
    cancelAllLoads();
    dirtyRef.current.clear();
    sessionIdRef.current = null;
    expectedVersionRef.current = Math.max(version, currentVersion);
    setLoadedMap(new Map());
    setHasLocalEdits(false);
    setSavedInSession(false);
    setFlushing(false);
    setError(null);
  }, [cancelAllLoads, version, currentVersion]);

  // Reset buffers whenever Edit Source closes or switches to a different artifact.
  // biome-ignore lint/correctness/useExhaustiveDependencies: session resets strictly on open/close or artifact switch, not on version bumps from our own autosaves
  useEffect(() => {
    if (!active) {
      resetSession();
      return;
    }
    sessionIdRef.current = `ies-${newNonce()}`;
    expectedVersionRef.current = Math.max(version, currentVersion);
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
        setLoadedMap((prev) => {
          const next = new Map(prev);
          next.set(path, {
            status: "binary",
            reason: "Binary asset (read-only)",
          });
          return next;
        });
        return;
      }

      if (meta.size > INLINE_EDIT_SOURCE_LIMITS.maxFileBytes) {
        setLoadedMap((prev) => {
          const next = new Map(prev);
          next.set(path, { status: "too_large", size: meta.size });
          return next;
        });
        return;
      }

      abortControllersRef.current.get(path)?.abort();
      const ctrl = new AbortController();
      abortControllersRef.current.set(path, ctrl);

      setLoadedMap((prev) => {
        const next = new Map(prev);
        next.set(path, { status: "loading" });
        return next;
      });

      const fetchVersion = expectedVersionRef.current;
      void fetch(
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
            setLoadedMap((prev) => {
              const next = new Map(prev);
              next.set(path, { status: "too_large", size: bytes.byteLength });
              return next;
            });
            return;
          }

          // Authoritative UTF-8 / binary validation via @oa/shared sniff.ts
          const head = bytesHead(bytes);
          const binKind = detectBinary(head.head);
          if (binKind) {
            setLoadedMap((prev) => {
              const next = new Map(prev);
              next.set(path, {
                status: "binary",
                reason: `This file is ${binKind} (read-only)`,
              });
              return next;
            });
            return;
          }
          if (!isUtf8Text(bytes, false)) {
            setLoadedMap((prev) => {
              const next = new Map(prev);
              next.set(path, {
                status: "binary",
                reason: "Non-UTF-8 binary file (read-only)",
              });
              return next;
            });
            return;
          }

          const text = utf8Decoder.decode(bytes);
          setLoadedMap((prev) => {
            const next = new Map(prev);
            next.set(path, { status: "ready", text, baseText: text });
            return next;
          });
        })
        .catch((err: unknown) => {
          if (ctrl.signal.aborted) return;
          const message =
            err instanceof Error ? err.message : `Couldn't load ${path}`;
          setLoadedMap((prev) => {
            const next = new Map(prev);
            next.set(path, { status: "error", message });
            return next;
          });
        })
        .finally(() => {
          if (abortControllersRef.current.get(path) === ctrl) {
            abortControllersRef.current.delete(path);
          }
        });
    },
    [active, artifactId, files],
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

    const batch = Array.from(dirtyRef.current.entries()).map(
      ([path, content]) => ({ path, content }),
    );
    const sessionId = sessionIdRef.current ?? `ies-${newNonce()}`;
    sessionIdRef.current = sessionId;

    setFlushing(true);
    try {
      const res = await api.send(
        "POST",
        R.inlineEditSource(artifactId),
        {
          editSessionId: sessionId,
          expectedVersion: expectedVersionRef.current,
          files: batch,
        },
        InlineEditSourceResultSchema,
      );

      expectedVersionRef.current = res.version;
      setSavedInSession(true);
      setError(null);

      // Update baseText for each saved file; keep dirty if edited again while in flight.
      const savedByPath = new Map(batch.map((f) => [f.path, f.content]));
      setLoadedMap((prev) => {
        const next = new Map(prev);
        for (const [p, savedText] of savedByPath) {
          const cur = next.get(p);
          if (cur && cur.status === "ready") {
            next.set(p, { ...cur, baseText: savedText });
            if (cur.text === savedText) {
              dirtyRef.current.delete(p);
            }
          } else if (dirtyRef.current.get(p) === savedText) {
            dirtyRef.current.delete(p);
          }
        }
        return next;
      });

      onSavedRef.current?.(res);
      return true;
    } catch (err) {
      if (
        err instanceof ApiClientError &&
        (err.status === 409 || err.code === "version_conflict")
      ) {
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
      setFlushing(false);
    }
  }, [artifactId]);

  const flush = useCallback(async (): Promise<boolean> => {
    if (inFlightRef.current) {
      pendingAgainRef.current = true;
      const prevOk = await inFlightRef.current;
      if (!prevOk) return false;
      if (dirtyRef.current.size === 0) return true;
    }
    const run = (async () => {
      let ok = await flushOnce();
      while (ok && pendingAgainRef.current && dirtyRef.current.size > 0) {
        pendingAgainRef.current = false;
        ok = await flushOnce();
      }
      pendingAgainRef.current = false;
      return ok;
    })();
    inFlightRef.current = run;
    try {
      return await run;
    } finally {
      if (inFlightRef.current === run) {
        inFlightRef.current = null;
      }
    }
  }, [flushOnce]);

  const scheduleAutosave = useCallback(() => {
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = undefined;
      void flush();
    }, INLINE_EDIT_DEBOUNCE_MS);
  }, [flush]);

  const onFileChange = useCallback(
    (path: string, nextText: string) => {
      const cur = loadedRef.current.get(path);
      if (cur?.status !== "ready") return;
      if (cur.text === nextText) return;

      setHasLocalEdits(true);
      if (nextText === cur.baseText) {
        dirtyRef.current.delete(path);
      } else {
        dirtyRef.current.set(path, nextText);
      }

      setLoadedMap((prev) => {
        const next = new Map(prev);
        const item = next.get(path);
        if (item && item.status === "ready") {
          next.set(path, { ...item, text: nextText });
        }
        return next;
      });

      setError((prev) => (prev?.kind === "error" ? null : prev));

      if (dirtyRef.current.size > 0) {
        scheduleAutosave();
      } else {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
    },
    [scheduleAutosave],
  );

  const retry = useCallback(async () => {
    setError(null);
    await flush();
  }, [flush]);

  const keepMine = useCallback(async () => {
    if (error?.kind === "conflict" && error.currentVersion !== undefined) {
      expectedVersionRef.current = error.currentVersion;
      // Start a fresh session ID so we allocate vN+1 cleanly instead of coalescing onto the external version.
      sessionIdRef.current = `ies-${newNonce()}`;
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
