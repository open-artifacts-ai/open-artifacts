import {
  bytesHead,
  canonicalPresenterNotesJson,
  detectBinary,
  type FileEntry,
  inferLanguage,
  isSourceEditableMetadata,
  isUtf8Text,
  type PresenterNotes,
  PresenterNotesSchema,
  R,
  SLIDES_EDIT_LIMITS,
  SLIDES_MANIFEST_PATH,
  type SlidesEditResult,
  SlidesEditResultSchema,
  type SlidesManifest,
  SlidesManifestSchema,
} from "@oa/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { ApiClientError, api, requestInit } from "../../api/client";
import { apiFetch } from "../../api/dashboardBuild";
import { newNonce } from "../frame";
import { fetchSlides } from "../slides";
import type { LoadedSourceFile, SourceFileMeta } from "../useEditSource";
import {
  addCanvasShapeElementInDeck,
  addCanvasTextElementInDeck,
  cycleCanvasElementColorInDeck,
  deleteCanvasElementInDeck,
  moveCanvasElementInDeck,
  resizeCanvasElementInDeck,
  type SlideCanvasMutationResult,
  setCanvasElementColorInDeck,
  UNSUPPORTED_CANVAS_HTML_ERROR,
  updateCanvasElementTextInDeck,
} from "./slideCanvasHtml";
import {
  addSlideToDeck,
  canMutateDeckHtml,
  deleteSlideFromDeck,
  duplicateSlideInDeck,
  reorderSlideInDeck,
  UNSUPPORTED_DECK_HTML_ERROR,
} from "./slideDeckHtml";

/** Debounce window for silent auto-save of speaker notes and source edits (#4139). */
export const SLIDES_AUTOSAVE_DEBOUNCE_MS = 600;

export type SlidesEditError =
  | { kind: "error"; message: string }
  | { kind: "unsupported_layout"; message: string }
  | { kind: "conflict"; message: string; currentVersion?: number };

