// #3832: the chat composer as the mock's one-line bar (TUC `.inp`): a photo
// tile on the left, the field, a send tile on the right. Thumbnails, upload
// progress and notes stand above the bar; the bar is pinned to the bottom of
// the chat column. Paste and drop still attach photos.
import type { ChatMessage } from "@oa/shared";
import type { UseMutationResult } from "@tanstack/react-query";
import { useLayoutEffect, useRef } from "react";
import { ApiClientError } from "../../../api/client";
import {
  AttachedThumbs,
  filesOf,
  hasFiles,
  PictureNotes,
  UploadStatus,
  usePictureDrawer,
} from "../pictures/drawer";
import "./chat.css";

export type ChatSendInput = {
  text: string;
  pictures: { pictureId: string }[];
  draftId: number;
};
export type ChatSend = UseMutationResult<ChatMessage, Error, ChatSendInput>;

const PICTURE_TYPES =
  "image/png,image/jpeg,image/gif,image/webp,image/heic,image/heif,.heic,.heif";
const FIELD_MAX_PX = 120;

/** A refused Send reads as what it means, never a bare "Not found" (#3825). */
const sayError = (e: Error) =>
  e instanceof ApiClientError && e.status === 404
    ? "You can't message this page's agent."
    : e.message;

export function ChatComposer({
  artifactId,
  agent,
  say,
  text,
  setText,
  draftId,
  sending,
}: {
  artifactId: string;
  /** The answering agent's name, or null when nobody answers. */
  agent: string | null;
  say: ChatSend;
  /** The draft lives in the comments shell, so it survives a remount. */
  text: string;
  setText: (text: string) => void;
  draftId: number;
  /** The shell's in-flight mark: a remounted panel cannot send a draft twice. */
  sending: boolean;
}) {
  const drawer = usePictureDrawer(artifactId, "chat");
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const canSend =
    (text.trim() || drawer.refs.length > 0) &&
    drawer.ready &&
    !say.isPending &&
    !sending;

  // One line to start; grows with the text up to a few lines, then scrolls.
  // biome-ignore lint/correctness/useExhaustiveDependencies: text drives the height
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, FIELD_MAX_PX)}px`;
  }, [text]);

  const addFrom = (input: HTMLInputElement) => {
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (files.length) void drawer.add(files);
  };

  return (
    <form
      className="sticky bottom-0 mt-auto flex flex-col gap-2 bg-[var(--oa-bg)] pb-4"
      onPaste={(e) => {
        if (!say.isPending && hasFiles(e.clipboardData)) {
          e.preventDefault();
          void drawer.add(filesOf(e.clipboardData));
        }
      }}
      onDragOver={(e) => {
        if (hasFiles(e.dataTransfer)) e.preventDefault();
      }}
      onDrop={(e) => {
        if (hasFiles(e.dataTransfer)) {
          e.preventDefault();
          if (!say.isPending) void drawer.add(filesOf(e.dataTransfer));
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSend) return;
        say.mutate(
          { text, pictures: drawer.refs, draftId },
          {
            onSuccess: () => {
              for (const item of drawer.take())
                URL.revokeObjectURL(item.preview);
            },
          },
        );
      }}
    >
      {drawer.items.length > 0 && (
        <div className="att">
          <AttachedThumbs d={drawer} />
        </div>
      )}
      <UploadStatus d={drawer} />
      <PictureNotes d={drawer} needWords={false} />
      {say.error && (
        <p role="alert" className="m-0 text-destructive">
          {sayError(say.error)}
        </p>
      )}
      <div className="inp">
        <button
          type="button"
          className="ico cursor-pointer border-0 p-0 text-inherit disabled:cursor-default disabled:opacity-50"
          aria-label="Add a photo"
          disabled={say.isPending}
          onClick={() => {
            const touch = window.matchMedia?.("(pointer: coarse)").matches;
            (touch ? camera : picker).current?.click();
          }}
        >
          📷
        </button>
        <textarea
          ref={field}
          rows={1}
          aria-label="Message"
          value={text}
          placeholder={agent ? `Message ${agent}…` : "Write a message…"}
          disabled={say.isPending}
          className="max-h-[120px] text-[var(--oa-chat-fg)] placeholder:text-[var(--oa-chat-mut)]"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <button
          type="submit"
          className="ico cursor-pointer border-0 p-0 text-inherit disabled:cursor-default"
          aria-label="Send"
          disabled={!canSend}
        >
          ➤
        </button>
        <input
          ref={picker}
          type="file"
          accept={PICTURE_TYPES}
          multiple
          hidden
          data-attach-input=""
          onChange={(e) => addFrom(e.currentTarget)}
        />
        <input
          ref={camera}
          hidden
          type="file"
          accept="image/*"
          capture="environment"
          onChange={(e) => addFrom(e.currentTarget)}
        />
      </div>
    </form>
  );
}
