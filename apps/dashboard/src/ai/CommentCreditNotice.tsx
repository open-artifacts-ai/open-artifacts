import type { AssistantCreditDenial, CommentThread, Me } from "@oa/shared";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import { isHostedAiAuthor } from "../api/ai";
import { personalCreditScope } from "../api/personalCredits";
import { useFlag } from "../api/useFlag";
import "./creditAssignments.css";

type Denials = readonly AssistantCreditDenial[];
const empty: Denials = [];
export const CommentDenials = createContext<Denials>(empty);

// Bound to this page's mounted viewer and socket. No query cache, storage,
// notifications or replay. Frames may arrive before the comment refetch.
export function useCommentDenials(me: Me | undefined) {
  const personal = useFlag("ai.member_credits");
  const owner =
    personalCreditScope(me, personal) &&
    me?.canConnect &&
    me.user.role !== "guest" &&
    me.instance.billing?.reason !== "suspended" &&
    me.instance.billing?.status !== "suspended"
      ? me.user.id
      : undefined;
  const [events, setEvents] = useState<Denials>(empty);
  useEffect(() => {
    if (!owner) setEvents(empty);
    else setEvents((prev) => (prev[0]?.recipientId === owner ? prev : empty));
  }, [owner]);
  const receive = useCallback(
    (event: AssistantCreditDenial | null) => {
      if (!event) setEvents(empty);
      else if (owner && event.recipientId === owner) {
        setEvents((prev) => [
          event,
          ...prev
            .filter(
              (item) =>
                item.recipientId === owner && item.replyId !== event.replyId,
            )
            .slice(0, 31),
        ]);
      }
    },
    [owner],
  );
  return {
    receive: owner ? receive : undefined,
    events: owner && events[0]?.recipientId === owner ? events : empty,
  };
}

export function CommentCreditNotice({
  thread,
  reply,
  viewerId,
  firstVisibleReply,
}: {
  thread: CommentThread;
  reply: CommentThread["comments"][number];
  viewerId?: string | null;
  firstVisibleReply?: string;
}) {
  const events = useContext(CommentDenials);
  const event = events.find(
    (e) =>
      e.recipientId === viewerId &&
      e.threadId === thread.id &&
      e.replyId === reply.id,
  );
  if (
    !event ||
    !isHostedAiAuthor(reply.author) ||
    reply.editedAt ||
    reply.body !== "Assistant couldn’t complete this request."
  )
    return null;
  const index = thread.comments.findIndex((c) => c.id === event.triggerId);
  const trigger = thread.comments[index];
  if (
    !trigger?.typed ||
    trigger.author.kind !== "user" ||
    !trigger.author.me ||
    (trigger.author.id && trigger.author.id !== viewerId) ||
    index >= thread.comments.indexOf(reply) ||
    (index > 0 &&
      firstVisibleReply &&
      index < thread.comments.findIndex((c) => c.id === firstVisibleReply))
  )
    return null;
  return (
    <div className="oa-assign mt-2">
      <aside className="box" role="status">
        <b>Only you</b>
        <span>
          You don’t have enough available credits for this request. Check your
          balance in Settings.
        </span>
        <div>
          <a
            className="underline"
            style={{ color: "var(--blue)" }}
            href="/settings/agents"
          >
            Configure assistant →
          </a>
        </div>
      </aside>
    </div>
  );
}
