import { type Editor, Extension, mergeAttributes, Node } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import {
  type NodeViewProps,
  NodeViewWrapper,
  ReactNodeViewRenderer,
} from "@tiptap/react";
import { useState } from "react";

export type DocImageWidth = "fit" | "wide" | "full";

const MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

interface PendingUpload {
  file: File;
  artifactId: string;
  previewUrl: string;
  controller: AbortController;
}

const pendingUploads = new Map<string, PendingUpload>();
let uploadSeq = 0;

function nextUploadId(): string {
  uploadSeq += 1;
  return `docimg_${Date.now()}_${uploadSeq}`;
}

function isSvgFile(file: File): boolean {
  return (
    file.type === "image/svg+xml" || file.name.toLowerCase().endsWith(".svg")
  );
}

function isImageLikeFile(file: File): boolean {
  return file.type.startsWith("image/") || isSvgFile(file);
}

function updateNodeByUploadId(
  editor: Editor,
  uploadId: string,
  patch: Record<string, unknown>,
): boolean {
  let foundPos: number | null = null;
  let foundAttrs: Record<string, unknown> | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (
      foundPos === null &&
      node.type.name === "docImage" &&
      node.attrs.uploadId === uploadId
    ) {
      foundPos = pos;
      foundAttrs = node.attrs;
      return false;
    }
    return undefined;
  });
  if (foundPos === null || !foundAttrs) return false;
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(foundPos, undefined, {
      ...(foundAttrs as Record<string, unknown>),
      ...patch,
    }),
  );
  return true;
}

function cleanupUpload(uploadId: string, revokePreview = true): void {
  const entry = pendingUploads.get(uploadId);
  if (!entry) return;
  if (revokePreview) URL.revokeObjectURL(entry.previewUrl);
  pendingUploads.delete(uploadId);
}

function runUpload(editor: Editor, uploadId: string): void {
  const entry = pendingUploads.get(uploadId);
  if (!entry) return;

  const controller = new AbortController();
  entry.controller = controller;

  const form = new FormData();
  form.append("file", entry.file);

  fetch(`/api/v1/artifacts/${entry.artifactId}/doc/images`, {
    method: "POST",
    headers: { "X-OA-Request": "1" },
    credentials: "same-origin",
    body: form,
    signal: controller.signal,
  })
    .then(async (res) => {
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(
          (body as { message?: string }).message ??
            `Upload failed (${res.status})`,
        );
      }
      return res.json() as Promise<{
        imageId: string;
        mime: string;
        size: number;
      }>;
    })
    .then(({ imageId }) => {
      const src = `/api/v1/artifacts/${entry.artifactId}/doc/images/${imageId}`;
      updateNodeByUploadId(editor, uploadId, {
        src,
        imageId,
        uploading: false,
        error: null,
        errorKind: null,
        uploadId: null,
        filename: null,
      });
      cleanupUpload(uploadId, true);
    })
    .catch((err: unknown) => {
      if (err instanceof DOMException && err.name === "AbortError") {
        cleanupUpload(uploadId, true);
        return;
      }
      const message =
        err instanceof Error && err.message ? err.message : "Upload failed";
      updateNodeByUploadId(editor, uploadId, {
        uploading: false,
        error: message,
        errorKind: "upload",
      });
    });
}

export function insertDocImage(
  editor: Editor,
  file: File,
  artifactId: string,
): void {
  const filename = file.name || "image";
  if (isSvgFile(file)) {
    editor
      .chain()
      .focus()
      .insertContent({
        type: "docImage",
        attrs: {
          filename,
          errorKind: "svg",
          error:
            "SVG files are blocked for security. Upload PNG, JPEG, WebP, or GIF (max 10 MB).",
        },
      })
      .run();
    return;
  }
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    editor
      .chain()
      .focus()
      .insertContent({
        type: "docImage",
        attrs: {
          filename,
          errorKind: "unsupported",
          error:
            "Unsupported image format. Upload PNG, JPEG, WebP, or GIF (max 10 MB).",
        },
      })
      .run();
    return;
  }
  if (file.size > MAX_BYTES) {
    editor
      .chain()
      .focus()
      .insertContent({
        type: "docImage",
        attrs: {
          filename,
          errorKind: "unsupported",
          error: "Image must be under 10 MB.",
        },
      })
      .run();
    return;
  }

  const uploadId = nextUploadId();
  const previewUrl = URL.createObjectURL(file);
  pendingUploads.set(uploadId, {
    file,
    artifactId,
    previewUrl,
    controller: new AbortController(),
  });

  editor
    .chain()
    .focus()
    .insertContent({
      type: "docImage",
      attrs: {
        uploadId,
        filename,
        uploading: true,
      },
    })
    .run();

  runUpload(editor, uploadId);
}

