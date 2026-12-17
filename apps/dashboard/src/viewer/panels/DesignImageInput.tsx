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
import { useEffect, useRef } from "react";
import { api } from "../../api/client";
import { apiFetch } from "../../api/dashboardBuild";

const extensions: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

export type ImageSelection = {
  generation: string;
  busy?: boolean;
  error?: string;
  retry?: File;
  filename?: string;
};

export type ImageSelectionResult =
  | { error: string; retry?: File }
  | { path: string; uploadId: string; filename: string; file: File };

export function DesignImageInput({
  artifactId,
  id,
  name,
  value,
  editable,
  focusRequest,
  selection,
  onStart,
  onFinish,
  onClear,
  saveError,
  retryableSave,
}: {
  artifactId: string;
  id: string;
  name: string;
  value: string;
  editable: boolean;
  focusRequest?: string;
  selection?: ImageSelection;
  onStart: (generation: string) => void;
  onFinish: (generation: string, result: ImageSelectionResult) => void;
  onClear: () => void;
  saveError?: string;
  retryableSave?: boolean;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const retrySaveButton = useRef<HTMLButtonElement>(null);
  const chooseImageButton = useRef<HTMLButtonElement>(null);
  const restoreUploadFocus = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (focusRequest) fileInput.current?.focus();
  }, [focusRequest]);
  useEffect(() => {
    if (retryableSave) retrySaveButton.current?.focus();
  }, [retryableSave]);
  const { busy, error, retry, filename, generation } = selection ?? {};
  useEffect(() => {
    if (busy || !generation || restoreUploadFocus.current !== generation)
      return;
    restoreUploadFocus.current = undefined;
    if (document.activeElement === document.body) fileInput.current?.focus();
  }, [busy, generation]);

  const limit = LIMITS.fileBytes / (1024 * 1024);
  const submit = async (file: File, restoreFocus = false) => {
    const generation = crypto.randomUUID();
    restoreUploadFocus.current = restoreFocus ? generation : undefined;
    onStart(generation);
    const fail = (error: string, retry?: File) =>
      onFinish(generation, { error, retry });
    const extension = extensions[file.type];
    if (
      !Object.hasOwn(extensions, file.type) ||
      !file.size ||
      file.size > LIMITS.fileBytes
    ) {
      fail(`Choose a PNG, JPEG or WebP image up to ${limit} MiB.`);
      return;
    }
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
        fail(
          "The file’s bytes don’t match its image format. Choose another file.",
        );
        return;
      }
      if (!hasCompleteDesignImage(new Uint8Array(bytes), file.type)) {
        fail(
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
          fail(
            "The image exceeds 8,192 px per side or 32 megapixels. Choose another file.",
          );
          return;
        }
      } catch {
        fail(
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
      const response = await apiFetch(slot.url, {
        method: "PUT",
        body: file,
        credentials: "omit",
      });
      if (!response.ok) throw new Error("Image upload failed");
      onFinish(generation, {
        path,
        uploadId: slot.uploadId,
        filename: file.name,
        file,
      });
    } catch {
      fail("Couldn’t upload this image. Retry or choose another file.", file);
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
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file)
                void submit(
                  file,
                  document.activeElement === chooseImageButton.current,
                );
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
            <Button type="button" variant="ghost" size="sm" onClick={onClear}>
              Clear image
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
