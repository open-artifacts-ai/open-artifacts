import {
  checkEntry,
  DESIGN_IMAGE_MAX_PIXELS,
  DESIGN_IMAGE_MAX_SIDE,
  hasCompleteDesignImage,
  LIMITS,
  R,
  SNIFF_BYTES,
  UploadCreatedSchema,
} from "@oa/shared";
import { Button, Input } from "@oa/ui/shadcn";
import { useEffect, useRef, useState } from "react";
import { api } from "../../api/client";

const extensions: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

export function DesignImageInput({
  artifactId,
  id,
  name,
  value,
  editable,
  focusRequest,
  onUpload,
  onBusy,
  onClear,
  saveError,
  retryableSave,
  onClearSaveError,
}: {
  artifactId: string;
  id: string;
  name: string;
  value: string;
  editable: boolean;
  focusRequest?: string;
  onUpload: (path: string, uploadId: string) => void;
  onBusy: (busy: boolean) => void;
  onClear: () => void;
  saveError?: string;
  retryableSave?: boolean;
  onClearSaveError: () => void;
}) {
  const lock = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const retrySaveButton = useRef<HTMLButtonElement>(null);
  const chooseImageButton = useRef<HTMLButtonElement>(null);
  const restoreUploadFocus = useRef(false);
  useEffect(() => {
    if (focusRequest) fileInput.current?.focus();
  }, [focusRequest]);
  useEffect(() => {
    if (retryableSave) retrySaveButton.current?.focus();
  }, [retryableSave]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    // A selection removes the recovery buttons. Return focus to the upload
    // field once it is enabled, unless the user has already moved focus.
    if (busy || retryableSave || !restoreUploadFocus.current) return;
    restoreUploadFocus.current = false;
    if (document.activeElement === document.body) fileInput.current?.focus();
  }, [busy, retryableSave]);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState<File>();
  const [filename, setFilename] = useState("");
  const limit = LIMITS.fileBytes / (1024 * 1024);
  const submit = async (file: File) => {
    if (lock.current) return;
    const extension = extensions[file.type];
    setRetry(undefined);
    onClearSaveError();
    if (
      !Object.hasOwn(extensions, file.type) ||
      !file.size ||
      file.size > LIMITS.fileBytes
    ) {
      setError(`Choose a PNG, JPEG or WebP image up to ${limit} MiB.`);
      return;
    }
    lock.current = true;
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      const bytes = await file.arrayBuffer();
      const head = new Uint8Array(
        bytes,
        0,
        Math.min(bytes.byteLength, SNIFF_BYTES),
      );
      if (
        checkEntry(
          `image.${extension}`,
          "image",
          head,
          bytes.byteLength > head.length,
          file.type,
        )
      ) {
        setError(
          "The file’s bytes don’t match its image format. Choose another file.",
        );
        return;
      }
      if (!hasCompleteDesignImage(new Uint8Array(bytes), file.type)) {
        setError(
          "This image is incomplete or could not be decoded. Choose another file.",
        );
        return;
      }
      const previewUrl = URL.createObjectURL(file);
      try {
        const image = new Image();
        image.src = previewUrl;
        await image.decode();
        if (
          image.naturalWidth > DESIGN_IMAGE_MAX_SIDE ||
          image.naturalHeight > DESIGN_IMAGE_MAX_SIDE ||
          image.naturalWidth * image.naturalHeight > DESIGN_IMAGE_MAX_PIXELS
        ) {
          setError(
            "The image exceeds 8,192 px per side or 32 megapixels. Choose another file.",
          );
          return;
        }
      } catch {
        setError(
          "This image could not be decoded in your browser. Choose another file.",
        );
        return;
      } finally {
        URL.revokeObjectURL(previewUrl);
      }
      const sha256 = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
      const path = `design/assets/${sha256}.${extension}`;
      const slot = await api.send(
        "POST",
        R.uploads,
        {
          artifactId,
          path,
          contentType: file.type,
          size: file.size,
          sha256,
        },
        UploadCreatedSchema,
      );
      const response = await fetch(slot.url, {
        method: "PUT",
        body: file,
        credentials: "omit",
      });
      if (!response.ok) throw new Error("Image upload failed");
      onUpload(path, slot.uploadId);
      setFilename(file.name);
    } catch {
      setError("Couldn’t upload this image. Retry or choose another file.");
      setRetry(file);
    } finally {
      lock.current = false;
      setBusy(false);
      onBusy(false);
    }
  };

  const message = error || saveError;
  return (
    <div className="grid gap-1">
      {editable && (
        <>
          <label htmlFor={id}>Upload image</label>
          <Input
            ref={fileInput}
            id={id}
            name={name}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            aria-describedby={`${id}-hint${message ? ` ${id}-error` : ""}`}
            aria-invalid={!!error || (!!saveError && !retryableSave)}
            disabled={busy}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) {
                restoreUploadFocus.current =
                  document.activeElement === chooseImageButton.current;
                void submit(file);
              }
            }}
          />
          <p id={`${id}-hint`} className="text-muted-foreground">
            Still PNG, JPEG or WebP. Up to {limit} MiB, 8,192 px per side and{" "}
            {DESIGN_IMAGE_MAX_PIXELS / 1_000_000} megapixels.
          </p>
          {message && (
            <p id={`${id}-error`} role="alert" className="text-destructive">
              {message}
            </p>
          )}
          {(retryableSave || error || saveError) && (
            <div className="flex flex-wrap gap-2">
              {retryableSave && !error && (
                <Button
                  ref={retrySaveButton}
                  type="submit"
                  size="sm"
                  variant="outline"
                  aria-describedby={`${id}-error`}
                >
                  Retry save
                </Button>
              )}
              <Button
                ref={chooseImageButton}
                type="button"
                size="sm"
                variant="outline"
                aria-describedby={`${id}-error`}
                disabled={busy}
                onClick={() => fileInput.current?.click()}
              >
                Choose another image
              </Button>
            </div>
          )}
          {retry && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void submit(retry)}
            >
              Retry upload
            </Button>
          )}
          <span role="status" className="break-all text-muted-foreground">
            {busy
              ? "Uploading image…"
              : value && filename && (!message || retryableSave)
                ? `${filename} selected`
                : ""}
          </span>
        </>
      )}
      {value && (
        <div className="flex items-center justify-between gap-2 text-muted-foreground">
          Custom image
          {editable && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setFilename("");
                setError("");
                setRetry(undefined);
                onClearSaveError();
                onClear();
              }}
            >
              Clear image
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
