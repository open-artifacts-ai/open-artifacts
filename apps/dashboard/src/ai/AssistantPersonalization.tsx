import {
  type AnimalId,
  type AssistantAvatar,
  type AssistantIdentity,
  type AssistantIdentityPatch,
  HOSTED_AI_AGENT_HANDLE,
  normalizeAssistantHandleInput,
  validateAssistantHandleFormat,
} from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { ImagePlus } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  assistantIdentityErrorCopy,
  assistantIdentityQk,
  DEFAULT_ASSISTANT_IDENTITY,
  useAssistantIdentity,
  useCheckAssistantHandle,
  useDeleteAssistantAvatar,
  useUpdateAssistantIdentity,
  useUploadAssistantAvatar,
  validateAvatarFile,
} from "../api/assistantIdentity";
import { AnimalIcon } from "../viewer/presence/animals";
import {
  ASSISTANT_PICKER_ANIMALS,
  ASSISTANT_PRESENCE_COLORS,
  HostedAiMark,
} from "./HostedAiBits";

type AvatarTab = "default" | "animal" | "upload";

function firstNameOf(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "you";
  return trimmed.split(/\s+/)[0] ?? trimmed;
}

/**
 * #6108/#6138 Settings -> Agents personalization frame (ported from DoR GCQ79KA9b5ANE9ZA v3).
 * Places Live Identity Preview, Handle input, Avatar picker, inline save error, and
 * Save bar together above Model/BYOK/Connectors/Instructions. Only rendered when
 * `ai.assistant_personalization` is ON.
 */