export interface UseSlidesEditorOptions {
  artifactId: string;
  version: number;
  currentVersion: number;
  contentHash?: string | null;
  entry: string | undefined;
  files: readonly FileEntry[] | undefined;
  /** True when `slides.enabled && slides.manual_edit` are both on and viewer is on a Slides artifact. */
  enabled: boolean;
  /** True when the current user can mutate slides & read/write editor-only speaker notes. */
  canEdit: boolean;
  /** True when raw source escape hatch pane is active. */
  sourceMode: boolean;
  onSaveStart?: () => () => void;
  onSaved?: (
    result: SlidesEditResult,
    meta: {
      bundleChanged: boolean;
      targetSlideIndex?: number;
      /** The `frameRev` this save covers. */
      frameRev: number;
    },
  ) => void;
  onNotesChanged?: (notes: PresenterNotes) => void;
  onReloadLatest?: (targetVersion?: number) => void;
  /** Optional hook awaited before sending POST /slides/edit so companion inline iframe edits commit first. */
  onBeforeCommit?: () => Promise<boolean>;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

async function sha256NotesHex(notes: PresenterNotes): Promise<string | null> {
  if (!globalThis.crypto?.subtle) return null;
  try {
    const bytes = utf8Encoder.encode(canonicalPresenterNotesJson(notes));
    const digest = new Uint8Array(
      await globalThis.crypto.subtle.digest("SHA-256", bytes),
    );
    return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

function parseConflictVersion(details: unknown): number | undefined {
  if (!details || typeof details !== "object") return undefined;
  const v = (details as { currentVersion?: unknown }).currentVersion;
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined;
}

function sortSlideBundleFiles(
  rawFiles: readonly FileEntry[] | undefined,
  entry: string | undefined,
): SourceFileMeta[] {
  const list: FileEntry[] =
    rawFiles && rawFiles.length > 0
      ? [...rawFiles]
      : [
          {
            path: entry ?? "deck.html",
            size: 0,
            contentType: "text/html; charset=utf-8",
          },
          {
            path: SLIDES_MANIFEST_PATH,
            size: 0,
            contentType: "application/json; charset=utf-8",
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
    if (!entry && /\.html?$/i.test(a.path) && !/\.html?$/i.test(b.path))
      return -1;
    if (!entry && /\.html?$/i.test(b.path) && !/\.html?$/i.test(a.path))
      return 1;
    if (a.path === SLIDES_MANIFEST_PATH) return -1;
    if (b.path === SLIDES_MANIFEST_PATH) return 1;
    if (a.editableByMeta !== b.editableByMeta) {
      return a.editableByMeta ? -1 : 1;
    }
    return a.path.localeCompare(b.path);
  });
  return mapped;
}

/**
 * Manages Slides manual editing state (manifest, HTML deck, private speaker notes,
 * raw source files) and silent auto-save (#4139, #4232).
 *
 * Silent auto-save invariant: NEVER exposes "Saving..." / "Saved" UI copy on success;
 * surfaces `error` ONLY on failure or 409 version conflict.
 */
export function useSlidesEditor({
  artifactId,
  version,
  currentVersion,
  contentHash,
  entry,
  files: rawFiles,
  enabled,
  canEdit,
  sourceMode,
  onSaveStart,
  onSaved,
  onNotesChanged,
  onReloadLatest,
  onBeforeCommit,
}: UseSlidesEditorOptions) {
  const files = useMemo(
    () => sortSlideBundleFiles(rawFiles, entry),
    [rawFiles, entry],
  );
  const entryPath =
    entry ??
    files.find((f) => f.path !== SLIDES_MANIFEST_PATH)?.path ??
    "deck.html";

  const [deck, setDeck] = useState<SlidesManifest | null>(null);
  const [deckHtml, setDeckHtml] = useState<string | null>(null);
  const [notes, setNotes] = useState<PresenterNotes>({});
  const [notesLoaded, setNotesLoaded] = useState(false);
  const [error, setError] = useState<SlidesEditError | null>(null);
  const [flushing, setFlushing] = useState(false);

  // Source escape hatch file state (reusing EditSourcePane contract).
  const [activePath, setActivePath] = useState<string | null>(entryPath);
  const [loadedMap, setLoadedMap] = useState<Map<string, LoadedSourceFile>>(
    () => new Map(),
  );
  const [hasLocalSourceEdits, setHasLocalSourceEdits] = useState(false);

  const deckRef = useRef<SlidesManifest | null>(deck);
  deckRef.current = deck;
  const deckHtmlRef = useRef<string | null>(deckHtml);
  deckHtmlRef.current = deckHtml;
  const notesRef = useRef<PresenterNotes>(notes);
  notesRef.current = notes;
  const notesLoadedRef = useRef<boolean>(notesLoaded);
  notesLoadedRef.current = notesLoaded;
  const baseNotesHashRef = useRef<string | null>(null);
  /** #5257: the notes as last saved, and what was typed into them since. */
  const baseNotesRef = useRef<PresenterNotes>({});
  const typedNotesRef = useRef<Map<string, string>>(new Map());
  const loadedRef = useRef(loadedMap);

  const sessionIdRef = useRef<string>(`sle-${newNonce()}`);
  const usedElementIdsRef = useRef<Set<string>>(new Set());
  const sessionGenRef = useRef(0);
  const localRevRef = useRef(0);
  const manifestRevRef = useRef(0);
  const htmlRevRef = useRef(0);
  const notesRevRef = useRef(0);
  // #5257: counts the changes the live slide frame did not make itself. A frame
  // loaded at the current count shows exactly what the editor holds.
  const frameRevRef = useRef(0);
  const [frameRev, setFrameRev] = useState(0);
  const outdateFrame = useCallback(() => {
    frameRevRef.current += 1;
    setFrameRev(frameRevRef.current);
  }, []);
  const expectedVersionRef = useRef<number>(version);
  const expectedContentHashRef = useRef<string | null>(contentHash ?? null);
  const skipHashCheckRef = useRef(false);
  const lastInlineSyncedVerRef = useRef<number | null>(null);
  const inlineSyncAbortRef = useRef<AbortController | null>(null);
  const inlineSyncPromiseRef = useRef<Promise<void> | null>(null);

  // Pending dirty state queued for silent auto-save.
  const dirtyFilesRef = useRef<Map<string, string>>(new Map());
  const dirtyNotesRef = useRef<boolean>(false);
  const pendingTargetSlideRef = useRef<number | undefined>(undefined);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  /** #5685: the dirty buffers above, as state. Call after changing them. */
  const [unsaved, setUnsaved] = useState(false);
  const syncUnsaved = useCallback(() => {
    setUnsaved(dirtyFilesRef.current.size > 0 || dirtyNotesRef.current);
  }, []);
  const fileSaveInFlightCountRef = useRef(0);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());

  const onSaveStartRef = useRef(onSaveStart);
  onSaveStartRef.current = onSaveStart;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onNotesChangedRef = useRef(onNotesChanged);
  onNotesChangedRef.current = onNotesChanged;
  const onReloadLatestRef = useRef(onReloadLatest);
  onReloadLatestRef.current = onReloadLatest;
  const onBeforeCommitRef = useRef(onBeforeCommit);
  onBeforeCommitRef.current = onBeforeCommit;

  // Keep expectedVersion fresh when no edits are pending or in flight.
  useEffect(() => {
    if (
      dirtyFilesRef.current.size === 0 &&
      !dirtyNotesRef.current &&
      inFlightRef.current === null
    ) {
      expectedVersionRef.current = enabled
        ? Math.max(version, currentVersion)
        : version;
      if (
        contentHash &&
        (lastInlineSyncedVerRef.current === null ||
          version > lastInlineSyncedVerRef.current)
      ) {
        expectedContentHashRef.current = contentHash;
      }
    }
  }, [enabled, version, currentVersion, contentHash]);

  // Reset session when artifact changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset strictly on artifact switch, not on version bumps from our own autosaves
  useEffect(() => {
    void artifactId;
    sessionGenRef.current += 1;
    localRevRef.current += 1;
    manifestRevRef.current += 1;
    htmlRevRef.current += 1;
    notesRevRef.current += 1;
    sessionIdRef.current = `sle-${newNonce()}`;
    usedElementIdsRef.current = new Set();
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = undefined;
    dirtyFilesRef.current.clear();
    dirtyNotesRef.current = false;
    typedNotesRef.current.clear();
    pendingTargetSlideRef.current = undefined;
    skipHashCheckRef.current = false;
    expectedVersionRef.current = enabled
      ? Math.max(version, currentVersion)
      : version;
    expectedContentHashRef.current = contentHash ?? null;
    lastInlineSyncedVerRef.current = null;
    inlineSyncAbortRef.current?.abort();
    inlineSyncAbortRef.current = null;
    inlineSyncPromiseRef.current = null;
    notesLoadedRef.current = false;
    baseNotesHashRef.current = null;
    setDeck(null);
    setDeckHtml(null);
    setNotes({});
    setNotesLoaded(false);
    setError(null);
    setHasLocalSourceEdits(false);
    setActivePath(entryPath);
    const empty = new Map<string, LoadedSourceFile>();
    loadedRef.current = empty;
    setLoadedMap(empty);
    syncUnsaved();
  }, [artifactId]);

  const updateLoaded = useCallback(
    (mutate: (next: Map<string, LoadedSourceFile>) => void) => {
      const next = new Map(loadedRef.current);
      mutate(next);
      loadedRef.current = next;
      setLoadedMap(next);
    },
    [],
  );

  // Load slides.json, entry HTML, and private presenterNotes when enabled.
  // When disabled (e.g., flag off or viewing a historical /v/N version), clear
  // editor state and do NOT fetch so historical manifests are never overridden.
  useEffect(() => {
    if (!enabled) {
      localRevRef.current += 1;
      manifestRevRef.current += 1;
      htmlRevRef.current += 1;
      notesRevRef.current += 1;
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = undefined;
      dirtyFilesRef.current.clear();
      dirtyNotesRef.current = false;
      typedNotesRef.current.clear();
      notesLoadedRef.current = false;
      baseNotesHashRef.current = null;
      setDeck(null);
      setDeckHtml(null);
      setNotes({});
      setNotesLoaded(false);
      setError(null);
      syncUnsaved();
      return;
    }
    if (
      deckRef.current !== null &&
      (dirtyFilesRef.current.size > 0 ||
        dirtyNotesRef.current ||
        inFlightRef.current !== null)
    ) {
      return;
    }
    const abort = new AbortController();
    const fetchManifestRev = manifestRevRef.current;
    const fetchHtmlRev = htmlRevRef.current;
    const fetchNotesRev = notesRevRef.current;
    const fetchVer =
      dirtyFilesRef.current.size > 0 || dirtyNotesRef.current
        ? Math.max(version, expectedVersionRef.current)
        : version;

    void fetchSlides(artifactId, fetchVer, abort.signal).then(
      (manifest) => {
        if (
          abort.signal.aborted ||
          manifestRevRef.current !== fetchManifestRev ||
          dirtyFilesRef.current.has(SLIDES_MANIFEST_PATH) ||
          inFlightRef.current !== null
        )
          return;
        deckRef.current = manifest;
        setDeck(manifest);
        const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
        updateLoaded((next) => {
          next.set(SLIDES_MANIFEST_PATH, {
            status: "ready",
            text: manifestText,
            baseText: manifestText,
          });
        });
      },
      () => {
        // SlidesControls handles manifest load failures.
      },
    );

    // #4232 Slice 3: commenters read deck.html too, to suggest canvas edits.
    if (entryPath) {
      void apiFetch(
        R.versionFile(artifactId, fetchVer, entryPath),
        requestInit({ method: "GET", signal: abort.signal, cache: "no-store" }),
      )
        .then(async (res) => {
          if (!res.ok) return;
          const text = await res.text();
          if (
            abort.signal.aborted ||
            htmlRevRef.current !== fetchHtmlRev ||
            dirtyFilesRef.current.has(entryPath) ||
            inFlightRef.current !== null
          )
            return;
          deckHtmlRef.current = text;
          setDeckHtml(text);
          updateLoaded((next) => {
            next.set(entryPath, {
              status: "ready",
              text,
              baseText: text,
            });
          });
        })
        .catch(() => {});
    }

    if (canEdit && entryPath) {
      void api
        .get(
          R.presenterNotes(artifactId, fetchVer),
          z.object({ notes: PresenterNotesSchema }),
          abort.signal,
        )
        .then(
          async (res) => {
            if (
              abort.signal.aborted ||
              notesRevRef.current !== fetchNotesRev ||
              dirtyNotesRef.current ||
              inFlightRef.current !== null
            )
              return;
            notesRef.current = res.notes;
            baseNotesRef.current = res.notes;
            typedNotesRef.current.clear();
            setNotes(res.notes);
            notesLoadedRef.current = true;
            setNotesLoaded(true);
            const hash = await sha256NotesHex(res.notes);
            if (
              !abort.signal.aborted &&
              notesRevRef.current === fetchNotesRev &&
              !dirtyNotesRef.current
            ) {
              baseNotesHashRef.current = hash;
            }
          },
          () => {
            // Keep notesLoaded false on fetch failure so subsequent slide mutations
            // omit presenterNotes and never erase existing server-side speaker notes.
            if (
              !abort.signal.aborted &&
              notesRevRef.current === fetchNotesRev &&
              !dirtyNotesRef.current
            ) {
              notesLoadedRef.current = false;
              baseNotesHashRef.current = null;
              setNotesLoaded(false);
            }
          },
        );
    }

    return () => abort.abort();
  }, [
    enabled,
    canEdit,
    artifactId,
    version,
    entryPath,
    updateLoaded,
    syncUnsaved,
  ]);

  // Clean up timers & in-flight fetches on unmount.
  useEffect(() => {
    return () => {
      clearTimeout(debounceTimerRef.current);
      for (const ctrl of abortControllersRef.current.values()) ctrl.abort();
      abortControllersRef.current.clear();
    };
  }, []);

  const flushOnce = useCallback(async (): Promise<boolean> => {
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = undefined;

    if (!canEdit) return true;
    const hasDirtyFiles = dirtyFilesRef.current.size > 0;
    const hasDirtyNotes = dirtyNotesRef.current;
    if (!hasDirtyFiles && !hasDirtyNotes) return true;

    const gen = sessionGenRef.current;
    // Wait for companion real-iframe inline edits to commit first so notes/slides
    // saves always build on the latest persisted version instead of hitting 409.
    if (onBeforeCommitRef.current) {
      const ok = await onBeforeCommitRef.current();
      if (!ok || sessionGenRef.current !== gen) return false;
    }
    const revAtSend = localRevRef.current;
    const manifestRevAtSend = manifestRevRef.current;
    const htmlRevAtSend = htmlRevRef.current;
    const notesRevAtSend = notesRevRef.current;
    const frameRevAtSend = frameRevRef.current;
    const filesBatch = Array.from(dirtyFilesRef.current.entries()).map(
      ([path, content]) => ({ path, content }),
    );
    const notesSnapshot = { ...notesRef.current };
    // Only send presenterNotes when notes were actually loaded AND explicitly mutated;
    // omit presenterNotes on pure deck/source edits or when notes failed/haven't loaded
    // so the server preserves existing speaker notes (#4232).
    const sendNotes = hasDirtyNotes && notesLoadedRef.current;
    if (filesBatch.length === 0 && !sendNotes) return true;
    const targetSlide = pendingTargetSlideRef.current;
    const skipHash = skipHashCheckRef.current;

    const payload: {
      editSessionId: string;
      expectedVersion: number;
      expectedContentHash?: string;
      expectedNotesHash?: string;
      files?: Array<{ path: string; content: string }>;
      presenterNotes?: PresenterNotes;
    } = {
      editSessionId: sessionIdRef.current,
      expectedVersion: expectedVersionRef.current,
      ...(filesBatch.length > 0 ? { files: filesBatch } : {}),
      ...(sendNotes ? { presenterNotes: notesSnapshot } : {}),
      ...(!skipHash && expectedContentHashRef.current
        ? { expectedContentHash: expectedContentHashRef.current }
        : {}),
      ...(!skipHash && sendNotes && baseNotesHashRef.current
        ? { expectedNotesHash: baseNotesHashRef.current }
        : {}),
    };

    const hasFileBatch = filesBatch.length > 0;
    if (hasFileBatch) fileSaveInFlightCountRef.current += 1;
    const endSave = onSaveStartRef.current?.();
    try {
      const res = await api.send(
        "POST",
        R.slidesEdit(artifactId),
        payload,
        SlidesEditResultSchema,
      );
      if (sessionGenRef.current !== gen) return true;

      expectedVersionRef.current = res.version;
      expectedContentHashRef.current = res.contentHash;
      skipHashCheckRef.current = false;
      setError(null);

      // Reconcile dirty buffers (keep anything edited while this save was in flight).
      for (const f of filesBatch) {
        if (dirtyFilesRef.current.get(f.path) === f.content) {
          dirtyFilesRef.current.delete(f.path);
        }
      }
      updateLoaded((next) => {
        for (const f of filesBatch) {
          const cur = next.get(f.path);
          if (cur && cur.status === "ready") {
            next.set(f.path, { ...cur, baseText: f.content });
          }
        }
      });

      baseNotesRef.current = res.presenterNotes;
      const notesHash = await sha256NotesHex(res.presenterNotes);
      if (sessionGenRef.current !== gen) return true;
      baseNotesHashRef.current = notesHash;

      const hasNewerLocalEdits = localRevRef.current !== revAtSend;
      const manifestUnchanged = manifestRevRef.current === manifestRevAtSend;
      const htmlUnchanged = htmlRevRef.current === htmlRevAtSend;
      const notesUnchanged = notesRevRef.current === notesRevAtSend;
      const currentNotesJson = canonicalPresenterNotesJson(notesRef.current);
      if (
        sendNotes &&
        notesUnchanged &&
        currentNotesJson === canonicalPresenterNotesJson(notesSnapshot)
      ) {
        dirtyNotesRef.current = false;
        typedNotesRef.current.clear();
      }
      if (notesUnchanged && !dirtyNotesRef.current) {
        notesRef.current = res.presenterNotes;
        setNotes(res.presenterNotes);
        notesLoadedRef.current = true;
        setNotesLoaded(true);
      }
      if (
        !hasNewerLocalEdits &&
        pendingTargetSlideRef.current === targetSlide
      ) {
        pendingTargetSlideRef.current = undefined;
      }

      // Reconcile each file independently against its own revision counter so an
      // in-flight edit to slides.json never skips updating deckHtmlRef when an
      // earlier deck.html Source save acknowledges (and vice versa).
      if (
        manifestUnchanged &&
        !dirtyFilesRef.current.has(SLIDES_MANIFEST_PATH)
      ) {
        const updatedManifest = filesBatch.find(
          (f) => f.path === SLIDES_MANIFEST_PATH,
        );
        if (updatedManifest) {
          try {
            const parsed = SlidesManifestSchema.parse(
              JSON.parse(updatedManifest.content),
            );
            deckRef.current = parsed;
            setDeck(parsed);
          } catch {
            // Server already validated slides.json.
          }
        }
      }
      if (htmlUnchanged && !dirtyFilesRef.current.has(entryPath)) {
        const updatedEntry = filesBatch.find((f) => f.path === entryPath);
        if (updatedEntry) {
          deckHtmlRef.current = updatedEntry.content;
          setDeckHtml(updatedEntry.content);
        }
      }

      if (notesUnchanged && !dirtyNotesRef.current) {
        onNotesChangedRef.current?.(res.presenterNotes);
      }
      onSavedRef.current?.(res, {
        bundleChanged:
          filesBatch.length > 0 &&
          !hasNewerLocalEdits &&
          dirtyFilesRef.current.size === 0,
        targetSlideIndex: targetSlide,
        frameRev: frameRevAtSend,
      });
      return true;
    } catch (err) {
      if (sessionGenRef.current !== gen) return false;
      const isConflict =
        err instanceof ApiClientError &&
        (err.status === 409 || err.code === "version_conflict");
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
          : "Couldn't save your slide edit. Keep editing or retry.";
      setError({ kind: "error", message: msg });
      return false;
    } finally {
      if (hasFileBatch) fileSaveInFlightCountRef.current -= 1;
      syncUnsaved();
      endSave?.();
    }
  }, [artifactId, canEdit, entryPath, updateLoaded, syncUnsaved]);

  const flushRef = useRef<() => Promise<boolean>>(async () => true);

  const flush = useCallback(async (): Promise<boolean> => {
    const gen = sessionGenRef.current;
    while (
      inFlightRef.current ||
      dirtyFilesRef.current.size > 0 ||
      dirtyNotesRef.current
    ) {
      if (inFlightRef.current) {
        const prev = await inFlightRef.current;
        if (!prev || sessionGenRef.current !== gen) return prev;
        continue;
      }
      const run = (async () => {
        setFlushing(true);
        try {
          let ok = true;
          while (
            ok &&
            (dirtyFilesRef.current.size > 0 || dirtyNotesRef.current) &&
            sessionGenRef.current === gen
          ) {
            ok = await flushOnce();
          }
          return ok;
        } finally {
          if (sessionGenRef.current === gen) setFlushing(false);
        }
      })();
      inFlightRef.current = run;
      try {
        const ok = await run;
        if (!ok || sessionGenRef.current !== gen) return ok;
      } finally {
        if (inFlightRef.current === run) inFlightRef.current = null;
      }
    }
    return true;
  }, [flushOnce]);

  flushRef.current = flush;

  const scheduleAutosave = useCallback(() => {
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = undefined;
      void flushRef.current();
    }, SLIDES_AUTOSAVE_DEBOUNCE_MS);
  }, []);

