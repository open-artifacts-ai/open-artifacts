import { ChatMessageSchema, R } from "@oa/shared";
import { Button, Textarea } from "@oa/ui/shadcn";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ApiClientError, api } from "../../api/client";
import { useBusAgents, useBusRoles, usePatchArtifact } from "../../api/queries";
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
import { ChatStopped } from "./chat/ChatStopped";
import { chatKey, useChat } from "./useChat";
import type { CommentsApi } from "./useComments";

/** First entry per id, so one agent or role is never offered twice. */
function uniqueById<T extends { id: string }>(items: T[] | undefined): T[] {
  const seen = new Set<string>();
  return (items ?? []).filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

function AgentPicker({ id, onSaved }: { id: string; onSaved: () => void }) {
  const agents = useBusAgents();
  const roles = useBusRoles();
  const patch = usePatchArtifact(id);
  const [selected, setSelected] = useState("");
  const error = patch.error ?? agents.error ?? roles.error;
  return (
    <form
      className="flex flex-col items-start gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (selected && !patch.isPending)
          patch.mutate({ chatAgent: selected }, { onSuccess: onSaved });
      }}
    >
      <label className="flex w-full flex-col gap-1">
        Who answers this page?
        <select
          className="w-full rounded-md border bg-background p-2"
          value={selected}
          onChange={(event) => setSelected(event.target.value)}
        >
          <option value="">Choose an agent or role</option>
          <optgroup label="Roles">
            {uniqueById(
              // Auto-name roles mirror a live session (it is listed under
              // Agents) and outlive it; vacant and away roles cannot answer.
              roles.data?.roles.filter(
                (role) => !role.autoName && !role.vacant && !role.awayHolder,
              ),
            ).map((role) => (
              <option key={role.id} value={`role:${role.id}`}>
                {role.name} ({role.namespace})
              </option>
            ))}
          </optgroup>
          <optgroup label="Agents">
            {uniqueById(
              agents.data?.agents.filter(
                (agent) => agent.linked && agent.state === "live",
              ),
            ).map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name} ({agent.namespace})
              </option>
            ))}
          </optgroup>
        </select>
      </label>
      {Boolean(error) && (
        <p role="alert">
          {error instanceof Error
            ? error.message
            : "Could not load or save the agent."}
        </p>
      )}
      <Button size="sm" disabled={!selected || patch.isPending}>
        Save agent
      </Button>
    </form>
  );
}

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
      {!conversation.answering && conversation.agent === null && (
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
      {/* #3823: after the messages, as the mock draws it. */}
      {!conversation.answering && conversation.agent !== null && (
        <>
          <ChatStopped
            agent={conversation.agent}
            owner={!!comments.chatOwner}
            action={
              !comments.capped &&
              !picking && (
                <button
                  type="button"
                  className="btn p"
                  onClick={() => setPicking(true)}
                >
                  Pick an agent
                </button>
              )
            }
          />
          {comments.chatOwner && !comments.capped && picking && (
            <AgentPicker
              id={id}
              onSaved={() => {
                setPicking(false);
                void refresh();
              }}
            />
          )}
        </>
      )}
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
