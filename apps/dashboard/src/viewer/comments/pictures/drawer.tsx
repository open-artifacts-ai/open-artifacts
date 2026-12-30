// #2508 slice A2: attaching pictures in the comment box (button, paste or
// drop), up to 4, with 56px thumbnails, remove, progress and errors. Words are
// OA Product's and OA Design's (screens v7, tab 1 and "Attaching"), word for
// word. #3007: a picked picture is downscaled in the browser only when it is
// past the limits (see shrink.ts); metadata is the server's job either way.
import type { CommentPictureReserve, CommentPictureReserved } from "@oa/shared";
import { TriangleAlert, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  PICTURE_BYTES_MAX,
  PICTURES_MAX,
  type PictureRef,
  putBytes,
  requestUpload,
} from "../../../api/commentPictures";
import { decodePictureHeic } from "../../../upload/heic";
import { TXT } from "../../ui";
import { isHeic, isPictureType, sha256, shrink } from "./shrink";
import { Lightbox } from "./view";
import { PICTURE_WORDS } from "./words";

export type Attached = {
  key: string;
  name: string;
  preview: string;
  status: "uploading" | "done" | "failed";
  progress: number;
  pictureId?: string;
  file?: File;
  blob?: Blob;
  w?: number;
  h?: number;
};

let seq = 0;
const megabytes = (b: number) => Math.round(b / (1024 * 1024));

type AttachmentWords = {
  notPicture: string;
  tooMany: string;
  heic: string;
  tooBig: (name: string, mb: number) => string;
};