export function AssistantPersonalizationFrame({
  userId,
  ownerName,
  modelLabel,
  children,
}: {
  userId: string;
  ownerName: string;
  modelLabel: string;
  children: ReactNode;
}) {
  const qc = useQueryClient();
  const { query } = useAssistantIdentity(true);
  const loaded = query.isSuccess && query.data !== undefined;
  const loadPending = query.isPending && !query.data;
  const loadError = query.isError;
  const saved = query.data ?? DEFAULT_ASSISTANT_IDENTITY;
  const updateMut = useUpdateAssistantIdentity(userId);
  const uploadMut = useUploadAssistantAvatar(userId);
  const deleteMut = useDeleteAssistantAvatar(userId);

  const handleInputId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [draftHandle, setDraftHandle] = useState<string>(saved.handle ?? "");
  const [avatarTab, setAvatarTab] = useState<AvatarTab>(saved.avatar.kind);
  const [animal, setAnimal] = useState<AnimalId>(
    saved.avatar.kind === "animal" ? (saved.avatar.animal as AnimalId) : "fox",
  );
  const [color, setColor] = useState<number>(
    saved.avatar.kind === "animal" ? saved.avatar.color : 8,
  );
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(
    null,
  );
  const [failedCropSrc, setFailedCropSrc] = useState<string | null>(null);
  const [cropZoom, setCropZoom] = useState<number>(1);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [justSavedMsg, setJustSavedMsg] = useState<string | null>(null);
  const [partialSaveHandle, setPartialSaveHandle] = useState<string | null>(
    null,
  );
  const [resetNotice, setResetNotice] = useState<string | null>(null);

  // Sync untouched draft fields independently whenever the confirmed server
  // baseline updates (e.g. initial load or a sibling tab saving a rename/preset),
  // without clobbering dirty edits or a staged upload photo.
  const draftRef = useRef({
    draftHandle,
    avatarTab,
    animal,
    color,
    pendingFile,
  });
  draftRef.current = { draftHandle, avatarTab, animal, color, pendingFile };
  const syncedBaselineRef = useRef<typeof query.data>(query.data);
  useEffect(() => {
    if (!query.data || syncedBaselineRef.current === query.data) return;
    const prev = syncedBaselineRef.current;
    const cur = draftRef.current;
    const handleWasClean =
      !prev ||
      normalizeAssistantHandleInput(cur.draftHandle) === (prev.handle ?? "");
    const avatarWasClean =
      !prev ||
      (cur.avatarTab === prev.avatar.kind &&
        cur.pendingFile === null &&
        (prev.avatar.kind !== "animal" ||
          (cur.animal === prev.avatar.animal &&
            cur.color === prev.avatar.color)));
    const animalPresetWasClean =
      !prev ||
      (prev.avatar.kind !== "animal"
        ? cur.avatarTab !== "animal"
        : cur.animal === prev.avatar.animal && cur.color === prev.avatar.color);
    const serverHandleChanged =
      prev !== undefined && (prev.handle ?? "") !== (query.data.handle ?? "");
    syncedBaselineRef.current = query.data;
    if (handleWasClean) {
      setDraftHandle(query.data.handle ?? "");
    }
    if (avatarWasClean) {
      setAvatarTab(query.data.avatar.kind);
    }
    if (
      query.data.avatar.kind === "animal" &&
      (avatarWasClean || animalPresetWasClean)
    ) {
      setAnimal(query.data.avatar.animal as AnimalId);
      setColor(query.data.avatar.color);
    }
    if (serverHandleChanged) {
      setPartialSaveHandle((current) =>
        current && current !== query.data?.displayHandle ? null : current,
      );
      setJustSavedMsg(null);
    }
  }, [query.data]);

  // Revoke preview object URL on change/unmount.
  useEffect(() => {
    return () => {
      if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
    };
  }, [pendingPreviewUrl]);

  const busy =
    updateMut.isPending || uploadMut.isPending || deleteMut.isPending;
  const controlsDisabled = busy || !loaded;

  const cleanDraftHandle = normalizeAssistantHandleInput(draftHandle);
  const savedHandle = saved.handle ?? "";
  const handleChanged = loaded && cleanDraftHandle !== savedHandle;

  const handleCheck = useCheckAssistantHandle(
    draftHandle,
    loaded,
    saved.handle,
  );

  // Determine whether avatar selection differs from saved server state.
  const avatarChanged = (() => {
    if (!loaded) return false;
    if (avatarTab === "default") return saved.avatar.kind !== "default";
    if (avatarTab === "animal") {
      return (
        saved.avatar.kind !== "animal" ||
        saved.avatar.animal !== animal ||
        saved.avatar.color !== color
      );
    }
    // upload tab
    return pendingFile !== null;
  })();

  const dirty = loaded && (handleChanged || avatarChanged);

  const hasSavedCustom =
    loaded && (saved.handle !== null || saved.avatar.kind !== "default");
  const canReset = loaded && !busy && (hasSavedCustom || dirty);

  // Live preview avatar (mirrors current selection in real time).
  const previewAvatar: AssistantAvatar = (() => {
    if (avatarTab === "default") return { kind: "default" };
    if (avatarTab === "animal") return { kind: "animal", animal, color };
    if (pendingPreviewUrl) {
      return { kind: "upload", url: pendingPreviewUrl, version: 1 };
    }
    if (saved.avatar.kind === "upload") return saved.avatar;
    return { kind: "default" };
  })();

  const previewHandleValid =
    cleanDraftHandle !== "" &&
    validateAssistantHandleFormat(cleanDraftHandle).ok &&
    handleCheck.status !== "invalid" &&
    handleCheck.status !== "error";

  const previewDisplayHandle =
    cleanDraftHandle === ""
      ? HOSTED_AI_AGENT_HANDLE
      : previewHandleValid
        ? `@${cleanDraftHandle}`
        : saved.displayHandle;

  const handleBlocksSave =
    handleChanged &&
    cleanDraftHandle !== "" &&
    handleCheck.status !== "available" &&
    handleCheck.status !== "unchanged";

  const uploadMissingPhoto =
    avatarTab === "upload" &&
    pendingFile === null &&
    saved.avatar.kind !== "upload";

  const canSave =
    loaded && !busy && dirty && !handleBlocksSave && !uploadMissingPhoto;

  const clearPendingPhoto = () => {
    setPendingFile(null);
    setPendingPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setCropZoom(1);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const syncDraftTo = (identity: typeof saved) => {
    setDraftHandle(identity.handle ?? "");
    setAvatarTab(identity.avatar.kind);
    if (identity.avatar.kind === "animal") {
      setAnimal(identity.avatar.animal as AnimalId);
      setColor(identity.avatar.color);
    }
    clearPendingPhoto();
    setUploadError(null);
  };

  const onCancel = () => {
    syncDraftTo(saved);
    setSaveError(null);
    setJustSavedMsg(null);
    setPartialSaveHandle(null);
    setResetNotice(null);
  };

  const onReset = async () => {
    setSaveError(null);
    setUploadError(null);
    setJustSavedMsg(null);
    setPartialSaveHandle(null);
    if (!hasSavedCustom) {
      syncDraftTo(DEFAULT_ASSISTANT_IDENTITY);
      setResetNotice("Reset to default @Assistant and Open Artifacts mark.");
      return;
    }
    try {
      const next = await updateMut.mutateAsync({ reset: true });
      syncDraftTo(next);
      setResetNotice("Reset to default @Assistant and Open Artifacts mark.");
      setJustSavedMsg("Reset to default @Assistant");
    } catch (err) {
      setSaveError(
        assistantIdentityErrorCopy(
          err,
          "Couldn't reset assistant identity. Try again.",
        ),
      );
    }
  };

  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setSaveError(null);
    setJustSavedMsg(null);
    setPartialSaveHandle(null);
    setResetNotice(null);
    const err = validateAvatarFile(file);
    if (err) {
      clearPendingPhoto();
      setUploadError(err);
      return;
    }
    setUploadError(null);
    setFailedCropSrc(null);
    setPendingFile(file);
    setCropZoom(1.1);
    setAvatarTab("upload");
    let nextUrl: string | null = null;
    if (
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    ) {
      try {
        nextUrl = URL.createObjectURL(file);
      } catch {
        nextUrl = null;
      }
    }
    setPendingPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return nextUrl;
    });
  };

  const onRemovePhoto = async () => {
    setSaveError(null);
    setUploadError(null);
    setJustSavedMsg(null);
    setPartialSaveHandle(null);
    setResetNotice(null);
    if (pendingFile) {
      clearPendingPhoto();
      if (saved.avatar.kind !== "upload") {
        setAvatarTab("default");
      }
      return;
    }
    if (saved.avatar.kind === "upload") {
      try {
        const next = await deleteMut.mutateAsync();
        setAvatarTab("default");
        clearPendingPhoto();
        setJustSavedMsg(`Saved identity as ${next.displayHandle}`);
      } catch (err) {
        setUploadError(
          assistantIdentityErrorCopy(err, "Couldn't remove photo. Try again."),
        );
      }
    }
  };

  const onSave = async () => {
    if (!canSave) return;
    setSaveError(null);
    setUploadError(null);
    setJustSavedMsg(null);
    setPartialSaveHandle(null);
    setResetNotice(null);
    let failedStep: "handle" | "upload" | "patch" = "patch";
    let savedHandleDisplay: string | null = null;
    try {
      let latest = saved;
      // If switching to upload with a new pending file:
      if (avatarTab === "upload" && pendingFile) {
        if (handleChanged) {
          failedStep = "handle";
          latest = await updateMut.mutateAsync({
            handle: cleanDraftHandle === "" ? null : cleanDraftHandle,
          });
          savedHandleDisplay = latest.displayHandle;
        }
        failedStep = "upload";
        latest = await uploadMut.mutateAsync({
          file: pendingFile,
          zoom: cropZoom,
        });
        syncDraftTo(latest);
        setJustSavedMsg(`Saved identity as ${latest.displayHandle}`);
        return;
      }

      // Removing a saved uploaded photo back to default without changing handle:
      if (
        !handleChanged &&
        avatarTab === "default" &&
        saved.avatar.kind === "upload"
      ) {
        latest = await deleteMut.mutateAsync();
        syncDraftTo(latest);
        setJustSavedMsg(`Saved identity as ${latest.displayHandle}`);
        return;
      }

      const patch: AssistantIdentityPatch = {};
      if (handleChanged) {
        patch.handle = cleanDraftHandle === "" ? null : cleanDraftHandle;
      }
      if (avatarChanged && avatarTab !== "upload") {
        patch.avatar =
          avatarTab === "animal"
            ? { kind: "animal", animal, color }
            : { kind: "default" };
      }
      latest = await updateMut.mutateAsync(patch);
      syncDraftTo(latest);
      setJustSavedMsg(`Saved identity as ${latest.displayHandle}`);
    } catch (err) {
      const msg = assistantIdentityErrorCopy(err);
      if (failedStep === "upload") {
        setUploadError(msg);
        if (savedHandleDisplay) {
          const liveIdentity = qc.getQueryData<AssistantIdentity>(
            assistantIdentityQk.identity(userId),
          );
          const liveDisplayHandle =
            liveIdentity?.displayHandle ?? saved.displayHandle;
          if (liveDisplayHandle === savedHandleDisplay) {
            setDraftHandle(
              savedHandleDisplay === HOSTED_AI_AGENT_HANDLE
                ? ""
                : savedHandleDisplay.replace(/^@/, ""),
            );
            setPartialSaveHandle(savedHandleDisplay);
          } else {
            setPartialSaveHandle(null);
          }
        }
      } else {
        setSaveError(msg);
      }
    }
  };

  const partialSaveNote =
    partialSaveHandle !== null && partialSaveHandle === saved.displayHandle
      ? `Handle saved as ${partialSaveHandle}. Photo not uploaded yet.`
      : null;

  const isHandleError =
    handleCheck.status === "invalid" || handleCheck.status === "error";
  const isHandleOk =
    handleCheck.status === "available" || handleCheck.status === "unchanged";

  // Include current saved animal if it isn't in the curated 12 (e.g. set via API/MCP).
  const savedAnimalId =
    saved.avatar.kind === "animal" ? saved.avatar.animal : null;
  const pickerAnimals =
    savedAnimalId &&
    !ASSISTANT_PICKER_ANIMALS.some((a) => a.id === savedAnimalId)
      ? [
          {
            id: savedAnimalId as AnimalId,
            label:
              savedAnimalId.charAt(0).toUpperCase() + savedAnimalId.slice(1),
          },
          ...ASSISTANT_PICKER_ANIMALS,
        ]
      : ASSISTANT_PICKER_ANIMALS;

  const cropPreviewSrc =
    pendingPreviewUrl ??
    (saved.avatar.kind === "upload" ? saved.avatar.url : null);
  const canRemovePhoto = pendingFile !== null || saved.avatar.kind === "upload";

  return (
    <div
      className="oa-ai-assistant-card"
      data-assistant-personalization=""
      data-personalization-loaded={loaded ? "true" : undefined}
      aria-busy={loadPending || undefined}
    >
      {loadError && (
        <div
          className="oa-ai-error-banner oa-ai-load-error"
          role="alert"
          data-personalization-load-error=""
        >
          <span className="oa-ai-error-bang" aria-hidden="true">
            !
          </span>
          <span className="flex-1">
            Couldn&apos;t load your assistant identity.
          </span>
          <button
            type="button"
            className="oa-ai-pers-btn sm"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            Retry
          </button>
        </div>
      )}

      {/* Live Identity Preview Banner */}
      <div className="oa-ai-preview-banner" data-assistant-preview="">
        <div className="oa-ai-preview-id">
          <HostedAiMark
            size="48"
            presenceDot
            avatar={previewAvatar}
            photoZoom={
              avatarTab === "upload" && pendingPreviewUrl ? cropZoom : undefined
            }
          />
          <div className="oa-ai-preview-meta">
            <div className="oa-ai-preview-name-row">
              <span
                className="oa-ai-preview-handle"
                data-assistant-preview-handle=""
              >
                {previewDisplayHandle}
              </span>
              <span className="oa-ai-alias-pill">Fallback: @Assistant</span>
            </div>
            <div className="oa-ai-preview-sub">
              for {firstNameOf(ownerName)} · {modelLabel}
            </div>
          </div>
        </div>
        <button
          type="button"
          className="oa-ai-pers-btn ghost sm"
          disabled={!canReset}
          onClick={() => void onReset()}
        >
          Reset to default
        </button>
      </div>

      {/* Handle Input + Inline Validation */}
      <div className="oa-ai-field-block">
        <div className="oa-ai-field-head">
          <label className="oa-ai-field-label" htmlFor={handleInputId}>
            Assistant handle
          </label>
          <span className="oa-ai-field-hint">
            Unique across workspace (case-insensitive)
          </span>
        </div>
        <div className="oa-ai-handle-row">
          <div
            className={`oa-ai-handle-input-wrap${
              isHandleError ? " is-error" : isHandleOk ? " is-ok" : ""
            }`}
          >
            <span className="oa-ai-handle-prefix" aria-hidden="true">
              @
            </span>
            <input
              id={handleInputId}
              type="text"
              value={draftHandle}
              maxLength={24}
              placeholder="Assistant"
              autoComplete="off"
              spellCheck={false}
              disabled={controlsDisabled}
              aria-invalid={isHandleError || undefined}
              onChange={(e) => {
                const raw = e.target.value;
                const stripped = raw.startsWith("@") ? raw.slice(1) : raw;
                setDraftHandle(stripped);
                setSaveError(null);
                setJustSavedMsg(null);
                setPartialSaveHandle(null);
                setResetNotice(null);
              }}
            />
          </div>
        </div>
        <div
          className={`oa-ai-validation-line ${
            resetNotice
              ? "ok"
              : isHandleError
                ? "err"
                : isHandleOk
                  ? "ok"
                  : "muted"
          }`}
          role={isHandleError ? "alert" : "status"}
          data-handle-validation=""
        >
          {resetNotice ? (
            resetNotice
          ) : isHandleError ? (
            <>✕ {handleCheck.message}</>
          ) : isHandleOk ? (
            <>✓ {handleCheck.message}</>
          ) : (
            handleCheck.message
          )}
        </div>
      </div>

      {/* Avatar Picker Tabs */}
      <div className="oa-ai-field-block">
        <div className="oa-ai-field-head">
          <span className="oa-ai-field-label">Assistant avatar</span>
          <span className="oa-ai-field-hint">
            Shown in Library, @mentions, threads, Inbox, and Asks
          </span>
        </div>
        <div
          className="oa-ai-avatar-tabs"
          role="tablist"
          aria-label="Avatar style"
        >
          {(
            [
              ["default", "Default"],
              ["animal", "Animal + color"],
              ["upload", "Upload photo"],
            ] as const
          ).map(([tabKey, label]) => (
            <button
              key={tabKey}
              type="button"
              className="oa-ai-avatar-tab"
              role="tab"
              aria-selected={avatarTab === tabKey}
              disabled={controlsDisabled}
              onClick={() => {
                setAvatarTab(tabKey);
                setSaveError(null);
                setJustSavedMsg(null);
                setPartialSaveHandle(null);
                setResetNotice(null);
                if (tabKey !== "upload") setUploadError(null);
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {avatarTab === "default" && (
          <div className="oa-ai-avatar-panel" role="tabpanel">
            <div className="oa-ai-default-panel-row">
              <HostedAiMark size="36" avatar={{ kind: "default" }} />
              <div>
                <div className="oa-ai-default-title">
                  Default Open Artifacts mark
                </div>
                <div className="oa-ai-default-sub">
                  Matches the classic assistant tile across light and dark
                  themes.
                </div>
              </div>
            </div>
          </div>
        )}

        {avatarTab === "animal" && (
          <div className="oa-ai-avatar-panel" role="tabpanel">
            <div className="oa-ai-animal-grid">
              {pickerAnimals.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="oa-ai-animal-btn"
                  data-animal-opt={item.id}
                  aria-pressed={animal === item.id}
                  disabled={controlsDisabled}
                  onClick={() => {
                    setAnimal(item.id);
                    setSaveError(null);
                    setJustSavedMsg(null);
                    setResetNotice(null);
                  }}
                >
                  <AnimalIcon
                    id={item.id}
                    className="size-5"
                    strokeWidth={2.1}
                  />
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
            <div className="oa-ai-color-row">
              <span className="oa-ai-color-label">Tile color</span>
              {ASSISTANT_PRESENCE_COLORS.map((hex, idx) => (
                <button
                  key={hex}
                  type="button"
                  className="oa-ai-swatch"
                  data-color-opt={idx}
                  aria-label={`Color ${idx + 1}`}
                  aria-pressed={color === idx}
                  disabled={controlsDisabled}
                  style={{
                    background: `var(--oa-presence-${idx}, ${hex})`,
                  }}
                  onClick={() => {
                    setColor(idx);
                    setSaveError(null);
                    setJustSavedMsg(null);
                    setResetNotice(null);
                  }}
                />
              ))}
            </div>
          </div>
        )}

        {avatarTab === "upload" && (
          <div className="oa-ai-avatar-panel" role="tabpanel">
            <div className="oa-ai-upload-layout">
              <div
                className={`oa-ai-crop-box${
                  cropPreviewSrc && failedCropSrc !== cropPreviewSrc
                    ? " has-photo"
                    : ""
                }`}
              >
                {cropPreviewSrc && failedCropSrc !== cropPreviewSrc ? (
                  <>
                    <img
                      src={cropPreviewSrc}
                      alt=""
                      className="oa-ai-crop-img"
                      style={
                        pendingPreviewUrl
                          ? {
                              transform: `scale(${cropZoom})`,
                              transformOrigin: "center",
                            }
                          : undefined
                      }
                      onError={() => setFailedCropSrc(cropPreviewSrc)}
                    />
                    <div className="oa-ai-crop-ring" aria-hidden="true" />
                  </>
                ) : cropPreviewSrc && failedCropSrc === cropPreviewSrc ? (
                  <div className="oa-ai-crop-empty" data-crop-photo-fallback="">
                    <HostedAiMark size="48" avatar={{ kind: "default" }} />
                    <span>Photo unavailable</span>
                  </div>
                ) : (
                  <div className="oa-ai-crop-empty" aria-hidden="true">
                    <ImagePlus className="size-6" />
                    <span>No photo</span>
                  </div>
                )}
              </div>
              <div className="oa-ai-upload-controls">
                <div className="oa-ai-upload-desc">
                  PNG, JPEG, or WebP. Max 2 MB. Cropped to a square tile
                  automatically.
                </div>
                <div className="oa-ai-upload-actions">
                  <label className="oa-ai-pers-btn sm oa-ai-file-label">
                    Choose image
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      disabled={controlsDisabled}
                      onChange={onFileChange}
                    />
                  </label>
                  {canRemovePhoto && (
                    <button
                      type="button"
                      className="oa-ai-pers-btn sm ghost"
                      disabled={controlsDisabled}
                      onClick={() => void onRemovePhoto()}
                    >
                      Remove photo
                    </button>
                  )}
                </div>
                {pendingPreviewUrl && (
                  <div className="oa-ai-zoom-row">
                    <span>Crop zoom</span>
                    <input
                      type="range"
                      aria-label="Crop zoom"
                      min={1}
                      max={1.6}
                      step={0.05}
                      value={cropZoom}
                      disabled={controlsDisabled}
                      onChange={(e) => setCropZoom(Number(e.target.value))}
                    />
                    <span className="oa-ai-zoom-val">
                      {cropZoom.toFixed(2)}x
                    </span>
                  </div>
                )}
                {uploadError && (
                  <div className="oa-ai-error-banner" role="alert">
                    <span className="oa-ai-error-bang" aria-hidden="true">
                      !
                    </span>
                    <span>{uploadError}</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Inline save error banner (rolls back optimistic state on server refusal/error) */}
      {saveError && (
        <div className="oa-ai-error-banner" role="alert">
          <span className="oa-ai-error-bang" aria-hidden="true">
            !
          </span>
          <span>{saveError}</span>
        </div>
      )}

      {/* Save bar directly under Handle + Avatar, above Model/BYOK/Connectors/Instructions (DoR v3, #6138) */}
      <div className="oa-ai-save-bar" data-assistant-save-bar="">
        <span
          className={`oa-ai-save-status${
            dirty ? " dirty" : justSavedMsg ? " saved" : ""
          }`}
          role="status"
          data-assistant-save-status=""
        >
          {busy
            ? "Saving…"
            : loadPending
              ? "Loading assistant identity…"
              : loadError
                ? "Assistant identity unavailable"
                : partialSaveNote
                  ? partialSaveNote
                  : dirty
                    ? "Unsaved changes"
                    : justSavedMsg
                      ? `✓ ${justSavedMsg}`
                      : saved.handle
                        ? `Saved · visible as ${saved.displayHandle} (fallback @Assistant)`
                        : "Saved · using default @Assistant"}
        </span>
        <div className="oa-ai-save-actions">
          <button
            type="button"
            className="oa-ai-pers-btn sm"
            disabled={!dirty || busy}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="oa-ai-pers-btn sm primary"
            disabled={!canSave}
            onClick={() => void onSave()}
          >
            Save identity
          </button>
        </div>
      </div>

      {/* Existing BYOK / Model / Self-hosted / Connectors / Instructions blocks */}
      {children}
    </div>
  );
}
