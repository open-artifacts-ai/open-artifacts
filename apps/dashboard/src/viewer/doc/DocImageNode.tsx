import { type Editor, Extension, mergeAttributes, Node } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import {
  type NodeViewProps,
  NodeViewWrapper,
  ReactNodeViewRenderer,
} from "@tiptap/react";
import { Loader2 } from "lucide-react";

export type DocImageWidth = "fit" | "wide" | "full";

const ALLOWED_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
];

export function insertDocImage(
  editor: Editor,
  file: File,
  artifactId: string,
): void {
  if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
    editor
      .chain()
      .focus()
      .insertContent({
        type: "docImage",
        attrs: { error: "Only PNG, JPEG, WebP and GIF images are allowed" },
      })
      .run();
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    editor
      .chain()
      .focus()
      .insertContent({
        type: "docImage",
        attrs: { error: "Image must be under 10 MB" },
      })
      .run();
    return;
  }

  const tempUrl = URL.createObjectURL(file);
  editor
    .chain()
    .focus()
    .insertContent({
      type: "docImage",
      attrs: { src: tempUrl, uploading: true },
    })
    .run();

  const form = new FormData();
  form.append("file", file);
  fetch(`/api/v1/artifacts/${artifactId}/doc/images`, {
    method: "POST",
    body: form,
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
      const src = `/api/v1/artifacts/${artifactId}/doc/images/${imageId}`;
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "docImage" && node.attrs.src === tempUrl) {
          editor.view.dispatch(
            editor.state.tr.setNodeMarkup(pos, undefined, {
              ...node.attrs,
              src,
              imageId,
              uploading: false,
            }),
          );
        }
      });
      URL.revokeObjectURL(tempUrl);
    })
    .catch((err: Error) => {
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "docImage" && node.attrs.src === tempUrl) {
          editor.view.dispatch(
            editor.state.tr.setNodeMarkup(pos, undefined, {
              ...node.attrs,
              src: null,
              uploading: false,
              error: err.message,
            }),
          );
        }
      });
      URL.revokeObjectURL(tempUrl);
    });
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
      uploading: { default: false, rendered: false },
      error: { default: null, rendered: false },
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
    return [
      new Plugin({
        key: docImagePasteKey,
        props: {
          handlePaste(_view, event) {
            if (!opts.enabledRef.current) return false;
            const files = Array.from(event.clipboardData?.files ?? []);
            const img = files.find((f) => f.type.startsWith("image/"));
            if (!img) return false;
            insertDocImage(editor, img, opts.artifactId);
            return true;
          },
          handleDrop(_view, event) {
            if (!opts.enabledRef.current) return false;
            const files = Array.from(
              (event as DragEvent).dataTransfer?.files ?? [],
            );
            const img = files.find((f) => f.type.startsWith("image/"));
            if (!img) return false;
            insertDocImage(editor, img, opts.artifactId);
            return true;
          },
        },
      }),
    ];
  },
});

function DocImageView({ node, selected }: NodeViewProps) {
  const { src, alt, caption, width, uploading, error } = node.attrs;

  const widthClass =
    width === "wide"
      ? "oa-doc-img-wide"
      : width === "full"
        ? "oa-doc-img-full"
        : "oa-doc-img-fit";

  return (
    <NodeViewWrapper
      className={`oa-doc-img ${widthClass} ${selected ? "oa-doc-img-selected" : ""}`}
      data-doc-image=""
    >
      {uploading ? (
        <div className="oa-doc-img-uploading">
          <Loader2 className="size-5 animate-spin" />
          <span>Uploading…</span>
        </div>
      ) : error ? (
        <div className="oa-doc-img-error">
          <span>{error}</span>
        </div>
      ) : (
        <>
          {src && <img src={src} alt={alt ?? ""} draggable={false} />}
          {caption && (
            <figcaption className="oa-doc-img-caption">{caption}</figcaption>
          )}
        </>
      )}
    </NodeViewWrapper>
  );
}
