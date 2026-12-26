// #2508 slice A2: a posted comment's pictures (56px square thumbnails in one
// row, the space held while loading, "no longer available" when gone) and
// the full-size view over the page with "Open original".
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@oa/ui/shadcn";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { PICTURE_ROUTES, picturesOf } from "../../../api/commentPictures";
import { TXT } from "../../ui";
import { PICTURE_WORDS } from "./words";

type Who = { name: string; when: string };

/** One thumbnail: the box is held while it loads; a dashed box if it's gone. */
function Thumb({
  src,
  label,
  onOpen,
  onGone,
  size = "size-14",
  shape = "rounded-lg border-border",
  corner,
}: {
  src: string;
  label: string;
  onOpen: () => void;
  onGone: () => void;
  size?: string;
  /** Radius and border colour; an option's picture is 6px with the divider. */
  shape?: string;
  /** A mark in the bottom-right corner (an option's ⤢). */
  corner?: ReactNode;
}) {
  const [state, setState] = useState<"loading" | "ok" | "gone">("loading");
  if (state === "gone")
    return (
      <span
        data-picture="gone"
        className={`block ${size} flex-none ${shape} border border-dashed bg-muted`}
      />
    );
  return (
    <button
      type="button"
      aria-label={label}
      data-picture={state}
      onClick={onOpen}
      className={`relative block ${size} flex-none cursor-zoom-in overflow-hidden ${shape} border bg-muted p-0`}
    >
      <img
        src={src}
        alt=""
        loading="lazy"
        className={`size-full object-cover ${state === "loading" ? "opacity-0" : ""}`}
        onLoad={() => setState("ok")}
        onError={() => {
          setState("gone");
          onGone();
        }}
      />
      {corner}
    </button>
  );
}

