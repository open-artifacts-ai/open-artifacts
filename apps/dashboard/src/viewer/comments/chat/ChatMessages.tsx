import { type ChatMessage, R } from "@oa/shared";
import { useEffect, useRef } from "react";

/**
 * The message log, ported from the design of record (Q4sDbMHTGRbFn2LC,
 * TUCoH3j1CB6Bs2pA): the viewer's own messages are right-aligned `.b.me`
 * bubbles labelled "You"; every other sender (the agent, another person, the
 * page) is a left `.b.ag` bubble labelled with its name. Own is decided by the
 * author's user id, never by name or email.
 */
export function ChatMessages({
  artifactId,
  messages,
  viewerId,
  ownerName,
}: {
  artifactId: string;
  messages: ChatMessage[];
  viewerId: string | null | undefined;
  ownerName: string | undefined;
}) {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const last = useRef<HTMLDivElement>(null);
  const count = messages.length;
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when a message arrives
  useEffect(() => {
    last.current?.scrollIntoView?.({ block: "nearest" });
  }, [count]);
  return (
    <div role="log" aria-label="Messages" className="chat-log">
      {messages.map((m, i) => {
        const own = Boolean(
          viewerId && m.author.kind === "user" && m.author.id === viewerId,
        );
        const label = own
          ? "You"
          : m.author.kind === "page"
            ? `Page, for ${ownerName}`
            : m.author.name;
        const replied = m.inReplyTo ? byId.get(m.inReplyTo) : undefined;
        return (
          <div
            key={m.id}
            ref={i === count - 1 ? last : undefined}
            className={`b ${own ? "me" : "ag"} min-w-0 [overflow-wrap:anywhere]`}
          >
            <small>{label}</small>
            {replied?.text && (
              <blockquote className="border-l-2 pl-2 text-muted-foreground">
                {replied.text}
              </blockquote>
            )}
            {replied?.pictures?.map((p, index) => (
              <a
                className="block underline"
                key={p.id}
                href={R.chatPicture(artifactId, p.id)}
              >
                View referenced photo {index + 1}
              </a>
            ))}
            {m.pictures?.map((p, index) => (
              <a
                key={p.id}
                className="pic"
                style={own ? { width: 170 } : undefined}
                href={R.chatPicture(artifactId, p.id)}
              >
                <img
                  src={R.chatPicture(artifactId, p.id)}
                  alt={p.alt ?? `Photo ${index + 1}`}
                />
              </a>
            ))}
            <p className="whitespace-pre-wrap">
              {m.text || (m.done ? "Handled without a reply." : "")}
            </p>
            {m.suggestedByPage && <small>suggested by the page</small>}
          </div>
        );
      })}
    </div>
  );
}
