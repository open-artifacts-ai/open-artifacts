import {
  DOC_IMAGE_WIDTH_PRESETS,
  type DocImageWidth,
  isAllowedDocImageSrc,
  isAllowedDocImageWidth,
  isAllowedExternalImageUrl,
  MAX_DOC_IMAGE_WIDTH_PX,
  MIN_DOC_IMAGE_WIDTH_PX,
  parseDocImageWidthPx,
} from "@oa/doc-schema";
import { type Editor, Extension, mergeAttributes, Node } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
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
import { apiFetch } from "../../api/dashboardBuild";
import { quoteLines } from "../comments/noteQuote";
import {
  type SuggestingRuntimeState,
  suggestDeleteImage,
  suggestImageCaption,
  suggestInsertImage,
} from "./suggestions";

export type { DocImageWidth };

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

// Upload state is editor-local. It lives in a plugin and shows as a widget,
// never as attrs on the docImage node: y-prosemirror copies every node attr
// into the shared Y doc, and the server reads that doc against the shared
// schema, which has no upload attrs. The node is inserted, with its imageId
// only, once the upload has finished.
interface Placeholder {
  id: string;
  pos: number;
  filename: string;
  status: "uploading" | "error";
  error: string | null;
  errorKind: "svg" | "unsupported" | "upload" | null;
}

type PlaceholderMeta =
  | { add: Placeholder }
  | { patch: { id: string } & Partial<Placeholder> }
  | { remove: string };

const placeholderKey = new PluginKey<Placeholder[]>("docImagePlaceholders");

function placeholderOf(editor: Editor, id: string): Placeholder | undefined {
  return placeholderKey.getState(editor.state)?.find((p) => p.id === id);
}

function dispatchPlaceholder(editor: Editor, meta: PlaceholderMeta): void {
  if (editor.isDestroyed) return;
  editor.view.dispatch(editor.state.tr.setMeta(placeholderKey, meta));
}

function cleanupUpload(uploadId: string, revokePreview = true): void {
  const entry = pendingUploads.get(uploadId);
  if (!entry) return;
  if (revokePreview) URL.revokeObjectURL(entry.previewUrl);
  pendingUploads.delete(uploadId);
}

function finishUpload(editor: Editor, uploadId: string, imageId: string): void {
  const ph = placeholderOf(editor, uploadId);
  if (ph && !editor.isDestroyed) {
    const type = editor.schema.nodes.docImage;
    if (type) {
      const tr = editor.state.tr
        .setMeta(placeholderKey, { remove: uploadId })
        .insert(ph.pos, type.create({ imageId }));
      editor.view.dispatch(tr);
    }
  }
  cleanupUpload(uploadId, true);
}

