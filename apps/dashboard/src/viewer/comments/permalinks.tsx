import { commentHref } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useRouter } from "@tanstack/react-router";
import { Link } from "lucide-react";
import { type ReactNode, useContext, useRef, useState } from "react";
import { isSending } from "../../api/comments";
import { toast } from "../../layout/toast";
import { NavigateInTray } from "../EmbeddedViewer";
import { exactDate, versionDate } from "../versionDate";
import type { CommentsApi } from "./useComments";
import "./permalinks.css";

export function commentLink(api: CommentsApi, thread: string, comment: string) {
  // An optimistic ID is local to this tab until the server confirms the post.
  if (!api.permalinkPath || isSending(thread) || isSending(comment)) return;
  return {
    href: commentHref(api.permalinkPath, thread, comment),
    thread,
    comment,
    reveal: api.reveal,
  };
}

export type CommentLink = ReturnType<typeof commentLink>;

export function CommentTime({
  link,
  at,
  edited,
  className,
}: {
  link: CommentLink;
  at: string;
  edited?: boolean;
  className?: string;
}) {
  const label = versionDate(at) + (edited ? " · edited" : "");
  const title = exactDate(at);
  return link ? (
    <TimestampLink link={link} className={className} title={title}>
      {label}
    </TimestampLink>
  ) : (
    <span className={className} title={title}>
      {label}
    </span>
  );
}

// Keep native open-in-new-tab and Copy Link Address. An ordinary click stays
// in this viewer so drafts, the current version and the open shelf survive.
function TimestampLink({
  link: { href, thread, comment, reveal },
  children,
  className,
  title,
}: {
  link: NonNullable<CommentLink>;
  children: ReactNode;
  className?: string;
  title: string;
}) {
  const router = useRouter();
  const navigateInTray = useContext(NavigateInTray);
  return (
    <a
      href={href}
      className={className}
      data-comment-permalink=""
      title={title}
      onClick={(event) => {
        if (
          event.button ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        const search = router.latestLocation.search as Record<string, unknown>;
        if (
          String(search.thread) === thread &&
          String(search.comment) === comment
        ) {
          reveal(thread, comment);
          return;
        }
        if (navigateInTray) return navigateInTray({ thread, comment });
        void router.navigate({
          to: ".",
          search: { ...search, thread, comment } as never,
          resetScroll: false,
        });
      }}
    >
      {children}
    </a>
  );
}

/** Same inline overflow controls in standalone and suggestion discussions. */
export function useCommentMenu(link: CommentLink) {
  const [open, setOpen] = useState(false);
  const actions = useRef<HTMLButtonElement>(null);
  const close = () => setOpen(false);
  const trigger = (
    <Button
      size="icon-sm"
      variant="ghost"
      ref={actions}
      aria-label="Comment actions"
      aria-expanded={open}
      onClick={() => setOpen((prev) => !prev)}
    >
      •••
    </Button>
  );
  const copy = link && (
    <CopyCommentLink
      href={link.href}
      close={() => {
        close();
        actions.current?.focus({ preventScroll: true });
      }}
    />
  );
  return { open, trigger, copy, close };
}

function CopyCommentLink({ href, close }: { href: string; close: () => void }) {
  return (
    <Button
      size="xs"
      variant="outline"
      onClick={async () => {
        close();
        try {
          await navigator.clipboard.writeText(location.origin + href);
          toast({ title: "Link copied", tone: "success" });
        } catch {
          toast({ title: "Couldn't copy link", tone: "danger" });
        }
      }}
    >
      <Link aria-hidden="true" size={14} className="size-3.5" />
      Copy link
    </Button>
  );
}