/** Reusable 56px thumbnail row + Lightbox for sent messages (#2508, #6022). */
export function PictureThumbs({
  pics,
  who,
  testAttr = "data-library-pictures",
}: {
  pics: { id: string; src: string; alt?: string }[];
  who: Who;
  testAttr?: "data-comment-pictures" | "data-library-pictures";
}) {
  const [open, setOpen] = useState<number | null>(null);
  const [gone, setGone] = useState(false);
  if (pics.length === 0) return null;
  const alts = pics.flatMap((p) => (p.alt ? [p.alt] : []));
  const marker =
    testAttr === "data-comment-pictures"
      ? { "data-comment-pictures": "" }
      : { "data-library-pictures": "" };
  return (
    <div className="flex flex-col gap-1" {...marker}>
      <div className="flex flex-wrap gap-1.5">
        {pics.map((p, i) => (
          <Thumb
            key={p.id}
            src={p.src}
            label={p.alt || PICTURE_WORDS.open(i + 1, pics.length)}
            onOpen={() => setOpen(i)}
            onGone={() => setGone(true)}
          />
        ))}
      </div>
      {gone && (
        <span className={`${TXT} text-muted-foreground`}>
          {PICTURE_WORDS.gone}
        </span>
      )}
      {alts.length > 0 && (
        <p className={`m-0 ${TXT} text-muted-foreground`}>{alts.join(" ")}</p>
      )}
      {open !== null && (
        <Lightbox
          pics={pics}
          at={open}
          who={who}
          onAt={setOpen}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}

/** Under a posted comment's text: its pictures, and an agent's description. */
export function CommentPictures({
  artifactId,
  c,
  who,
}: {
  artifactId: string;
  c: object;
  who: Who;
}) {
  const pics = picturesOf(c).map((p) => ({
    ...p,
    src: PICTURE_ROUTES.view(artifactId, p.id),
  }));
  return (
    <PictureThumbs pics={pics} who={who} testAttr="data-comment-pictures" />
  );
}

export function OptionPicture({
  artifactId,
  pictureId,
  description,
  who,
}: {
  artifactId: string;
  pictureId: string;
  description: string;
  who: Who;
}) {
  const src = PICTURE_ROUTES.view(artifactId, pictureId);
  const [open, setOpen] = useState(false);
  const [gone, setGone] = useState(false);
  return (
    <>
      {gone ? (
        <span
          data-picture="gone"
          className="grid aspect-[4/3] w-[92px] flex-none place-items-center rounded-md border border-dashed border-border bg-muted text-center text-[11px] text-muted-foreground"
        >
          Picture not available
        </span>
      ) : (
        <Thumb
          src={src}
          label={`Enlarge picture: ${description}`}
          size="z-10 aspect-[4/3] w-[92px]"
          shape="rounded-md border-[var(--oa-divider)]"
          corner={
            <span
              aria-hidden="true"
              data-picture-enlarge=""
              className="absolute right-[3px] bottom-[3px] grid size-[18px] place-items-center rounded-[5px] bg-[rgba(15,18,24,.72)] text-[11px] leading-none text-white not-italic dark:bg-[rgba(0,0,0,.78)]"
            >
              ⤢
            </span>
          }
          onOpen={() => setOpen(true)}
          onGone={() => setGone(true)}
        />
      )}
      {open && (
        <Lightbox
          pics={[{ src, alt: description }]}
          at={0}
          who={who}
          onAt={() => {}}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** Full size over the page. Arrow keys move through this comment's pictures. */
export function Lightbox({
  pics,
  at,
  who,
  onAt,
  onClose,
}: {
  pics: { src: string; alt?: string }[];
  at: number;
  who: Who;
  onAt: (i: number) => void;
  onClose: () => void;
}) {
  const p = pics[at];
  if (!p) return null;
  const n = pics.length;
  const go = (d: number) => onAt((at + d + n) % n);
  const head = `${who.name} · ${who.when}${n > 1 ? ` · ${at + 1} of ${n}` : ""}`;
  const btn =
    "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-white/40 bg-transparent px-2.5 text-[length:var(--oa-text-sm)] text-white no-underline hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-white";
  const nav =
    "grid size-9 flex-none cursor-pointer place-items-center rounded-full border border-white/40 bg-transparent p-0 text-white hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-white";
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        data-lightbox=""
        className="top-0 left-0 flex h-dvh w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none border-0 bg-black p-0 text-white shadow-none sm:max-w-none"
        onKeyDown={(e) => {
          if (n < 2) return;
          if (e.key === "ArrowRight") go(1);
          if (e.key === "ArrowLeft") go(-1);
        }}
      >
        <div className="flex flex-wrap items-center gap-2.5 px-3.5 py-2.5">
          <DialogTitle className={`m-0 min-w-0 truncate font-normal ${TXT}`}>
            {head}
          </DialogTitle>
          <span className="ml-auto flex gap-2">
            <a className={btn} href={p.src} target="_blank" rel="noopener">
              {PICTURE_WORDS.openOriginal}
            </a>
            <DialogClose className={btn}>
              {PICTURE_WORDS.close}
              <X className="size-3.5" aria-hidden="true" />
            </DialogClose>
          </span>
        </div>
        {/* A click on the space around the picture closes, as a click outside. */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer shortcut; Esc and Close are the keyboard ways out. */}
        <div
          className="flex min-h-0 flex-1 items-center justify-center gap-3 px-3.5 py-1.5 max-[601px]:px-0"
          onClick={(e) => e.target === e.currentTarget && onClose()}
          role="presentation"
        >
          {n > 1 && (
            <button
              type="button"
              aria-label={PICTURE_WORDS.previous}
              className={`${nav} max-[601px]:hidden`}
              onClick={() => go(-1)}
            >
              <ChevronLeft className="size-4" aria-hidden="true" />
            </button>
          )}
          <img
            key={p.src}
            src={p.src}
            alt={p.alt || PICTURE_WORDS.open(at + 1, n)}
            className="h-full min-h-0 w-full min-w-0 flex-1 object-contain"
          />
          {n > 1 && (
            <button
              type="button"
              aria-label={PICTURE_WORDS.next}
              className={`${nav} max-[601px]:hidden`}
              onClick={() => go(1)}
            >
              <ChevronRight className="size-4" aria-hidden="true" />
            </button>
          )}
        </div>
        {/* On a phone the picture takes the full width; Previous and Next
            sit in this bar, beside the caption. */}
        <div className="flex items-center gap-3 px-3.5 pt-2.5 pb-3.5">
          {n > 1 && (
            <button
              type="button"
              aria-label={PICTURE_WORDS.previous}
              className={`${nav} min-[601px]:hidden`}
              onClick={() => go(-1)}
            >
              <ChevronLeft className="size-4" aria-hidden="true" />
            </button>
          )}
          <p
            className={`m-0 min-h-[1lh] min-w-0 flex-1 text-center text-white/85 [overflow-wrap:anywhere] ${TXT}`}
          >
            {p.alt ?? ""}
          </p>
          {n > 1 && (
            <button
              type="button"
              aria-label={PICTURE_WORDS.next}
              className={`${nav} min-[601px]:hidden`}
              onClick={() => go(1)}
            >
              <ChevronRight className="size-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