  const commitDeckMutation = useCallback(
    (
      nextDeck: SlidesManifest,
      nextHtml: string,
      nextNotes: PresenterNotes,
      selectedIndex: number,
      inFrame = false,
    ) => {
      if (!inFrame) outdateFrame();
      const manifestText = `${JSON.stringify(nextDeck, null, 2)}\n`;
      const prevNotesCanonical = canonicalPresenterNotesJson(notesRef.current);
      const nextNotesCanonical = canonicalPresenterNotesJson(nextNotes);
      const notesMutated =
        notesLoadedRef.current && prevNotesCanonical !== nextNotesCanonical;

      localRevRef.current += 1;
      manifestRevRef.current += 1;
      htmlRevRef.current += 1;
      if (notesMutated) {
        notesRevRef.current += 1;
      }
      setDeck(nextDeck);
      setDeckHtml(nextHtml);
      deckRef.current = nextDeck;
      deckHtmlRef.current = nextHtml;
      if (notesLoadedRef.current) {
        setNotes(nextNotes);
        notesRef.current = nextNotes;
      }

      dirtyFilesRef.current.set(entryPath, nextHtml);
      dirtyFilesRef.current.set(SLIDES_MANIFEST_PATH, manifestText);
      if (notesMutated) {
        dirtyNotesRef.current = true;
      }
      pendingTargetSlideRef.current = selectedIndex;
      syncUnsaved();

      updateLoaded((next) => {
        const prevHtml = next.get(entryPath);
        next.set(entryPath, {
          status: "ready",
          text: nextHtml,
          baseText: prevHtml?.status === "ready" ? prevHtml.baseText : nextHtml,
        });
        const prevMan = next.get(SLIDES_MANIFEST_PATH);
        next.set(SLIDES_MANIFEST_PATH, {
          status: "ready",
          text: manifestText,
          baseText:
            prevMan?.status === "ready" ? prevMan.baseText : manifestText,
        });
      });

      setError((prev) =>
        prev?.kind === "error" || prev?.kind === "unsupported_layout"
          ? null
          : prev,
      );
      void flushRef.current();
    },
    [entryPath, updateLoaded, outdateFrame, syncUnsaved],
  );

