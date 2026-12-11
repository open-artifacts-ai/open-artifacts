import { type Editor, Extension, mergeAttributes, Node } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import {
  type NodeViewProps,
  NodeViewWrapper,
  ReactNodeViewRenderer,
} from "@tiptap/react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  useRef,
  useState,
} from "react";
import { quoteLines } from "../comments/noteQuote";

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
  /** The docs.images flag: off means no controls, paste or drop (#4400). */
  enabledRef: { current: boolean };
  /** Whether the viewer may comment (Comment / Ask Agent on an image). */
  canCommentRef?: { current: boolean };
  /**
   * False in Suggesting mode: image edits (width, alt, caption, delete, paste,
   * drop) would land untracked, so only Comment / Ask Agent show there.
   * Absent means direct editing (#4400).
   */
  directEditingRef?: { current: boolean };
  /** Hands a quoted image reference to the whole-page comment composer. */
  onCommentRef?: { current: ((quote: string) => void) | null };
}

/** The window event the Docs bottom bar answers by opening Ask Agent (⌘J). */
export const DOC_ASK_AGENT_EVENT = "oa-doc-ask-agent";

const PRESETS: readonly DocImageWidth[] = ["fit", "wide", "full"];

/**
 * Snap a dragged width to a preset. The presets are the only widths the
 * schema holds: fit is 76% of the column, wide the whole column, full bleeds
 * past it.
 */
export function snapDocImageWidth(px: number, columnPx: number): DocImageWidth {
  if (columnPx <= 0) return "fit";
  const ratio = px / columnPx;
  if (ratio < 0.88) return "fit";
  if (ratio < 1.04) return "wide";
  return "full";
}

/** Text a person typed, made safe for the schema's text attrs (no control chars, 500 max). */
export function cleanImageText(value: string): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it strips
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  return clean.slice(0, 500).trim() ? clean.slice(0, 500) : null;
}

/** An image as the Markdown line doc.md holds, the anchor text of a comment on it. */
export function docImageSource(alt: string | null, imageId: string): string {
  return `![${alt ?? ""}](oa-doc-image://${imageId})`;
}