export const DocImage = Node.create({
  name: "docImage",
  group: "block",
  draggable: true,
  atom: true,

  addAttributes() {
    return {
      src: { default: null },
      alt: { default: null },
      caption: { default: null },
      width: { default: "fit" as DocImageWidth },
      imageId: { default: null },
      uploadId: { default: null, rendered: false },
      filename: { default: null, rendered: false },
      uploading: { default: false, rendered: false },
      error: { default: null, rendered: false },
      errorKind: { default: null, rendered: false },
    };
  },

  parseHTML() {
    return [{ tag: "figure[data-doc-image]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "figure",
      mergeAttributes(HTMLAttributes, { "data-doc-image": "" }),
      ["img", { src: HTMLAttributes.src, alt: HTMLAttributes.alt }],
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(DocImageView);
  },
});

const docImagePasteKey = new PluginKey("docImagePaste");

export interface DocImagePasteDropOptions {
  artifactId: string;
  enabledRef: { current: boolean };
}

export const DocImagePasteDrop = Extension.create<DocImagePasteDropOptions>({
  name: "docImagePasteDrop",

  addOptions() {
    return { artifactId: "", enabledRef: { current: false } };
  },

  addProseMirrorPlugins() {
    const { editor } = this;
    const opts = this.options;
    const setDropActive = (el: HTMLElement, active: boolean) => {
      if (active) el.setAttribute("data-oa-img-drop", "true");
      else el.removeAttribute("data-oa-img-drop");
    };
    return [
      new Plugin({
        key: docImagePasteKey,
        props: {
          handlePaste(_view, event) {
            if (!opts.enabledRef.current) return false;
            const files = Array.from(event.clipboardData?.files ?? []);
            const img = files.find(isImageLikeFile);
            if (!img) return false;
            insertDocImage(editor, img, opts.artifactId);
            return true;
          },
          handleDrop(view, event) {
            setDropActive(view.dom, false);
            if (!opts.enabledRef.current) return false;
            const files = Array.from(
              (event as DragEvent).dataTransfer?.files ?? [],
            );
            const img = files.find(isImageLikeFile);
            if (!img) return false;
            event.preventDefault();
            insertDocImage(editor, img, opts.artifactId);
            return true;
          },
          handleDOMEvents: {
            dragover(view, event) {
              if (!opts.enabledRef.current) return false;
              const types = (event as DragEvent).dataTransfer?.types ?? [];
              if (Array.from(types).includes("Files")) {
                setDropActive(view.dom, true);
              }
              return false;
            },
            dragleave(view, event) {
              const rel = (event as DragEvent)
                .relatedTarget as globalThis.Node | null;
              if (!rel || !view.dom.contains(rel)) {
                setDropActive(view.dom, false);
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});

function DocImageView({
  node,
  selected,
  editor,
  updateAttributes,
  deleteNode,
}: NodeViewProps) {
  const {
    src,
    alt,
    caption,
    width,
    uploadId,
    filename,
    uploading,
    error,
    errorKind,
  } = node.attrs as {
    src: string | null;
    alt: string | null;
    caption: string | null;
    width: DocImageWidth;
    uploadId: string | null;
    filename: string | null;
    uploading: boolean;
    error: string | null;
    errorKind: "svg" | "unsupported" | "upload" | null;
  };

  const [altOpen, setAltOpen] = useState(false);
  const [altDraft, setAltDraft] = useState(alt ?? "");

  const widthClass =
    width === "wide"
      ? "oa-doc-img-wide"
      : width === "full"
        ? "oa-doc-img-full"
        : "oa-doc-img-fit";

  const pending = uploadId ? pendingUploads.get(uploadId) : undefined;
  const editable = editor.isEditable;

  const handleCancel = () => {
    if (uploadId) {
      pending?.controller.abort();
      cleanupUpload(uploadId, true);
    }
    deleteNode();
  };

  const handleRetry = () => {
    if (!uploadId || !pending) return;
    updateAttributes({ uploading: true, error: null, errorKind: null });
    runUpload(editor, uploadId);
  };

  const handleRemove = () => {
    if (uploadId) cleanupUpload(uploadId, true);
    deleteNode();
  };

  const setWidth = (next: DocImageWidth) => {
    updateAttributes({ width: next });
  };

  const saveAlt = () => {
    updateAttributes({ alt: altDraft.trim() || null });
    setAltOpen(false);
  };

  if (uploading) {
    return (
      <NodeViewWrapper
        className={`oa-doc-img ${widthClass}`}
        data-doc-image=""
        data-state="uploading"
      >
        <div className="oa-doc-img-box">
          {pending?.previewUrl && (
            <img
              src={pending.previewUrl}
              alt={filename ?? "Uploading image"}
              draggable={false}
              className="oa-doc-img-preview"
            />
          )}
          <div className="oa-doc-img-upload-overlay" role="status">
            <div className="oa-doc-img-upload-label">
              Uploading {filename ?? "image"}…
            </div>
            <div className="oa-doc-img-prog" aria-hidden="true">
              <div className="oa-doc-img-prog-fill" />
            </div>
            <button
              type="button"
              className="oa-doc-img-btn"
              onClick={handleCancel}
            >
              Cancel
            </button>
          </div>
        </div>
        <figcaption className="oa-doc-img-caption">
          Optimistic preview · you can keep typing while upload finishes
        </figcaption>
      </NodeViewWrapper>
    );
  }

  if (error) {
    const isBlocked = errorKind === "svg" || errorKind === "unsupported";
    const heading = isBlocked
      ? `Unsupported file type: ${filename ?? "file"}`
      : `Could not upload ${filename ?? "image"}`;
    return (
      <NodeViewWrapper
        className="oa-doc-img oa-doc-img-wide"
        data-doc-image=""
        data-state="error"
      >
        <div
          className="oa-doc-img-error"
          data-kind={isBlocked ? "blocked" : "upload"}
          role="alert"
        >
          <div className="oa-doc-img-err-copy">
            <div className="oa-doc-img-err-title">{heading}</div>
            <div className="oa-doc-img-err-detail">{error}</div>
          </div>
          <div className="oa-doc-img-err-actions">
            {!isBlocked && pending && (
              <button
                type="button"
                className="oa-doc-img-btn oa-doc-img-btn-primary"
                onClick={handleRetry}
              >
                Retry
              </button>
            )}
            <button
              type="button"
              className={`oa-doc-img-btn ${isBlocked ? "" : "oa-doc-img-btn-danger"}`}
              onClick={handleRemove}
            >
              {isBlocked ? "Dismiss" : "Remove"}
            </button>
          </div>
        </div>
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper
      className={`oa-doc-img ${widthClass} ${selected ? "oa-doc-img-selected" : ""}`}
      data-doc-image=""
      data-width={width}
    >
      {selected && editable && src && (
        <div className="oa-doc-img-tb-wrap" contentEditable={false}>
          <div
            className="oa-doc-img-toolbar"
            role="toolbar"
            aria-label="Selected image controls"
          >
            {(["fit", "wide", "full"] as const).map((w) => (
              <button
                key={w}
                type="button"
                className={`oa-doc-img-tb-btn ${width === w ? "is-active" : ""}`}
                aria-pressed={width === w}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setWidth(w)}
              >
                {w === "fit" ? "Fit" : w === "wide" ? "Wide" : "Full"}
              </button>
            ))}
            <span className="oa-doc-img-tb-sep" aria-hidden="true" />
            <button
              type="button"
              className={`oa-doc-img-tb-btn ${altOpen ? "is-active" : ""}`}
              aria-pressed={altOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setAltDraft(alt ?? "");
                setAltOpen((v) => !v);
              }}
            >
              Alt
            </button>
            <span className="oa-doc-img-tb-sep" aria-hidden="true" />
            <button
              type="button"
              className="oa-doc-img-tb-btn is-danger"
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleRemove}
            >
              Delete
            </button>
          </div>
        </div>
      )}

      <div className={`oa-doc-img-box ${selected ? "is-selected" : ""}`}>
        {src && <img src={src} alt={alt ?? ""} draggable={false} />}
      </div>

      {altOpen && editable && (
        <div className="oa-doc-img-alt-pop" contentEditable={false}>
          <label className="oa-doc-img-alt-label" htmlFor="oa-doc-img-alt-in">
            Alt text (screen readers &amp; doc.md)
          </label>
          <input
            id="oa-doc-img-alt-in"
            type="text"
            className="oa-doc-img-alt-input"
            value={altDraft}
            placeholder="Describe this image…"
            onChange={(e) => setAltDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                saveAlt();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setAltOpen(false);
              }
            }}
          />
          <div className="oa-doc-img-alt-actions">
            <button
              type="button"
              className="oa-doc-img-btn oa-doc-img-btn-primary"
              onClick={saveAlt}
            >
              Done
            </button>
          </div>
        </div>
      )}

      {editable && selected ? (
        <input
          type="text"
          className="oa-doc-img-caption-input"
          aria-label="Image caption"
          placeholder="Add a caption…"
          value={caption ?? ""}
          onChange={(e) =>
            updateAttributes({ caption: e.target.value || null })
          }
        />
      ) : (
        caption && (
          <figcaption className="oa-doc-img-caption">{caption}</figcaption>
        )
      )}
    </NodeViewWrapper>
  );
}