/** Shared picture attachment drawer state for comment and Library composers. */
export function usePictureAttachments(
  uploadRequest: (
    meta: CommentPictureReserve,
  ) => Promise<CommentPictureReserved>,
  words: AttachmentWords = PICTURE_WORDS,
  putHeaders?: Record<string, string>,
  maxPictures: number = PICTURES_MAX,
) {
  const [items, setItems] = useState<Attached[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const live = useRef(new Map<string, AbortController>());
  const activeKeys = useRef(new Set<string>());
  const itemsRef = useRef<Attached[]>([]);
  itemsRef.current = items;
  const mounted = useRef(true);
  const count = useRef(0);
  count.current = items.length;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const c of live.current.values()) c.abort();
      live.current.clear();
      activeKeys.current.clear();
      for (const x of itemsRef.current) URL.revokeObjectURL(x.preview);
    };
  }, []);
  const patch = useCallback(
    (key: string, p: Partial<Attached>) =>
      setItems((xs) => xs.map((x) => (x.key === key ? { ...x, ...p } : x))),
    [],
  );

  /** Takes a picture back out and says why. */
  const refuse = useCallback((key: string, note: string) => {
    activeKeys.current.delete(key);
    setItems((xs) => {
      const gone = xs.find((x) => x.key === key);
      if (gone) URL.revokeObjectURL(gone.preview);
      return xs.filter((x) => x.key !== key);
    });
    setNotes((n) => (n.includes(note) ? n : [...n, note]));
  }, []);

  const upload = useCallback(
    async (key: string, blob: Blob, name = "Picture") => {
      if (!mounted.current || !activeKeys.current.has(key)) return;
      const ctl = new AbortController();
      live.current.set(key, ctl);
      patch(key, { status: "uploading", progress: 0 });
      try {
        // The server reads w and h from the file itself.
        const hash = await sha256(blob);
        if (
          !mounted.current ||
          !activeKeys.current.has(key) ||
          ctl.signal.aborted
        )
          return;
        const meta = {
          type: blob.type,
          bytes: blob.size,
          sha256: hash,
        };
        const up = await uploadRequest(meta);
        if (
          !mounted.current ||
          !activeKeys.current.has(key) ||
          ctl.signal.aborted
        )
          return;
        await putBytes(
          up.url,
          blob,
          (p) => {
            if (mounted.current && activeKeys.current.has(key)) {
              patch(key, { progress: p });
            }
          },
          ctl.signal,
          putHeaders,
        );
        if (!mounted.current || !activeKeys.current.has(key)) return;
        patch(key, { status: "done", progress: 1, pictureId: up.pictureId });
      } catch (e) {
        if (
          !mounted.current ||
          !activeKeys.current.has(key) ||
          (e as { name?: string }).name === "AbortError"
        )
          return;
        // too_large (10 MB, or "dimensions"): the same words as the size check.
        const err = e as {
          code?: string;
          details?: { reason?: string };
          reason?: string;
        };
        if (err.code === "too_large") {
          refuse(key, words.tooBig(name, megabytes(blob.size)));
          return;
        }
        // The server's own refusal of a kind (HEIC, or not a picture).
        if (err.code === "unsupported_format") {
          const heic = (err.reason ?? err.details?.reason) === "heic";
          refuse(key, heic ? words.heic : words.notPicture);
          return;
        }
        patch(key, { status: "failed" });
      } finally {
        live.current.delete(key);
      }
    },
    [uploadRequest, patch, refuse, words, putHeaders],
  );

  const processAndUpload = useCallback(
    async (key: string, f: File, initialPreview: string) => {
      let s: Awaited<ReturnType<typeof shrink>>;
      try {
        let file = f;
        if (isHeic(f)) {
          const jpeg = await decodePictureHeic(f);
          if (!mounted.current || !activeKeys.current.has(key)) return;
          if (!jpeg) {
            refuse(key, words.heic);
            return;
          }
          file = jpeg;
          const nextPreview = URL.createObjectURL(file);
          URL.revokeObjectURL(initialPreview);
          patch(key, { preview: nextPreview });
        }
        s = await shrink(file);
        if (!mounted.current || !activeKeys.current.has(key)) return;
      } catch {
        if (!mounted.current || !activeKeys.current.has(key)) return;
        refuse(key, words.notPicture);
        return;
      }
      if (s.blob.size > PICTURE_BYTES_MAX) {
        refuse(key, words.tooBig(f.name || "Picture", megabytes(s.blob.size)));
        return;
      }
      patch(key, { blob: s.blob, w: s.w, h: s.h });
      await upload(key, s.blob, f.name || "Picture");
    },
    [patch, refuse, upload, words],
  );

  const add = useCallback(
    async (files: Iterable<File>) => {
      const next: string[] = [];
      const unsupported = words.notPicture;
      const tooMany = words.tooMany;
      let room = maxPictures - count.current;
      for (const f of files) {
        // OA Product: never ignored silently.
        if (!isPictureType(f.type) && !isHeic(f)) {
          if (!next.includes(unsupported)) next.push(unsupported);
          continue;
        }
        if (room <= 0) {
          if (!next.includes(tooMany)) next.push(tooMany);
          continue;
        }
        room--;
        const key = `p${++seq}`;
        // Shown at once from the file; replaced by the downscaled copy when
        // the picture is past the limits (#3007).
        const preview = URL.createObjectURL(f);
        activeKeys.current.add(key);
        count.current++;
        setItems((xs) => [
          ...xs,
          {
            key,
            name: f.name,
            preview,
            status: "uploading",
            progress: 0,
            file: f,
          },
        ]);
        void processAndUpload(key, f, preview);
      }
      setNotes(next);
    },
    [processAndUpload, words, maxPictures],
  );

  const remove = (key: string) => {
    activeKeys.current.delete(key);
    live.current.get(key)?.abort();
    setItems((xs) => {
      const gone = xs.find((x) => x.key === key);
      if (gone) URL.revokeObjectURL(gone.preview);
      return xs.filter((x) => x.key !== key);
    });
    setNotes([]);
  };
  const retry = () => {
    for (const x of items) {
      if (x.status !== "failed") continue;
      if (x.blob) void upload(x.key, x.blob, x.name);
      else if (x.file) void processAndUpload(x.key, x.file, x.preview);
    }
  };
  /** After a post: the box starts empty. Returns what was attached, to restore on failure. */
  const take = () => {
    const was = items;
    for (const x of was) activeKeys.current.delete(x.key);
    setItems([]);
    setNotes([]);
    return was;
  };
  const restore = (was: Attached[]) => {
    for (const x of was) activeKeys.current.add(x.key);
    setItems(was);
  };
  const clear = useCallback(() => {
    for (const ac of live.current.values()) ac.abort();
    live.current.clear();
    activeKeys.current.clear();
    setItems((xs) => {
      for (const x of xs) URL.revokeObjectURL(x.preview);
      return [];
    });
    setNotes([]);
  }, []);
  const uploading = items.filter((x) => x.status === "uploading").length;
  const failed = items.filter((x) => x.status === "failed").length;
  const refs: PictureRef[] = items.flatMap((x) =>
    x.status === "done" && x.pictureId ? [{ pictureId: x.pictureId }] : [],
  );
  return {
    items,
    notes,
    add,
    remove,
    retry,
    take,
    restore,
    clear,
    uploading,
    failed,
    refs,
    /** Everything in and nothing pending: the comment can carry them. */
    ready: uploading === 0 && failed === 0,
  };
}