  const addSlide = useCallback((): number | null => {
    if (!canEdit || !deckRef.current || deckHtmlRef.current === null) {
      return null;
    }
    if (!canMutateDeckHtml(deckRef.current, deckHtmlRef.current)) {
      setError({
        kind: "unsupported_layout",
        message: UNSUPPORTED_DECK_HTML_ERROR,
      });
      return null;
    }
    const mutated = addSlideToDeck(
      deckRef.current,
      deckHtmlRef.current,
      notesRef.current,
    );
    if (!mutated) return null;
    commitDeckMutation(
      mutated.deck,
      mutated.html,
      mutated.notes,
      mutated.selectedIndex,
    );
    return mutated.selectedIndex;
  }, [canEdit, commitDeckMutation]);

  const duplicateSlide = useCallback(
    (index: number): number | null => {
      if (!canEdit || !deckRef.current || deckHtmlRef.current === null) {
        return null;
      }
      if (!canMutateDeckHtml(deckRef.current, deckHtmlRef.current)) {
        setError({
          kind: "unsupported_layout",
          message: UNSUPPORTED_DECK_HTML_ERROR,
        });
        return null;
      }
      const mutated = duplicateSlideInDeck(
        deckRef.current,
        deckHtmlRef.current,
        notesRef.current,
        index,
      );
      if (!mutated) return null;
      commitDeckMutation(
        mutated.deck,
        mutated.html,
        mutated.notes,
        mutated.selectedIndex,
      );
      return mutated.selectedIndex;
    },
    [canEdit, commitDeckMutation],
  );

