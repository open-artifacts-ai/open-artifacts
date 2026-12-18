import {
  ArtifactSummarySchema,
  normalizePath,
  R,
  viewerPath,
} from "@oa/shared";
import { Button, Input } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { File as FileIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ApiClientError, api } from "../api/client";
import { errorCopy } from "../api/errorCopy";
import { useFolderPickerOptions } from "../api/folders";
import { qk } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useHosted } from "../auth/permissions";
import { sharedSpaceName } from "../spaces/label";
import { publishTargets, SpacePicker } from "../spaces/SpacePicker";
import "./upload.css";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";
import { OptionSelect } from "../settings/OptionSelect";
import { FolderPicker } from "./FolderPicker";
import {
  commonFolder,
  createArtifact,
  defaultEntry,
  type Progress,
  relativePaths,
  type Uploaded,
  UploadValidationError,
  uploadFiles,
} from "./uploadPipeline";

/** How long the create call may take before the dialog gives up on it. */
export const CREATE_TIMEOUT_MS = 30_000;

const stem = (p: string) => (p.split("/").pop() ?? p).replace(/\.[^.]*$/, "");

export function UploadDialog({
  files,
  onClose,
  spaceId: initialSpace,
  folderId,
  folderName,
}: {
  files: File[];
  onClose: () => void;
  /** Hosted: the space to preselect (the open one, if you can publish there). */
  spaceId?: string;
  /** #1499: the folder to preselect (the open one), filed into on create. */
  folderId?: string;
  /** #1499: display name of that folder, until the folder list loads. */
  folderName?: string;
}) {
  const hosted = useHosted();
  const { features, personalSpaceId, spaces: sharedSpaces } = hosted;
  const spaces = features.includes("spaces");
  const targets = publishTargets(hosted);
  const foldersOn = useFlag("folders.enabled");
  const [space, setSpace] = useState<string | undefined>(
    initialSpace ?? (folderId ? (personalSpaceId ?? undefined) : undefined),
  );
  const [targetFolderId, setTargetFolderId] = useState<string | undefined>(
    folderId,
  );
  // #4329: a space change files at the new space's root, and says so.
  const [resetNote, setResetNote] = useState<string | undefined>();
  const shared =
    spaces && space && space !== personalSpaceId
      ? sharedSpaces.find((s) => s.id === space)
      : undefined;
  const sharedName = shared ? sharedSpaceName(shared.name) : undefined;
  // Copy from the Design of Record: Personal files at the Library root.
  const spaceName = sharedName ?? (targets.hasChoice ? "Personal" : "Library");
  const rootLabel = `None (${sharedName ?? "Library"} root)`;
  const folderList = useFolderPickerOptions(shared?.id, {
    enabled: foldersOn,
  });
  // The open folder stays chosen while the list loads, and offered when the
  // list can't show it (e.g. reached through a share).
  const folderOptions =
    folderId &&
    folderId === targetFolderId &&
    !folderList.options.some((o) => o.id === folderId)
      ? [
          {
            id: folderId,
            name: folderName ?? "This folder",
            indent: 0,
            path: folderName ?? "This folder",
          },
          ...folderList.options,
        ]
      : folderList.options;
  const targetFolder = folderOptions.find((o) => o.id === targetFolderId);
  const targetFolderName =
    targetFolder?.name ??
    (targetFolderId && targetFolderId === folderId ? folderName : undefined);
  const onSpaceChange = (next: string) => {
    if (next === space) return;
    setSpace(next);
    setTargetFolderId(undefined);
    const s =
      next === personalSpaceId
        ? undefined
        : sharedSpaces.find((x) => x.id === next);
    setResetNote(
      `Folder reset to ${s ? sharedSpaceName(s.name) : "Personal"} root.`,
    );
  };
  const onFolderChange = (next: string | undefined) => {
    setTargetFolderId(next);
    setResetNote(undefined);
  };
  // NFC, as the server and the pipeline see them.
  const paths = relativePaths(files).map((p) => {
    const r = normalizePath(p);
    return r.ok ? r.path : p;
  });
  const auto = defaultEntry(paths);
  const [title, setTitle] = useState(
    commonFolder(files) ?? stem(auto ?? paths[0] ?? ""),
  );
  const [entry, setEntry] = useState<string | undefined>(auto);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  // Kept after a finished upload so Retry repeats only the create call.
  const uploaded = useRef<Uploaded | null>(null);
  // The title at the last unanswered create; while it matches, the button says "Try again".
  const [retryTitle, setRetryTitle] = useState<string | null>(null);
  // A create was sent; it may have landed without us hearing.
  const createSent = useRef(false);
  const submitButton = useRef<HTMLButtonElement>(null);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const busy = progress !== null;
  const needsEntry = auto === undefined;
  const invalid = !title.trim() || (needsEntry && !entry);

  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      abort.current?.abort();
    };
  }, []);

  // After a failed create, the button that retries takes focus.
  useEffect(() => {
    if (retryTitle !== null) submitButton.current?.focus();
  }, [retryTitle]);

  const cancel = () => {
    abort.current?.abort();
    onClose();
  };

  const finish = async (r: { id: string; version: number }) => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["artifacts"] }),
      qc.invalidateQueries({ queryKey: ["folders"] }),
      qc.invalidateQueries({ queryKey: ["search"] }),
      qc.invalidateQueries({ queryKey: qk.artifact(r.id) }),
    ]);
    if (!alive.current) return;
    toast({ title: "Artifact created" });
    onClose();
    void navigate({ to: viewerPath(r.id, r.version) as never });
  };

  /** The artifact a lost create may have made: it, null when the server says there is none (404), undefined when we could not tell. */
  const landed = async (id: string | undefined, outer: AbortSignal) => {
    if (!id) return null;
    const look = new AbortController();
    const relay = () => look.abort();
    outer.addEventListener("abort", relay, { once: true });
    const t = setTimeout(relay, CREATE_TIMEOUT_MS);
    try {
      const a = await api.get(
        R.artifact(id),
        ArtifactSummarySchema,
        look.signal,
      );
      return { id: a.id, version: a.currentVersion };
    } catch (e) {
      return e instanceof ApiClientError && e.status === 404 ? null : undefined;
    } finally {
      clearTimeout(t);
      outer.removeEventListener("abort", relay);
    }
  };

  const submit = async () => {
    setError(null);
    setRetryTitle(null);
    abort.current = new AbortController();
    const signal = abort.current.signal;
    const input = {
      files,
      title,
      entry,
      // Personal is the server's default: only a shared space is sent.
      ...(spaces && space && space !== personalSpaceId
        ? { spaceId: space }
        : {}),
      ...(foldersOn && targetFolderId ? { folderId: targetFolderId } : {}),
    };
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      uploaded.current ??= await uploadFiles(input, setProgress, signal);
      const n = Object.keys(uploaded.current.files).length;
      setProgress({ done: n, total: n });
      if (createSent.current) {
        const done = await landed(uploaded.current.reserved, signal);
        if (done) return await finish(done);
      }
      // The entry can change after the first upload: the latest choice wins.
      const given = entry === undefined ? undefined : normalizePath(entry);
      const current = {
        ...uploaded.current,
        entry: given?.ok ? given.path : uploaded.current.entry,
      };
      const create = new AbortController();
      const relay = () => create.abort();
      signal.addEventListener("abort", relay, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        create.abort();
      }, CREATE_TIMEOUT_MS);
      createSent.current = true;
      let r: Awaited<ReturnType<typeof createArtifact>>;
      try {
        r = await createArtifact(input, current, create.signal);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", relay);
      }
      await finish(r);
    } catch (e) {
      const aborted = (e as { name?: string }).name === "AbortError";
      if (aborted && !timedOut) return;
      if (!alive.current) return;
      setProgress(null);
      const down =
        timedOut ||
        (uploaded.current !== null &&
          e instanceof ApiClientError &&
          (e.status === 0 ||
            e.status === 502 ||
            e.status === 503 ||
            e.status === 504));
      let lookupFailed = false;
      const deadUpload =
        e instanceof ApiClientError &&
        e.code === "bad_request" &&
        (e.details as { reason?: string } | undefined)?.reason ===
          "invalid_upload";
      if (
        createSent.current &&
        e instanceof ApiClientError &&
        (e.code === "conflict" || deadUpload)
      ) {
        const done = await landed(uploaded.current?.reserved, signal);
        if (done && alive.current) return await finish(done);
        // Only a 404 proves nothing landed; an unanswered lookup keeps the state.
        if (deadUpload && done === null) {
          // Its upload ids are spent: the next click uploads again.
          uploaded.current = null;
          createSent.current = false;
        }
        if (deadUpload && done === undefined) lookupFailed = true;
      }
      if (!alive.current) return;
      if (down || lookupFailed) {
        setRetryTitle(title);
        setError(
          `Couldn't create the artifact: the server didn't answer. Your ${files.length === 1 ? "file is" : "files are"} still here.`,
        );
        return;
      }
      setError(
        e instanceof ApiClientError
          ? errorCopy(e, e.message)
          : e instanceof UploadValidationError
            ? e.message
            : "Upload failed. Try again.",
      );
    } finally {
      clearTimeout(timer);
    }
  };

  return (
    <Modal
      open
      onClose={cancel}
      title="Create artifact"
      description={`${files.length} file${files.length === 1 ? "" : "s"} selected`}
      footer={
        <>
          <Button variant="outline" onClick={cancel}>
            Cancel
          </Button>
          <Button
            ref={submitButton}
            variant="default"
            disabled={busy || invalid}
            onClick={() => void submit()}
          >
            {busy
              ? "Creating…"
              : retryTitle !== null && title === retryTitle
                ? "Try again"
                : "Create"}
          </Button>
        </>
      }
    >
      <form
        className="up-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && !invalid) void submit();
        }}
      >
        <div>
          <label htmlFor="up-title">Title</label>
          <Input
            id="up-title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={200}
            required
            disabled={busy}
          />
        </div>
        {needsEntry && (
          <div>
            <span className="up-entry-label" aria-hidden="true">
              Entry file
            </span>
            <OptionSelect
              label="Entry file"
              options={paths.map((p) => ({
                value: p,
                label: p,
                content: (
                  <>
                    <FileIcon aria-hidden="true" />
                    <span className="min-w-0 truncate">{p}</span>
                  </>
                ),
              }))}
              value={entry ?? null}
              onChange={setEntry}
              placeholder="Choose the file to open first"
              disabled={busy}
              size="default"
            />
          </div>
        )}
        {targets.hasChoice && (
          <SpacePicker
            targets={targets}
            label="Top-level folder"
            value={space}
            onChange={onSpaceChange}
            disabled={busy}
            size="default"
            help={
              foldersOn && targetFolderName
                ? `Inherits access from ${targetFolderName}.`
                : sharedName
                  ? `People in ${sharedName} get access by their role.`
                  : undefined
            }
          />
        )}
        {foldersOn && (
          <FolderPicker
            value={targetFolderId}
            onChange={onFolderChange}
            options={folderOptions}
            rootLabel={rootLabel}
            spaceName={spaceName}
            pending={folderList.pending || folderList.isError}
            note={resetNote}
            help={
              !targets.hasChoice && targetFolderName
                ? `Inherits access from ${targetFolderName}.`
                : undefined
            }
            disabled={busy}
          />
        )}
        {progress && (
          <UploadProgress
            progress={progress}
            name={paths[Math.min(progress.done, progress.total - 1)]}
          />
        )}
        {error && (
          <p role="alert" className="up-error">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}

/** #4442: active-tense progress: calm spinner, copy and a bar (shimmer or fill). */
export function UploadProgress({
  progress,
  name,
}: {
  progress: Progress;
  name: string | undefined;
}) {
  const { done, total } = progress;
  const single = total <= 1;
  const file = name ? (name.split("/").pop() ?? name) : undefined;
  // Every PUT finished: the create call is running, which can take a while.
  const finishing = done >= total;
  const indeterminate = single || done === 0 || finishing;
  const pct = Math.min(100, Math.round((done / Math.max(1, total)) * 100));
  return (
    <div className="up-progress" role="status" data-up-progress="">
      <div className="up-progress-row">
        <span className="up-spinner" aria-hidden="true" />
        <div className="up-progress-text">
          <span className="up-progress-title">
            {finishing
              ? "Creating page…"
              : single
                ? `Uploading ${file ?? "file"}…`
                : `Uploading ${Math.min(done + 1, total)} of ${total}…`}
          </span>
          {!single && !finishing && file && (
            <span className="up-progress-file" data-up-progress-file="">
              {file}
            </span>
          )}
        </div>
      </div>
      <div
        className={`up-bar${indeterminate ? " up-bar-indeterminate" : ""}`}
        data-up-bar={indeterminate ? "indeterminate" : "determinate"}
        aria-hidden="true"
      >
        <span
          className="up-bar-fill"
          style={indeterminate ? undefined : { width: `${pct}%` }}
        />
      </div>
    </div>
  );
}