/** The comment box's pictures: what is attached, and the notes to show. */
export function usePictureDrawer(artifactId: string) {
  const uploadReq = useCallback(
    (meta: CommentPictureReserve) => requestUpload(artifactId, meta),
    [artifactId],
  );
  return usePictureAttachments(uploadReq, PICTURE_WORDS);
}
export type PictureDrawer = ReturnType<typeof usePictureAttachments>;

/** The files in a paste or a drop (the drawer refuses what isn't a picture). */
export const filesOf = (dt: DataTransfer | null): File[] =>
  dt ? [...dt.files] : [];
export const hasFiles = (dt: DataTransfer | null) =>
  !!dt && [...dt.types].includes("Files");

type DrawerProps = {
  d: PictureDrawer;
  disabled?: boolean;
};
/** Track the selected file by key: another upload can be refused during preview. */
export function AttachedThumbs({ d, disabled }: DrawerProps) {
  const [open, setOpen] = useState<string | null>(null);
  if (d.items.length === 0) return null;
  const at = d.items.findIndex((x) => x.key === open);
  return (
    <>
      <ul className="m-0 flex list-none flex-wrap gap-2 p-0" data-attached="">
        {d.items.map((x, i) => (
          <li
            key={x.key}
            data-attached-picture={x.status}
            className={`relative size-14 flex-none overflow-hidden rounded-lg border ${
              x.status === "failed"
                ? "border-destructive bg-[var(--oa-danger-soft,transparent)]"
                : "border-border"
            }`}
          >
            <button
              type="button"
              className="block size-full cursor-zoom-in border-0 bg-transparent p-0 focus-visible:-outline-offset-2"
              onClick={() => setOpen(x.key)}
            >
              <img
                src={x.preview}
                alt={PICTURE_WORDS.open(i + 1, d.items.length)}
                className={`size-full object-cover ${x.status === "uploading" ? "opacity-70" : ""} ${x.status === "failed" ? "opacity-30" : ""}`}
              />
            </button>
            {x.status === "uploading" && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute bottom-0 left-0 h-1 bg-[var(--oa-accent)]"
                style={{
                  width: `${Math.round(Math.max(0.08, x.progress) * 100)}%`,
                }}
              />
            )}
            {x.status === "failed" && (
              // Design: an icon on the tile; the red line below has the words.
              <span className="pointer-events-none absolute inset-0 grid place-items-center text-destructive">
                <TriangleAlert className="size-5" aria-hidden="true" />
                <span className="sr-only">{PICTURE_WORDS.didntUpload}</span>
              </span>
            )}
            <button
              type="button"
              disabled={disabled}
              aria-label={PICTURE_WORDS.remove(x.name)}
              onClick={() => d.remove(x.key)}
              className="absolute top-0 right-0 grid size-6 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0"
            >
              <span className="grid size-[18px] place-items-center rounded-full bg-black/70 text-white">
                <X className="size-3" aria-hidden="true" />
              </span>
            </button>
          </li>
        ))}
      </ul>
      {at >= 0 && (
        <Lightbox
          pics={d.items.map((x) => ({ src: x.preview, alt: x.name }))}
          at={at}
          who={{ name: "Draft", when: "Attached pictures" }}
          onAt={(i) => setOpen(d.items[i]?.key ?? null)}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  );
}

/** The notes under the thumbnails: refusals, and a failed upload with Try again. */
export function PictureNotes({
  d,
  needWords,
  tooManyWord = PICTURE_WORDS.tooMany,
  maxNote,
  extraMutedNote,
}: DrawerProps & {
  needWords: boolean;
  tooManyWord?: string;
  maxNote?: string;
  extraMutedNote?: string;
}) {
  if (
    d.notes.length === 0 &&
    d.failed === 0 &&
    !needWords &&
    !maxNote &&
    !extraMutedNote
  )
    return null;
  return (
    <div className="flex flex-col gap-1.5" aria-live="polite">
      {d.notes.map((n) => (
        <p
          key={n}
          className={`m-0 rounded-md px-2.5 py-1.5 ${TXT} ${
            n === tooManyWord
              ? "bg-muted text-foreground"
              : "bg-[var(--oa-danger-soft)] text-destructive"
          }`}
          data-picture-note=""
        >
          {n}
        </p>
      ))}
      {maxNote && (
        <p
          className={`m-0 rounded-md bg-muted px-2.5 py-1.5 text-foreground ${TXT}`}
          data-picture-note=""
        >
          {maxNote}
        </p>
      )}
      {extraMutedNote && (
        <p
          className={`m-0 rounded-md bg-muted px-2.5 py-1.5 text-foreground ${TXT}`}
          data-picture-note=""
        >
          {extraMutedNote}
        </p>
      )}
      {d.failed > 0 && (
        <p
          className={`m-0 rounded-md bg-[var(--oa-danger-soft)] px-2.5 py-1.5 text-destructive ${TXT}`}
          data-picture-note=""
        >
          {PICTURE_WORDS.failed(d.failed)[0]}
          <button
            type="button"
            onClick={d.retry}
            className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-inherit underline"
          >
            {PICTURE_WORDS.tryAgain}
          </button>
          {PICTURE_WORDS.failed(d.failed)[1]}
        </p>
      )}
      {needWords && (
        <p
          className={`m-0 rounded-md bg-[var(--oa-warning-soft)] px-2.5 py-1.5 text-[var(--oa-warning)] ${TXT}`}
          data-picture-note=""
        >
          {PICTURE_WORDS.needWords}
        </p>
      )}
    </div>
  );
}

/** The picture button: opens the system chooser (photo library, camera or files on a phone). */
export function AttachButton({
  d,
  disabled,
  title = PICTURE_WORDS.add,
  ariaLabel = PICTURE_WORDS.add,
}: DrawerProps & { title?: string; ariaLabel?: string }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        aria-label={ariaLabel}
        title={title}
        data-attach-picture=""
        disabled={disabled}
        onClick={() => input.current?.click()}
        className="inline-grid size-[30px] flex-none cursor-pointer place-items-center rounded-lg border border-border bg-background p-0 text-muted-foreground hover:text-foreground max-[601px]:before:absolute max-[601px]:before:-inset-[7px] max-[601px]:relative"
      >
        <svg
          viewBox="0 0 24 24"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <circle cx="9" cy="10" r="1.6" />
          <path d="M4 18l5-5 4 4 3-3 4 4" />
        </svg>
      </button>
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp,image/heic,image/heif,.heic,.heif"
        multiple
        hidden
        data-attach-input=""
        onChange={(e) => {
          const files = [...(e.currentTarget.files ?? [])];
          e.currentTarget.value = "";
          if (files.length) void d.add(files);
        }}
      />
    </>
  );
}

/** "Uploading 1 of 2…" while pictures go up. */
export function UploadStatus({ d }: { d: PictureDrawer }) {
  if (d.uploading === 0) return null;
  return (
    <span className={`${TXT} text-muted-foreground`} role="status">
      {PICTURE_WORDS.uploading(d.uploading, d.items.length)}
    </span>
  );
}