  const reorderSlide = useCallback(
    (fromIndex: number, toIndex: number): number | null => {
      if (!canEdit || !deckRef.current || deckHtmlRef.current === null) {
        return null;
      }
      if (!canMutateDeckHtml(deckRef.current, deckHtmlRef.current)) {
        setError({
          kind: "unsupported_layout",
          message: UNSUPPORTED_DECK_HTML_ERROR,
        });
        return null;
      }
      const mutated = reorderSlideInDeck(
        deckRef.current,
        deckHtmlRef.current,
        notesRef.current,
        fromIndex,
        toIndex,
      );
      if (!mutated) return null;
      commitDeckMutation(
        mutated.deck,
        mutated.html,
        mutated.notes,
        mutated.selectedIndex,
      );
      return mutated.selectedIndex;
    },
    [canEdit, commitDeckMutation],
  );

  const deleteSlide = useCallback(
    (index: number): number | null => {
      if (!canEdit || !deckRef.current || deckHtmlRef.current === null) {
        return null;
      }
      if (!canMutateDeckHtml(deckRef.current, deckHtmlRef.current)) {
        setError({
          kind: "unsupported_layout",
          message: UNSUPPORTED_DECK_HTML_ERROR,
        });
        return null;
      }
      const mutated = deleteSlideFromDeck(
        deckRef.current,
        deckHtmlRef.current,
        notesRef.current,
        index,
      );
      if (!mutated) return null;
      commitDeckMutation(
        mutated.deck,
        mutated.html,
        mutated.notes,
        mutated.selectedIndex,
      );
      return mutated.selectedIndex;
    },
    [canEdit, commitDeckMutation],
  );

