import { ChatMessageSchema, R } from "@oa/shared";
import { Button, Textarea } from "@oa/ui/shadcn";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ApiClientError, api } from "../../api/client";
import { ChatReadOnly } from "./chat/ChatReadOnly";
import {
  AttachButton,
  AttachedThumbs,
  filesOf,
  hasFiles,
  PictureNotes,
  UploadStatus,
  usePictureDrawer,
} from "./pictures/drawer";
import "./chat/chat.css";
import { AgentPicker } from "./chat/AgentPicker";
import { ChatUnread } from "./chat/ChatUnread";
import { chatKey, useChat } from "./useChat";
import type { CommentsApi } from "./useComments";

/** A refused Send reads as what it means, never a bare "Not found" (#3825). */
const sayError = (e: Error) =>
  e instanceof ApiClientError && e.status === 404
    ? "You can't message this page's agent."
    : e.message;

export function ChatPanel({ comments }: { comments: CommentsApi }) {
  const id = comments.artifactId;
  const chat = useChat(id, "open");
  const qc = useQueryClient();
  const text = comments.chatText;
  const setText = comments.setChatText;
  const [picking, setPicking] = useState(false);
  const drawer = usePictureDrawer(id, "chat");
  const camera = useRef<HTMLInputElement>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: chatKey(id) });
  const say = useMutation({
    mutationFn: ({ words }: { words: string; draftId: number }) =>
      api.send(
        "POST",
        R.chat(id),
        {
          text: words,
          ...(drawer.refs.length ? { pictures: drawer.refs } : {}),
        },
        ChatMessageSchema,
      ),
    // The shell holds the in-flight mark, so a remounted panel cannot send the same draft twice.
    onMutate: ({ draftId }) => comments.markChatSending(draftId, true),
    onError: (_error, { draftId }) => comments.markChatSending(draftId, false),
    onSuccess: (_message, { draftId }) => {
      for (const item of drawer.take()) URL.revokeObjectURL(item.preview);
      // Only the draft that was sent: words typed since (even the same ones) stay.
      comments.clearChatDraft(draftId);
      return refresh();
    },
  });
  const canSend =
    (text.trim() || drawer.refs.length > 0) &&
    drawer.ready &&
    !say.isPending &&
    !comments.chatSending;
  const conversation = chat.data;
  if (!conversation || chat.error)
    return <p role="status">{chat.error?.message ?? "Loading chat…"}</p>;
  const messages = new Map(conversation.messages.map((m) => [m.id, m]));
  return (
    <div
      id="oa-panel-chat"
      role="tabpanel"
      aria-label="Chat"
      className="oa-chat flex min-w-0 flex-col gap-4 text-sm"
    >
      {!conversation.answering && (
        <div className="flex flex-col items-start gap-2">
          <p>No agent is answering.</p>
          {comments.chatOwner &&
            !comments.capped &&
            (picking ? (
              <AgentPicker
                id={id}
                onSaved={() => {
                  setPicking(false);
                  void refresh();
                }}
              />
            ) : (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setPicking(true)}
              >
                Pick an agent
              </Button>
            ))}
        </div>
      )}
      <div role="log" aria-label="Messages" className="flex flex-col gap-3">
        {conversation.messages.map((m) => (
          <article key={m.id} className="min-w-0 [overflow-wrap:anywhere]">
            <strong>
              {m.author.kind === "page"
                ? `Page, for ${comments.chatOwnerName}`
                : m.author.name}
            </strong>
            {m.inReplyTo && messages.get(m.inReplyTo)?.text && (
              <blockquote className="border-l-2 pl-2 text-muted-foreground">
                {messages.get(m.inReplyTo)?.text}
              </blockquote>
            )}
            {m.inReplyTo &&
              messages.get(m.inReplyTo)?.pictures?.map((p, index) => (
                <a
                  className="block underline"
                  key={p.id}
                  href={R.chatPicture(id, p.id)}
                >
                  View referenced photo {index + 1}
                </a>
              ))}
            {m.pictures?.map((p, index) => (
              <a key={p.id} href={R.chatPicture(id, p.id)}>
                <img
                  className="max-h-40 max-w-full rounded"
                  src={R.chatPicture(id, p.id)}
                  alt={p.alt ?? `Photo ${index + 1}`}
                />
              </a>
            ))}
            <p className="whitespace-pre-wrap">
              {m.text || (m.done ? "Handled without a reply." : "")}
            </p>
            {m.suggestedByPage && <small>suggested by the page</small>}
          </article>
        ))}
      </div>
      <ChatUnread
        chat={conversation}
        id={id}
        owner={Boolean(comments.chatOwner) && !comments.capped}
        onSaved={refresh}
      />
      {!comments.guest && !comments.outsider && !comments.chatCanWrite && (
        <ChatReadOnly />
      )}
      {comments.chatCanWrite && (
        <form
          className="flex flex-col items-start gap-2"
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
            if (canSend)
              say.mutate({ words: text, draftId: comments.chatDraftId });
          }}
        >
          <Textarea
            aria-label="Message"
            value={text}
            placeholder={
              conversation.answering
                ? `Say something to ${conversation.agent}.`
                : "Write a message…"
            }
            disabled={say.isPending}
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
          <fieldset
            disabled={say.isPending}
            className="flex items-center gap-2"
          >
            <AttachButton d={drawer} />
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => camera.current?.click()}
            >
              Take photo
            </Button>
            <input
              ref={camera}
              hidden
              type="file"
              accept="image/*"
              capture="environment"
              onChange={(e) => {
                const files = Array.from(e.currentTarget.files ?? []);
                e.currentTarget.value = "";
                void drawer.add(files);
              }}
            />
          </fieldset>
          <AttachedThumbs d={drawer} />
          <UploadStatus d={drawer} />
          <PictureNotes d={drawer} needWords={false} />
          <Button size="sm" disabled={!canSend}>
            Send
          </Button>
          {say.error && <p role="alert">{sayError(say.error)}</p>}
        </form>
      )}
    </div>
  );
}