function runUpload(editor: Editor, uploadId: string): void {
  const entry = pendingUploads.get(uploadId);
  if (!entry) return;

  const controller = new AbortController();
  entry.controller = controller;

  const form = new FormData();
  form.append("file", entry.file);

  apiFetch(`/api/v1/artifacts/${entry.artifactId}/doc/images`, {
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
    .then(({ imageId }) => finishUpload(editor, uploadId, imageId))
    .catch((err: unknown) => {
      if (err instanceof DOMException && err.name === "AbortError") {
        cleanupUpload(uploadId, true);
        return;
      }
      const message =
        err instanceof Error && err.message ? err.message : "Upload failed";
      dispatchPlaceholder(editor, {
        patch: {
          id: uploadId,
          status: "error",
          error: message,
          errorKind: "upload",
        },
      });
    });
}

/** Where a new image goes: after the block holding the selection. */
function insertionPos(editor: Editor): number {
  const { $to } = editor.state.selection;
  return $to.depth >= 1 ? $to.after(1) : $to.pos;
}

function addPlaceholder(
  editor: Editor,
  p: Omit<Placeholder, "pos" | "error" | "errorKind"> &
    Partial<Pick<Placeholder, "error" | "errorKind">>,
): void {
  dispatchPlaceholder(editor, {
    add: {
      error: null,
      errorKind: null,
      ...p,
      pos: insertionPos(editor),
    },
  });
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(
  label: string,
  className: string,
  onClick: () => void,
): HTMLButtonElement {
  const b = el("button", className, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function placeholderDom(editor: Editor, ph: Placeholder): HTMLElement {
  const pending = pendingUploads.get(ph.id);
  const remove = () => {
    if (ph.status === "uploading") pending?.controller.abort();
    cleanupUpload(ph.id, true);
    dispatchPlaceholder(editor, { remove: ph.id });
  };

  if (ph.status === "uploading") {
    const root = el("div", "oa-doc-img oa-doc-img-fit");
    root.setAttribute("data-doc-image", "");
    root.setAttribute("data-state", "uploading");
    root.contentEditable = "false";
    const box = el("div", "oa-doc-img-box");
    if (pending?.previewUrl) {
      const img = el("img", "oa-doc-img-preview");
      img.src = pending.previewUrl;
      img.alt = ph.filename;
      img.draggable = false;
      box.append(img);
    }
    const overlay = el("div", "oa-doc-img-upload-overlay");
    overlay.setAttribute("role", "status");
    const prog = el("div", "oa-doc-img-prog");
    prog.setAttribute("aria-hidden", "true");
    prog.append(el("div", "oa-doc-img-prog-fill"));
    overlay.append(
      el("div", "oa-doc-img-upload-label", `Uploading ${ph.filename}…`),
      prog,
      button("Cancel", "oa-doc-img-btn", remove),
    );
    box.append(overlay);
    root.append(
      box,
      el(
        "div",
        "oa-doc-img-caption",
        "Optimistic preview · you can keep typing while upload finishes",
      ),
    );
    return root;
  }

  const isBlocked = ph.errorKind === "svg" || ph.errorKind === "unsupported";
  const root = el("div", "oa-doc-img oa-doc-img-wide");
  root.setAttribute("data-doc-image", "");
  root.setAttribute("data-state", "error");
  root.contentEditable = "false";
  const box = el("div", "oa-doc-img-error");
  box.setAttribute("data-kind", isBlocked ? "blocked" : "upload");
  box.setAttribute("role", "alert");
  const copy = el("div", "oa-doc-img-err-copy");
  copy.append(
    el(
      "div",
      "oa-doc-img-err-title",
      isBlocked
        ? `Unsupported file type: ${ph.filename}`
        : `Could not upload ${ph.filename}`,
    ),
    el("div", "oa-doc-img-err-detail", ph.error ?? ""),
  );
  const actions = el("div", "oa-doc-img-err-actions");
  if (!isBlocked && pending) {
    actions.append(
      button("Retry", "oa-doc-img-btn oa-doc-img-btn-primary", () => {
        dispatchPlaceholder(editor, {
          patch: {
            id: ph.id,
            status: "uploading",
            error: null,
            errorKind: null,
          },
        });
        runUpload(editor, ph.id);
      }),
    );
  }
  actions.append(
    button(
      isBlocked ? "Dismiss" : "Remove",
      `oa-doc-img-btn ${isBlocked ? "" : "oa-doc-img-btn-danger"}`.trim(),
      remove,
    ),
  );
  box.append(copy, actions);
  root.append(box);
  return root;
}

function placeholderPlugin(editor: Editor): Plugin {
  return new Plugin<Placeholder[]>({
    key: placeholderKey,
    state: {
      init: () => [],
      apply(tr, value) {
        let next = value;
        if (tr.docChanged && next.length > 0) {
          next = next.map((p) => ({ ...p, pos: tr.mapping.map(p.pos) }));
        }
        const meta = tr.getMeta(placeholderKey) as PlaceholderMeta | undefined;
        if (!meta) return next;
        if ("add" in meta) return [...next, meta.add];
        if ("remove" in meta) return next.filter((p) => p.id !== meta.remove);
        return next.map((p) =>
          p.id === meta.patch.id ? { ...p, ...meta.patch } : p,
        );
      },
    },
    props: {
      decorations(state) {
        const list = placeholderKey.getState(state) ?? [];
        if (list.length === 0) return DecorationSet.empty;
        return DecorationSet.create(
          state.doc,
          list.map((ph) =>
            Decoration.widget(ph.pos, () => placeholderDom(editor, ph), {
              key: `${ph.id}:${ph.status}:${ph.error ?? ""}`,
              side: -1,
              stopEvent: () => true,
              ignoreSelection: true,
            }),
          ),
        );
      },
    },
  });
}

/** The window event a failed image suggestion upload raises (#4400 S3). */
export const DOC_IMAGE_ERROR_EVENT = "oa-doc-image-error";

function notifyImageError(message: string): void {
  window.dispatchEvent(
    new CustomEvent(DOC_IMAGE_ERROR_EVENT, { detail: { message } }),
  );
}

/** Why a file cannot be an image here, or null (same limits as a direct insert). */
function fileProblem(file: File): string | null {
  if (isSvgFile(file))
    return "SVG files are blocked for security. Upload PNG, JPEG, WebP, or GIF (max 10 MB).";
  if (!ALLOWED_IMAGE_TYPES.has(file.type))
    return "Unsupported image format. Upload PNG, JPEG, WebP, or GIF (max 10 MB).";
  if (file.size > MAX_BYTES) return "Image must be under 10 MB.";
  return null;
}

/**
 * Suggesting mode (#4400 S3): the doc is never edited directly, so the file is
 * uploaded first and the image enters the doc only as a tracked insert.
 */
async function suggestUploadImage(
  editor: Editor,
  file: File,
  artifactId: string,
): Promise<void> {
  const problem = fileProblem(file);
  if (problem) {
    notifyImageError(problem);
    return;
  }
  try {
    const form = new FormData();
    form.append("file", file);
    const res = await apiFetch(`/api/v1/artifacts/${artifactId}/doc/images`, {
      method: "POST",
      headers: { "X-OA-Request": "1" },
      credentials: "same-origin",
      body: form,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(
        (body as { message?: string }).message ??
          `Upload failed (${res.status})`,
      );
    }
    const { imageId } = (await res.json()) as { imageId: string };
    const state = pasteDropOptions(editor)?.getSuggestingState?.();
    if (!state || state.mode !== "suggesting") return;
    suggestInsertImage(
      editor.view,
      {
        imageId,
        src: `/api/v1/artifacts/${artifactId}/doc/images/${imageId}`,
      },
      state.author,
    );
  } catch (err) {
    notifyImageError(
      err instanceof Error && err.message ? err.message : "Upload failed",
    );
  }
}

export function insertDocImage(
  editor: Editor,
  file: File,
  artifactId: string,
): void {
  if (pasteDropOptions(editor)?.getSuggestingState?.().mode === "suggesting") {
    void suggestUploadImage(editor, file, artifactId);
    return;
  }
  const filename = file.name || "image";
  if (isSvgFile(file)) {
    addPlaceholder(editor, {
      id: nextUploadId(),
      filename,
      status: "error",
      errorKind: "svg",
      error:
        "SVG files are blocked for security. Upload PNG, JPEG, WebP, or GIF (max 10 MB).",
    });
    return;
  }
  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    addPlaceholder(editor, {
      id: nextUploadId(),
      filename,
      status: "error",
      errorKind: "unsupported",
      error:
        "Unsupported image format. Upload PNG, JPEG, WebP, or GIF (max 10 MB).",
    });
    return;
  }
  if (file.size > MAX_BYTES) {
    addPlaceholder(editor, {
      id: nextUploadId(),
      filename,
      status: "error",
      errorKind: "unsupported",
      error: "Image must be under 10 MB.",
    });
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

  addPlaceholder(editor, { id: uploadId, filename, status: "uploading" });

  runUpload(editor, uploadId);
}

export const DocImage = Node.create({
  name: "docImage",
  group: "block",
  draggable: true,
  atom: true,

  addAttributes() {
    return {
      src: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const v = el.getAttribute("src");
          return v !== null && isAllowedDocImageSrc(v) ? v : null;
        },
      },
      alt: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const v = el.getAttribute("alt");
          return v !== null ? cleanImageText(v) : null;
        },
      },
      caption: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const v = el.getAttribute("caption");
          return v !== null ? cleanImageText(v) : null;
        },
      },
      width: {
        default: "fit" as DocImageWidth,
        parseHTML: (el: HTMLElement) => {
          const v = el.getAttribute("width");
          return isAllowedDocImageWidth(v) ? v : "fit";
        },
      },
      imageId: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const v = el.getAttribute("imageId");
          return v !== null && IMAGE_ID_RE.test(v) ? v : null;
        },
      },
      // Tracked suggestions live on the node (#4400 S3), like smartChip.
      // Always stripped on paste so pasted figures never carry stale suggestion attrs.
      suggestionType: { default: null, rendered: false, parseHTML: () => null },
      suggestionId: { default: null, rendered: false, parseHTML: () => null },
      authorId: { default: null, rendered: false, parseHTML: () => null },
      authorName: { default: "", rendered: false, parseHTML: () => "" },
      authorKind: { default: "user", rendered: false, parseHTML: () => "user" },
      createdAt: { default: "", rendered: false, parseHTML: () => "" },
      pendingCaption: { default: null, rendered: false, parseHTML: () => null },
    };
  },

  parseHTML() {
    return [{ tag: "figure[data-doc-image]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "figure",
      mergeAttributes(HTMLAttributes, { "data-doc-image": "" }),
      ["img", { alt: HTMLAttributes.alt }],
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(DocImageView);
  },

  addProseMirrorPlugins() {
    return [placeholderPlugin(this.editor)];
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
  /**
   * The Docs suggesting state (#4142). In Suggesting mode an image is added,
   * deleted or captioned as a tracked suggestion instead (#4400 S3).
   */
  getSuggestingState?: () => SuggestingRuntimeState;
  /** Hands a quoted image reference to the whole-page comment composer. */
  onCommentRef?: { current: ((quote: string) => void) | null };
}

/** The window event the Docs bottom bar answers by opening Ask Agent (⌘J). */
export const DOC_ASK_AGENT_EVENT = "oa-doc-ask-agent";

const PRESETS = DOC_IMAGE_WIDTH_PRESETS;

/**
 * Snap a dragged width to a preset when near one, or keep the exact pixel
 * width (clamped to 80..2000px) so dragging smaller than "fit" persists
 * instead of bouncing back.
 *
 * Presets: fit is 76% of the column, wide the whole column, full bleeds past it.
 */
export function snapDocImageWidth(px: number, columnPx: number): DocImageWidth {
  if (columnPx <= 0 || !Number.isFinite(px)) return "fit";
  const ratio = px / columnPx;
  if (ratio >= 1.04) return "full";
  if (ratio >= 0.96) return "wide";
  if (ratio >= 0.72 && ratio <= 0.8) return "fit";
  const clamped = Math.min(
    MAX_DOC_IMAGE_WIDTH_PX,
    Math.max(MIN_DOC_IMAGE_WIDTH_PX, Math.round(px)),
  );
  return `${clamped}px`;
}

/** Text a person typed, made safe for the schema's text attrs (no control chars, 500 max). */
export function cleanImageText(value: string): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it strips
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  return clean.slice(0, 500).trim() ? clean.slice(0, 500) : null;
}

/** An image as the Markdown line doc.md holds, the anchor text of a comment on it. */
export function docImageSource(
  alt: string | null,
  imageId: string | null,
  src?: string | null,
): string {
  if (imageId) return `![${alt ?? ""}](oa-doc-image://${imageId})`;
  if (isAllowedExternalImageUrl(src)) {
    const dest = /[()]/.test(src) ? `<${src}>` : src;
    return `![${alt ?? ""}](${dest})`;
  }
  return "";
}

/** Direct editing, or Suggesting mode (where an image is a tracked insert). */
function canAddImages(opts: DocImagePasteDropOptions): boolean {
  return (
    opts.directEditingRef?.current !== false ||
    opts.getSuggestingState?.().mode === "suggesting"
  );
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
            if (!canAddImages(opts)) return false;
            const files = Array.from(event.clipboardData?.files ?? []);
            const img = files.find(isImageLikeFile);
            if (!img) return false;
            insertDocImage(editor, img, opts.artifactId);
            return true;
          },
          handleDrop(view, event) {
            setDropActive(view.dom, false);
            if (!opts.enabledRef.current) return false;
            if (!canAddImages(opts)) return false;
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

/** An image id the server issued: the only thing a node may name an image by. */
const IMAGE_ID_RE = /^[\w-]{1,64}$/;

/**
 * The one URL a doc image renders from: this artifact's own private image
 * route, built from the imageId. The node's `src` attr is never used: a doc
 * (or a pasted figure) could set it to any URL, scheme or other artifact's
 * route.
 */
export function docImageRoute(
  artifactId: string | undefined,
  imageId: string | null | undefined,
): string | null {
  if (!artifactId || !imageId || !IMAGE_ID_RE.test(imageId)) return null;
  return `/api/v1/artifacts/${encodeURIComponent(artifactId)}/doc/images/${imageId}`;
}

/**
 * The URL a docImage node renders from (#4400, #6161):
 * - When `imageId` is present, ALWAYS this artifact's private image route
 *   (attrs.src is never used, preventing spoofing or cross-artifact reads).
 * - Otherwise, only a strictly validated external `https://` URL.
 */
export function docImageDisplaySrc(
  artifactId: string | undefined,
  imageId: string | null | undefined,
  rawSrc: string | null | undefined,
): string | null {
  if (imageId) return docImageRoute(artifactId, imageId);
  return isAllowedExternalImageUrl(rawSrc) ? rawSrc : null;
}

function DocImageView({
  node,
  selected,
  editor,
  updateAttributes,
  deleteNode,
  getPos,
}: NodeViewProps) {
  const {
    alt,
    caption,
    width,
    imageId,
    src: rawSrc,
  } = node.attrs as {
    alt: string | null;
    caption: string | null;
    width: DocImageWidth;
    imageId: string | null;
    src: string | null;
  };

  const opts = pasteDropOptions(editor);
  const controlsOn = opts?.enabledRef.current === true;
  const canComment = controlsOn && opts?.canCommentRef?.current === true;
  const src = docImageDisplaySrc(opts?.artifactId, imageId, rawSrc);
  const isExternal = !imageId && src !== null;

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

  const customWidthPx = parseDocImageWidthPx(width);
  const widthClass =
    customWidthPx !== null
      ? "oa-doc-img-custom"
      : width === "wide"
        ? "oa-doc-img-wide"
        : width === "full"
          ? "oa-doc-img-full"
          : "oa-doc-img-fit";

  const directEditing = opts?.directEditingRef?.current !== false;
  const editable = editor.isEditable && directEditing;
  // Suggesting mode (#4400 S3): delete and caption become tracked suggestions.
  const suggestState = opts?.getSuggestingState?.();
  const suggesting = editor.isEditable && suggestState?.mode === "suggesting";
  const sug = node.attrs as {
    suggestionType: "insert" | "delete" | "caption" | null;
    suggestionId: string | null;
    authorId: string | null;
    authorName: string;
    pendingCaption: string | null;
  };
  const sugOwn = Boolean(
    suggestState && sug.authorId === suggestState.author.authorId,
  );
  // An image others have a suggestion on is theirs to resolve; your own
  // pending insert or caption stays yours to change.
  const canSuggestImage =
    controlsOn &&
    suggesting &&
    (sug.suggestionType === null ||
      (sugOwn &&
        (sug.suggestionType === "insert" || sug.suggestionType === "caption")));
  // Flag off: no new UI, so a leftover suggestion shows no badge or diff.
  const viewSug = controlsOn ? sug.suggestionType : null;
  const [capDraft, setCapDraft] = useState<string | null>(null);
  const suggestDelete = () => {
    const pos = getPos();
    if (suggestState && pos !== undefined) {
      suggestDeleteImage(editor.view, pos, suggestState.author);
    }
  };
  const commitCaption = () => {
    const draft = capDraft;
    setCapDraft(null);
    const pos = getPos();
    if (draft !== null && suggestState && pos !== undefined) {
      suggestImageCaption(
        editor.view,
        pos,
        cleanImageText(draft) ?? "",
        suggestState.author,
      );
    }
  };

  const handleRemove = () => {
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
    const line = docImageSource(alt, imageId, rawSrc);
    if (!line) return;
    const quote = quoteLines(line);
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
    setDragPx(
      Math.min(MAX_DOC_IMAGE_WIDTH_PX, Math.max(MIN_DOC_IMAGE_WIDTH_PX, next)),
    );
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
    const grow = e.key === "ArrowRight";
    const presetIdx = PRESETS.indexOf(width as (typeof PRESETS)[number]);
    if (presetIdx >= 0) {
      const to = PRESETS[Math.min(2, Math.max(0, presetIdx + (grow ? 1 : -1)))];
      if (to) setWidth(to);
      return;
    }
    const currentPx = customWidthPx ?? boxRef.current?.offsetWidth;
    if (!currentPx) {
      setWidth("fit");
      return;
    }
    const column =
      boxRef.current?.closest<HTMLElement>(".oa-doc-prose")?.clientWidth ||
      boxRef.current?.parentElement?.parentElement?.clientWidth ||
      currentPx;
    const nextPx = Math.min(
      MAX_DOC_IMAGE_WIDTH_PX,
      Math.max(MIN_DOC_IMAGE_WIDTH_PX, currentPx + (grow ? 20 : -20)),
    );
    setWidth(snapDocImageWidth(nextPx, column));
  };

  const canEditImage = controlsOn && editable;
  const showToolbar =
    selected && Boolean(src) && (canEditImage || canComment || canSuggestImage);
  const tb = (label: string, extra = "") => ({
    type: "button" as const,
    className: `oa-doc-img-tb-btn ${extra}`.trim(),
    "aria-label": label,
    onMouseDown: (e: MouseEvent) => e.preventDefault(),
  });

  return (
    <NodeViewWrapper
      className={`oa-doc-img ${widthClass} ${selected ? "oa-doc-img-selected" : ""}${viewSug === "insert" || viewSug === "delete" ? ` oa-doc-img-sug-${viewSug}` : ""}`}
      data-doc-image=""
      data-dragging={dragPx !== null ? "" : undefined}
      data-width={width}
      data-suggestion-id={viewSug ? sug.suggestionId : undefined}
      data-author-id={viewSug ? sug.authorId : undefined}
      style={
        dragPx !== null
          ? { width: dragPx, transition: "none" }
          : customWidthPx !== null
            ? { width: customWidthPx, maxWidth: "100%" }
            : undefined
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
            {canComment && (imageId || isExternal) && (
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
            {canSuggestImage && sug.suggestionType !== "caption" && (
              <>
                <span className="oa-doc-img-tb-sep" aria-hidden="true" />
                <button
                  {...tb(
                    sug.suggestionType === "insert"
                      ? "Withdraw image suggestion"
                      : "Suggest delete",
                    "is-danger",
                  )}
                  onClick={suggestDelete}
                >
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
        {(viewSug === "insert" || viewSug === "delete") && (
          <span
            className={`oa-doc-img-sug-badge ${viewSug === "delete" ? "is-del" : ""}`}
            contentEditable={false}
          >
            {viewSug === "insert" ? "+ Suggested insert" : "- Suggested delete"}
            {sug.authorName ? ` · ${sug.authorName}` : ""}
          </span>
        )}
        {src && (
          <img
            src={src}
            alt={alt ?? ""}
            referrerPolicy={isExternal ? "no-referrer" : undefined}
            draggable={false}
          />
        )}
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

      {canSuggestImage && selected ? (
        <input
          type="text"
          className="oa-doc-img-caption-input"
          aria-label="Suggest a caption"
          placeholder="Suggest a caption…"
          maxLength={500}
          value={
            capDraft ??
            (sug.suggestionType === "caption"
              ? (sug.pendingCaption ?? "")
              : (caption ?? ""))
          }
          onChange={(e) => setCapDraft(e.target.value)}
          onBlur={commitCaption}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitCaption();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setCapDraft(null);
            }
          }}
        />
      ) : viewSug === "caption" ? (
        <figcaption className="oa-doc-img-caption">
          {caption && <del className="oa-sug-del">{caption}</del>}
          {caption && sug.pendingCaption ? " " : null}
          {sug.pendingCaption && (
            <ins className="oa-sug-ins">{sug.pendingCaption}</ins>
          )}
        </figcaption>
      ) : canEditImage && selected ? (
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