  const runCanvasMutation = useCallback(
    (
      mutate: (
        curDeck: SlidesManifest,
        curHtml: string,
        curNotes: PresenterNotes,
      ) => SlideCanvasMutationResult | null,
      /** The live slide frame already shows this change (#5257). */
      inFrame = false,
    ): SlideCanvasMutationResult | null => {
      if (!canEdit || !deckRef.current || deckHtmlRef.current === null) {
        return null;
      }
      if (!canMutateDeckHtml(deckRef.current, deckHtmlRef.current)) {
        setError({
          kind: "unsupported_layout",
          message: UNSUPPORTED_CANVAS_HTML_ERROR,
        });
        return null;
      }
      const mutated = mutate(
        deckRef.current,
        deckHtmlRef.current,
        notesRef.current,
      );
      if (!mutated) return null;
      commitDeckMutation(
        mutated.deck,
        mutated.html,
        mutated.notes,
        mutated.selectedIndex,
        inFrame,
      );
      return mutated;
    },
    [canEdit, commitDeckMutation],
  );

  /** Replace the deck with an earlier snapshot (session Undo of an accepted suggestion, #4232). */
  const restoreDeck = useCallback(
    (
      nextDeck: SlidesManifest,
      nextHtml: string,
      selectedIndex: number,
    ): boolean => {
      if (!canEdit || !deckRef.current || deckHtmlRef.current === null) {
        return false;
      }
      commitDeckMutation(nextDeck, nextHtml, notesRef.current, selectedIndex);
      return true;
    },
    [canEdit, commitDeckMutation],
  );

  const moveElement = useCallback(
    (slideIndex: number, elementId: string, x: number, y: number) =>
      runCanvasMutation((curDeck, curHtml, curNotes) =>
        moveCanvasElementInDeck(
          curDeck,
          curHtml,
          curNotes,
          slideIndex,
          elementId,
          x,
          y,
          { usedIds: usedElementIdsRef.current },
        ),
      ),
    [runCanvasMutation],
  );

  const resizeElement = useCallback(
    (
      slideIndex: number,
      elementId: string,
      box: { x: number; y: number; w: number; h: number },
    ) =>
      runCanvasMutation((curDeck, curHtml, curNotes) =>
        resizeCanvasElementInDeck(
          curDeck,
          curHtml,
          curNotes,
          slideIndex,
          elementId,
          box,
          { usedIds: usedElementIdsRef.current },
        ),
      ),
    [runCanvasMutation],
  );

  const updateElementText = useCallback(
    (slideIndex: number, elementId: string, text: string) =>
      runCanvasMutation((curDeck, curHtml, curNotes) =>
        updateCanvasElementTextInDeck(
          curDeck,
          curHtml,
          curNotes,
          slideIndex,
          elementId,
          text,
          { usedIds: usedElementIdsRef.current },
        ),
      ),
    [runCanvasMutation],
  );

  const cycleElementColor = useCallback(
    (slideIndex: number, elementId: string) =>
      runCanvasMutation((curDeck, curHtml, curNotes) =>
        cycleCanvasElementColorInDeck(
          curDeck,
          curHtml,
          curNotes,
          slideIndex,
          elementId,
          { usedIds: usedElementIdsRef.current },
        ),
      ),
    [runCanvasMutation],
  );

  const setElementColor = useCallback(
    (slideIndex: number, elementId: string, color: string) =>
      runCanvasMutation((curDeck, curHtml, curNotes) =>
        setCanvasElementColorInDeck(
          curDeck,
          curHtml,
          curNotes,
          slideIndex,
          elementId,
          color,
          { usedIds: usedElementIdsRef.current },
        ),
      ),
    [runCanvasMutation],
  );

  const addTextElement = useCallback(
    (slideIndex: number) =>
      runCanvasMutation((curDeck, curHtml, curNotes) => {
        const res = addCanvasTextElementInDeck(
          curDeck,
          curHtml,
          curNotes,
          slideIndex,
          { usedIds: usedElementIdsRef.current },
        );
        if (res?.selectedElementId) {
          usedElementIdsRef.current.add(res.selectedElementId);
        }
        return res;
      }),
    [runCanvasMutation],
  );

  const addShapeElement = useCallback(
    (slideIndex: number) =>
      runCanvasMutation((curDeck, curHtml, curNotes) => {
        const res = addCanvasShapeElementInDeck(
          curDeck,
          curHtml,
          curNotes,
          slideIndex,
          { usedIds: usedElementIdsRef.current },
        );
        if (res?.selectedElementId) {
          usedElementIdsRef.current.add(res.selectedElementId);
        }
        return res;
      }),
    [runCanvasMutation],
  );

  const deleteElement = useCallback(
    (slideIndex: number, elementId: string) =>
      runCanvasMutation((curDeck, curHtml, curNotes) => {
        const res = deleteCanvasElementInDeck(
          curDeck,
          curHtml,
          curNotes,
          slideIndex,
          elementId,
          { usedIds: usedElementIdsRef.current },
        );
        if (res) {
          usedElementIdsRef.current.add(elementId);
        }
        return res;
      }),
    [runCanvasMutation],
  );

  const setSlideNote = useCallback(
    (slideId: string, text: string) => {
      if (!canEdit || !notesLoadedRef.current) return;
      const nextNotes: PresenterNotes = { ...notesRef.current };
      if (text.length > 0) {
        nextNotes[slideId] = text;
      } else {
        delete nextNotes[slideId];
      }
      localRevRef.current += 1;
      notesRevRef.current += 1;
      notesRef.current = nextNotes;
      setNotes(nextNotes);
      dirtyNotesRef.current = true;
      typedNotesRef.current.set(slideId, text);
      syncUnsaved();
      setError((prev) => (prev?.kind === "error" ? null : prev));
      onNotesChangedRef.current?.(nextNotes);
      scheduleAutosave();
    },
    [canEdit, scheduleAutosave, syncUnsaved],
  );

