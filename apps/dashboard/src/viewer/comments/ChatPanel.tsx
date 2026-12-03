import { ChatMessageSchema, R } from "@oa/shared";
import { Button, Textarea } from "@oa/ui/shadcn";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../api/client";
import { useBusAgents, useBusRoles, usePatchArtifact } from "../../api/queries";
import { chatKey, useChat } from "./useChat";
import type { CommentsApi } from "./useComments";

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
            {roles.data?.roles.map((role) => (
              <option key={role.id} value={`role:${role.id}`}>
                {role.name} ({role.namespace})
              </option>
            ))}
          </optgroup>
          <optgroup label="Agents">
            {agents.data?.agents
              .filter((agent) => agent.linked)
              .map((agent) => (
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

export function ChatPanel({ comments }: { comments: CommentsApi }) {
  const id = comments.artifactId;
  const chat = useChat(id, "open");
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [picking, setPicking] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: chatKey(id) });
  const say = useMutation({
    mutationFn: (words: string) =>
      api.send("POST", R.chat(id), { text: words }, ChatMessageSchema),
    onSuccess: () => {
      setText("");
      return refresh();
    },
  });
  const conversation = chat.data;
  if (!conversation || chat.error)
    return <p role="status">{chat.error?.message ?? "Loading chat…"}</p>;
  const messages = new Map(conversation.messages.map((m) => [m.id, m]));
  return (
    <div
      id="oa-panel-chat"
      role="tabpanel"
      aria-label="Chat"
      className="flex min-w-0 flex-col gap-4 text-sm"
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
            <p className="whitespace-pre-wrap">
              {m.text || (m.done ? "Handled without a reply." : "")}
            </p>
            {m.suggestedByPage && <small>suggested by the page</small>}
          </article>
        ))}
      </div>
      {!comments.guest && !comments.outsider && !comments.capped && (
        <form
          className="flex flex-col items-start gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim() && !say.isPending) say.mutate(text);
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
          <Button size="sm" disabled={!text.trim() || say.isPending}>
            Send
          </Button>
          {say.error && <p role="alert">{say.error.message}</p>}
        </form>
      )}
    </div>
  );
}