export const DocImagePasteDrop = Extension.create<DocImagePasteDropOptions>({
  name: "docImagePasteDrop",

  addOptions() {
    return {
      artifactId: "",
      enabledRef: { current: false },
      canCommentRef: { current: false },
      onCommentRef: { current: null },
    };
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
            if (opts.directEditingRef?.current === false) return false;
            const files = Array.from(event.clipboardData?.files ?? []);
            const img = files.find(isImageLikeFile);
            if (!img) return false;
            insertDocImage(editor, img, opts.artifactId);
            return true;
          },
          handleDrop(view, event) {
            setDropActive(view.dom, false);
            if (!opts.enabledRef.current) return false;
            if (opts.directEditingRef?.current === false) return false;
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

function pasteDropOptions(editor: Editor): DocImagePasteDropOptions | null {
  const ext = editor.extensionManager.extensions.find(
    (e) => e.name === "docImagePasteDrop",
  );
  return (ext?.options as DocImagePasteDropOptions | undefined) ?? null;
}

function DocImageView({
  node,
  selected,
  editor,
  updateAttributes,
  deleteNode,
}: NodeViewProps) {
  const {
    src: rawSrc,
    alt,
    caption,
    width,
    imageId,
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
    imageId: string | null;
    uploadId: string | null;
    filename: string | null;
    uploading: boolean;
    error: string | null;
    errorKind: "svg" | "unsupported" | "upload" | null;
  };

  const opts = pasteDropOptions(editor);
  const controlsOn = opts?.enabledRef.current === true;
  const canComment = controlsOn && opts?.canCommentRef?.current === true;
  // A doc.md or agent-written image carries only its imageId.
  const src =
    rawSrc ??
    (imageId && opts?.artifactId
      ? `/api/v1/artifacts/${opts.artifactId}/doc/images/${imageId}`
      : null);

  const [altOpen, setAltOpen] = useState(false);
  const [altDraft, setAltDraft] = useState(alt ?? "");
  const [dragPx, setDragPx] = useState<number | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    startX: number;
    startPx: number;
    columnPx: number;
    sign: 1 | -1;
  } | null>(null);

  const widthClass =
    width === "wide"
      ? "oa-doc-img-wide"
      : width === "full"
        ? "oa-doc-img-full"
        : "oa-doc-img-fit";

  const pending = uploadId ? pendingUploads.get(uploadId) : undefined;
  const directEditing = opts?.directEditingRef?.current !== false;
  const editable = editor.isEditable && directEditing;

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
    if (next !== width) updateAttributes({ width: next });
  };

  const saveAlt = () => {
    updateAttributes({ alt: cleanImageText(altDraft)?.trim() ?? null });
    setAltOpen(false);
  };

  const commentOnImage = () => {
    if (!imageId) return;
    const quote = quoteLines(docImageSource(alt, imageId));
    if (quote) opts?.onCommentRef?.current?.(quote);
  };

  const askAboutImage = () => {
    window.dispatchEvent(new CustomEvent(DOC_ASK_AGENT_EVENT));
  };

  const startResize = (sign: 1 | -1) => (e: PointerEvent) => {
    const box = boxRef.current;
    if (!box || !editable) return;
    e.preventDefault();
    e.stopPropagation();
    const column =
      box.closest<HTMLElement>(".oa-doc-prose")?.clientWidth ||
      box.parentElement?.parentElement?.clientWidth ||
      box.offsetWidth;
    dragRef.current = {
      startX: e.clientX,
      startPx: box.offsetWidth,
      columnPx: column,
      sign,
    };
    setDragPx(box.offsetWidth);
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };

  const moveResize = (e: PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    // The figure is centred, so both edges move for one edge's drag.
    const next = d.startPx + 2 * d.sign * (e.clientX - d.startX);
    setDragPx(Math.max(80, next));
  };

  const endResize = (e: PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    const next = d.startPx + 2 * d.sign * (e.clientX - d.startX);
    setDragPx(null);
    setWidth(snapDocImageWidth(next, d.columnPx));
  };

  const keyResize = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const at = PRESETS.indexOf(width);
    const grow = e.key === "ArrowRight";
    const to = PRESETS[Math.min(2, Math.max(0, at + (grow ? 1 : -1)))];
    if (to) setWidth(to);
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

  const canEditImage = controlsOn && editable;
  const showToolbar = selected && Boolean(src) && (canEditImage || canComment);
  const tb = (label: string, extra = "") => ({
    type: "button" as const,
    className: `oa-doc-img-tb-btn ${extra}`.trim(),
    "aria-label": label,
    onMouseDown: (e: MouseEvent) => e.preventDefault(),
  });

  return (
    <NodeViewWrapper
      className={`oa-doc-img ${widthClass} ${selected ? "oa-doc-img-selected" : ""}`}
      data-doc-image=""
      data-width={width}
      style={
        dragPx !== null ? { width: dragPx, transition: "none" } : undefined
      }
    >
      {showToolbar && (
        <div className="oa-doc-img-tb-wrap" contentEditable={false}>
          <div
            className="oa-doc-img-toolbar"
            role="toolbar"
            aria-label="Selected image controls"
          >
            {canEditImage && (
              <>
                {PRESETS.map((w) => (
                  <button
                    key={w}
                    {...tb(
                      w === "fit" ? "Fit" : w === "wide" ? "Wide" : "Full",
                      width === w ? "is-active" : "",
                    )}
                    aria-pressed={width === w}
                    onClick={() => setWidth(w)}
                  >
                    {w === "fit" ? "Fit" : w === "wide" ? "Wide" : "Full"}
                  </button>
                ))}
                <span className="oa-doc-img-tb-sep" aria-hidden="true" />
                <button
                  {...tb("Alt", altOpen ? "is-active" : "")}
                  aria-pressed={altOpen}
                  aria-expanded={altOpen}
                  onClick={() => {
                    setAltDraft(alt ?? "");
                    setAltOpen((v) => !v);
                  }}
                >
                  Alt
                </button>
              </>
            )}
            {canComment && imageId && (
              <>
                <span className="oa-doc-img-tb-sep" aria-hidden="true" />
                {opts?.onCommentRef?.current && (
                  <button {...tb("Comment")} onClick={commentOnImage}>
                    Comment
                  </button>
                )}
                <button {...tb("Ask Agent")} onClick={askAboutImage}>
                  Ask Agent
                </button>
              </>
            )}
            {canEditImage && (
              <>
                <span className="oa-doc-img-tb-sep" aria-hidden="true" />
                <button {...tb("Delete", "is-danger")} onClick={handleRemove}>
                  Delete
                </button>
              </>
            )}
          </div>
        </div>
      )}

      <div
        ref={boxRef}
        className={`oa-doc-img-box ${selected ? "is-selected" : ""}`}
      >
        {src && <img src={src} alt={alt ?? ""} draggable={false} />}
        {selected && canEditImage && src && (
          <>
            {([-1, 1] as const).map((sign) => (
              <button
                key={sign}
                type="button"
                className="oa-doc-img-handle"
                data-side={sign < 0 ? "left" : "right"}
                aria-label={`Resize image from the ${sign < 0 ? "left" : "right"} edge`}
                contentEditable={false}
                onPointerDown={startResize(sign)}
                onPointerMove={moveResize}
                onPointerUp={endResize}
                onPointerCancel={() => {
                  dragRef.current = null;
                  setDragPx(null);
                }}
                onKeyDown={keyResize}
              />
            ))}
          </>
        )}
      </div>

      {altOpen && canEditImage && (
        <div className="oa-doc-img-alt-pop" contentEditable={false}>
          <label className="oa-doc-img-alt-label" htmlFor="oa-doc-img-alt-in">
            Alt text (screen readers &amp; doc.md)
          </label>
          <input
            id="oa-doc-img-alt-in"
            type="text"
            className="oa-doc-img-alt-input"
            value={altDraft}
            maxLength={500}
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

      {canEditImage && selected ? (
        <input
          type="text"
          className="oa-doc-img-caption-input"
          aria-label="Image caption"
          placeholder="Add a caption…"
          maxLength={500}
          value={caption ?? ""}
          onChange={(e) =>
            updateAttributes({ caption: cleanImageText(e.target.value) })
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