  // Source escape hatch helpers (compatible with EditSourcePane).
  const loadSourceFile = useCallback(
    (path: string, force = false) => {
      if (!enabled || !canEdit) return;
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
      if (meta.size > SLIDES_EDIT_LIMITS.maxFileBytes) {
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

      const fetchVer = expectedVersionRef.current;
      void apiFetch(
        R.versionFile(artifactId, fetchVer, path),
        requestInit({ method: "GET", signal: ctrl.signal, cache: "no-store" }),
      )
        .then(async (res) => {
          if (!res.ok) {
            throw new Error(`Couldn't load ${path} (HTTP ${res.status})`);
          }
          const buf = await res.arrayBuffer();
          if (ctrl.signal.aborted) return;
          const bytes = new Uint8Array(buf);
          const head = bytesHead(bytes);
          const binKind = detectBinary(head.head);
          if (binKind || !isUtf8Text(bytes, false)) {
            updateLoaded((next) => {
              next.set(path, {
                status: "binary",
                reason: binKind
                  ? `This file is ${binKind} (read-only)`
                  : "Non-UTF-8 binary file (read-only)",
              });
            });
            return;
          }
          const text = utf8Decoder.decode(bytes);
          updateLoaded((next) => {
            next.set(path, { status: "ready", text, baseText: text });
          });
        })
        .catch((err: unknown) => {
          if (ctrl.signal.aborted) return;
          updateLoaded((next) => {
            next.set(path, {
              status: "error",
              message:
                err instanceof Error ? err.message : `Couldn't load ${path}`,
            });
          });
        })
        .finally(() => {
          if (abortControllersRef.current.get(path) === ctrl) {
            abortControllersRef.current.delete(path);
          }
        });
    },
    [enabled, canEdit, artifactId, files, updateLoaded],
  );

  useEffect(() => {
    if (!sourceMode || !enabled || !canEdit) return;
    if (activePath) loadSourceFile(activePath);
    if (entryPath && entryPath !== activePath) loadSourceFile(entryPath);
  }, [sourceMode, enabled, canEdit, activePath, entryPath, loadSourceFile]);

  const onSourceFileChange = useCallback(
    (path: string, nextText: string) => {
      if (!canEdit) return;
      const cur = loadedRef.current.get(path);
      if (cur?.status !== "ready" || cur.text === nextText) return;
      localRevRef.current += 1;
      if (path === SLIDES_MANIFEST_PATH) {
        manifestRevRef.current += 1;
      } else if (path === entryPath) {
        htmlRevRef.current += 1;
      }
      outdateFrame();
      setHasLocalSourceEdits(true);
      dirtyFilesRef.current.set(path, nextText);
      syncUnsaved();
      updateLoaded((next) => {
        const item = next.get(path);
        if (item?.status === "ready") {
          next.set(path, { ...item, text: nextText });
        }
      });
      setError((prev) => (prev?.kind === "error" ? null : prev));
      scheduleAutosave();
    },
    [
      canEdit,
      entryPath,
      scheduleAutosave,
      updateLoaded,
      outdateFrame,
      syncUnsaved,
    ],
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
      sessionIdRef.current = `sle-${newNonce()}`;
      skipHashCheckRef.current = true;
    }
    setError(null);
    await flush();
  }, [error, flush]);

  const reloadLatest = useCallback(() => {
    const targetVer =
      error?.kind === "conflict" ? error.currentVersion : undefined;
    localRevRef.current += 1;
    manifestRevRef.current += 1;
    htmlRevRef.current += 1;
    notesRevRef.current += 1;
    clearTimeout(debounceTimerRef.current);
    dirtyFilesRef.current.clear();
    dirtyNotesRef.current = false;
    typedNotesRef.current.clear();
    syncUnsaved();
    setError(null);
    onReloadLatestRef.current?.(targetVer);
  }, [error, syncUnsaved]);

  const dirtyPaths = useMemo(() => {
    const set = new Set<string>();
    for (const [p, item] of loadedMap) {
      if (item.status === "ready" && item.text !== item.baseText) set.add(p);
    }
    return set;
  }, [loadedMap]);

  const entryText = useMemo(() => {
    const item = loadedMap.get(entryPath);
    return item?.status === "ready" ? item.text : deckHtml;
  }, [loadedMap, entryPath, deckHtml]);

  const editedCssFiles = useMemo(() => {
    const map = new Map<string, string>();
    for (const [p, item] of loadedMap) {
      if (item.status === "ready" && /\.css$/i.test(p)) {
        map.set(p, item.text);
      }
    }
    return map;
  }, [loadedMap]);

  const syncAfterExternalSave = useCallback(
    (nextVersion: number, nextEntryHash?: string | null): Promise<void> => {
      // Always advance version/hash cursors for companion saves (e.g. a pending
      // speaker-note flush waiting on onBeforeCommit) even when notes are dirty.
      if (nextVersion >= expectedVersionRef.current) {
        expectedVersionRef.current = nextVersion;
        lastInlineSyncedVerRef.current = Math.max(
          lastInlineSyncedVerRef.current ?? 0,
          nextVersion,
        );
        if (nextEntryHash) {
          expectedContentHashRef.current = nextEntryHash;
        }
      }
      if (
        dirtyFilesRef.current.size > 0 ||
        fileSaveInFlightCountRef.current > 0
      ) {
        return inlineSyncPromiseRef.current ?? Promise.resolve();
      }
      inlineSyncAbortRef.current?.abort();
      const abort = new AbortController();
      inlineSyncAbortRef.current = abort;
      const fetchManifestRev = manifestRevRef.current;
      const fetchHtmlRev = htmlRevRef.current;
      const manifestPromise = fetchSlides(
        artifactId,
        nextVersion,
        abort.signal,
      ).then(
        (manifest) => {
          if (
            abort.signal.aborted ||
            manifestRevRef.current !== fetchManifestRev ||
            dirtyFilesRef.current.has(SLIDES_MANIFEST_PATH) ||
            fileSaveInFlightCountRef.current > 0
          ) {
            return;
          }
          deckRef.current = manifest;
          setDeck(manifest);
          const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
          updateLoaded((next) => {
            next.set(SLIDES_MANIFEST_PATH, {
              status: "ready",
              text: manifestText,
              baseText: manifestText,
            });
          });
        },
        () => {
          // Non-fatal: filmstrip keeps last loaded metadata until next fetch.
        },
      );
      const htmlPromise = entryPath
        ? apiFetch(
            R.versionFile(artifactId, nextVersion, entryPath),
            requestInit({
              method: "GET",
              signal: abort.signal,
              cache: "no-store",
            }),
          )
            .then(async (res) => {
              if (!res.ok) return;
              const text = await res.text();
              if (
                abort.signal.aborted ||
                htmlRevRef.current !== fetchHtmlRev ||
                dirtyFilesRef.current.has(entryPath) ||
                fileSaveInFlightCountRef.current > 0
              ) {
                return;
              }
              deckHtmlRef.current = text;
              setDeckHtml(text);
              updateLoaded((next) => {
                next.set(entryPath, {
                  status: "ready",
                  text,
                  baseText: text,
                });
              });
            })
            .catch(() => {})
        : Promise.resolve();
      const combined = Promise.all([manifestPromise, htmlPromise]).then(
        () => {},
      );
      inlineSyncPromiseRef.current = combined;
      void combined.finally(() => {
        if (inlineSyncPromiseRef.current === combined) {
          inlineSyncPromiseRef.current = null;
        }
      });
      return combined;
    },
    [artifactId, entryPath, updateLoaded],
  );

  const waitForExternalSync = useCallback(async (): Promise<void> => {
    const pending = inlineSyncPromiseRef.current;
    if (pending) await pending;
  }, []);

  /**
   * Drop unsaved slide changes and go back to the last saved deck (#5257). It is
   * put back at once from what is already here, so it works offline too.
   * Speaker notes typed meanwhile are not part of the slide change: they stay,
   * and are still saved. When the notes are all that failed, they are what goes.
   */
  const discardUnsaved = useCallback(async (): Promise<void> => {
    const saved = (path: string) => {
      const item = loadedRef.current.get(path);
      return item?.status === "ready" ? item.baseText : null;
    };
    const html = saved(entryPath);
    let manifest: SlidesManifest | null = null;
    try {
      manifest = SlidesManifestSchema.parse(
        JSON.parse(saved(SLIDES_MANIFEST_PATH) ?? "null"),
      );
    } catch {
      // Only the server has it.
    }
    localRevRef.current += 1;
    manifestRevRef.current += 1;
    htmlRevRef.current += 1;
    clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = undefined;
    const dropped = new Map(dirtyFilesRef.current);
    dirtyFilesRef.current.clear();
    pendingTargetSlideRef.current = undefined;
    outdateFrame();

    if (notesLoadedRef.current && dirtyNotesRef.current) {
      if (dropped.size === 0) typedNotesRef.current.clear();
      const next: PresenterNotes = { ...baseNotesRef.current };
      for (const [id, text] of typedNotesRef.current) {
        if (manifest && !manifest.slides.some((s) => s.id === id)) continue;
        if (text.length > 0) next[id] = text;
        else delete next[id];
      }
      notesRevRef.current += 1;
      notesRef.current = next;
      setNotes(next);
      onNotesChangedRef.current?.(next);
      dirtyNotesRef.current =
        canonicalPresenterNotesJson(next) !==
        canonicalPresenterNotesJson(baseNotesRef.current);
    }

    const here = html !== null && manifest !== null;
    if (here) {
      deckRef.current = manifest;
      setDeck(manifest);
      deckHtmlRef.current = html;
      setDeckHtml(html);
      updateLoaded((next) => {
        for (const [path, item] of next)
          if (item.status === "ready" && item.text !== item.baseText)
            next.set(path, { ...item, text: item.baseText });
      });
      setHasLocalSourceEdits(false);
      setError(null);
    }
    syncUnsaved();
    const before = loadedRef.current.get(entryPath);
    await syncAfterExternalSave(expectedVersionRef.current);
    if (!here) {
      // Nothing to go back to and the server did not answer: keep the change,
      // and the message with its Retry.
      if (dropped.size > 0 && loadedRef.current.get(entryPath) === before)
        dirtyFilesRef.current = dropped;
      else setError(null);
      syncUnsaved();
    }
    if (dirtyNotesRef.current) scheduleAutosave();
  }, [
    entryPath,
    syncAfterExternalSave,
    updateLoaded,
    outdateFrame,
    scheduleAutosave,
    syncUnsaved,
  ]);

  /** The deck as it is now, before React has rendered it. */
  const latest = useCallback(
    () => ({ deck: deckRef.current, html: deckHtmlRef.current }),
    [],
  );

  const canEditCanvas = useMemo(
    () =>
      Boolean(
        canEdit &&
          deck &&
          deckHtml !== null &&
          canMutateDeckHtml(deck, deckHtml),
      ),
    [canEdit, deck, deckHtml],
  );

  return {
    deck,
    deckHtml,
    notes,
    notesLoaded,
    error,
    flushing,
    unsaved,
    canMutateDeck: Boolean(canEdit && deck && deckHtml !== null),
    canEditCanvas,
    usedElementIds: usedElementIdsRef.current as ReadonlySet<string>,
    mutateCanvas: runCanvasMutation,
    restoreDeck,
    addSlide,
    duplicateSlide,
    reorderSlide,
    deleteSlide,
    moveElement,
    resizeElement,
    updateElementText,
    cycleElementColor,
    setElementColor,
    addTextElement,
    addShapeElement,
    deleteElement,
    setSlideNote,
    syncAfterExternalSave,
    waitForExternalSync,
    discardUnsaved,
    latest,
    frameRev,
    flush,
    retry,
    keepMine,
    reloadLatest,
    // Source escape hatch surface
    source: {
      files,
      activePath,
      selectPath: (p: string) => {
        setActivePath(p);
        loadSourceFile(p);
      },
      loadedByPath: loadedMap,
      dirtyPaths,
      hasLocalEdits: hasLocalSourceEdits,
      entryText,
      editedCssFiles,
      onFileChange: onSourceFileChange,
      reloadFile: (p: string) => loadSourceFile(p, true),
    },
  };
}
