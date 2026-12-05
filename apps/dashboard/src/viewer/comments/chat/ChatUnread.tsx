import type { Chat } from "@oa/shared";
import { useState } from "react";
import { AgentPicker } from "./AgentPicker";

/**
 * #3822: the page's agent got the message but has not read it. Drawn with the
 * mock's stopped notice (div.stop); no mock draws this state itself.
 */
export function ChatUnread({
  chat,
  id,
  owner,
  onSaved,
}: {
  chat: Chat;
  id: string;
  /** The person who may pick another agent. */
  owner: boolean;
  onSaved: () => void;
}) {
  const [picking, setPicking] = useState(false);
  if (!chat.unread) return null;
  const agent = chat.agent ?? "The agent";
  return (
    <div className="stop" role="status">
      {owner
        ? `${agent} has not read your message. Its session may be older than page chat. Restart it, or pick another agent.`
        : `${agent} has not read this message yet.`}
      {owner && !picking && (
        <button
          type="button"
          className="btn p"
          onClick={() => setPicking(true)}
        >
          Pick an agent
        </button>
      )}
      {owner && picking && (
        <AgentPicker
          id={id}
          onSaved={() => {
            setPicking(false);
            onSaved();
          }}
        />
      )}
    </div>
  );
}
