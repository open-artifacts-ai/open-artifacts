import { type ChatMessage, R } from "@oa/shared";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { scrollerOf } from "../keepScroll";

/** Within this distance (px) of the bottom, incoming replies keep scrolling into view. */
const PIN_THRESHOLD_PX = 64;

/**
 * #3833 / Q4sDbMHTGRbFn2LC ("Messages from the page's own code"):
 * Show an unanswered page message as its own row only after 5 minutes while
 * the agent is answering, or immediately when the agent is stopped/not answering.
 */
export const PAGE_UNANSWERED_AFTER_MS = 5 * 60 * 1000;

/**
 * The element that actually scrolls the chat log: `.chat-log` itself when it
 * overflows, otherwise its nearest scrollable ancestor (the margin column,
 * side-panel ScrollArea viewport, or phone sheet).
 */
export function chatScrollerOf(log: HTMLElement | null): HTMLElement | null {
  if (!log) return null;
  const o = getComputedStyle(log).overflowY;
  if (
    (o === "auto" || o === "scroll") &&
    log.scrollHeight > log.clientHeight + 1
  ) {
    return log;
  }
  return scrollerOf(log);
}

function isNearBottom(box: HTMLElement): boolean {
  return (
    box.scrollHeight - box.clientHeight - box.scrollTop <= PIN_THRESHOLD_PX
  );
}

function jumpToBottom(
  box: HTMLElement,
  programmaticTopRef: { current: number | null },
) {
  box.scrollTop = box.scrollHeight;
  programmaticTopRef.current = box.scrollTop;
}

/**
 * The message log, ported from the design of record (Q4sDbMHTGRbFn2LC,
 * TUCoH3j1CB6Bs2pA): the page owner's own messages, seen by the owner, are right-aligned `.b.me`
 * bubbles labelled "You"; the chat agent's are left `.b.ag` bubbles labelled
 * with its name. Own is decided by the author's user id (the owner's, and the viewer is
 * that owner), never by name or email. The mock draws no other sender:
 * page-authored messages and other members' messages, even a non-owner
 * member viewing their own, keep their earlier rendering (article, strong author).
 */
export function ChatMessages({
  artifactId,
  messages,
  viewerId,
  ownerId,
  ownerName,
  answering = true,
  sendSeq = 0,
}: {
  artifactId: string;
  messages: ChatMessage[];
  viewerId: string | null | undefined;
  ownerId: string | undefined;
  ownerName: string | undefined;
  /** Whether the page's agent is currently answering. When false, unanswered page rows show immediately. */
  answering?: boolean;
  /** Incremented each time the viewer sends a message: re-engages stick-to-bottom. */
  sendSeq?: number;
}) {
  const [tick, setTick] = useState(0);
  const byId = new Map(messages.map((m) => [m.id, m]));
  // #3833 / Q4sDbMHTGRbFn2LC / Z14syeBvxdvafFXc ("On the reply"):
  // Answered page-code messages fold into a single `.re` quote above the agent's
  // reply rather than rendering a separate row. Unanswered page messages stay
  // hidden while waiting (< 5 min and agent answering) and appear as standalone
  // `.sys` rows with "(no answer yet)" once >= 5 min old or when not answering.
  const answeredPageIds = new Set<string>();
  for (const m of messages) {
    if (m.author.kind !== "agent" || !m.inReplyTo) continue;
    const target = byId.get(m.inReplyTo);
    if (target?.author.kind === "page") {
      answeredPageIds.add(target.id);
    }
  }
  const now = Date.now();
  const hiddenPageIds = new Set<string>();
  let nextRevealAt: number | null = null;
  for (const m of messages) {
    if (m.author.kind !== "page") continue;
    if (answeredPageIds.has(m.id)) {
      hiddenPageIds.add(m.id);
      continue;
    }
    if (!answering) continue;
    const createdMs = Date.parse(m.createdAt);
    if (Number.isFinite(createdMs)) {
      const revealAt = createdMs + PAGE_UNANSWERED_AFTER_MS;
      if (now < revealAt) {
        hiddenPageIds.add(m.id);
        if (nextRevealAt === null || revealAt < nextRevealAt) {
          nextRevealAt = revealAt;
        }
      }
    }
  }
  const pagePrefix = ownerName ? `Page, for ${ownerName}` : "Page";
  const logRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const pinnedRef = useRef(true);
  const initializedForRef = useRef<string | null>(null);
  const lastSendSeqRef = useRef(sendSeq);
  const programmaticTopRef = useRef<number | null>(null);
  const count = messages.length;
  const visibleCount = messages.length - hiddenPageIds.size;
  const lastId = messages.at(-1)?.id ?? null;

  // Reveal pending unanswered page messages as soon as they reach the 5-minute mark.
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick re-arms if a timer fires early
  useEffect(() => {
    if (nextRevealAt === null) return;
    const delay = Math.max(1, nextRevealAt - Date.now());
    const timer = window.setTimeout(() => setTick((t) => t + 1), delay);
    return () => window.clearTimeout(timer);
  }, [nextRevealAt, tick]);

  // #3902: open at the latest message, follow sent messages, and follow
  // incoming replies only while the viewer is pinned near the bottom.
  // Moves only the chat's own scroller (never scrollIntoView / document scroll).
  // biome-ignore lint/correctness/useExhaustiveDependencies: count, visibleCount and lastId trigger scroll on new messages
  useLayoutEffect(() => {
    const box = chatScrollerOf(logRef.current);
    scrollerRef.current = box;
    if (initializedForRef.current !== artifactId) {
      pinnedRef.current = true;
      lastSendSeqRef.current = sendSeq;
      if (box) {
        jumpToBottom(box, programmaticTopRef);
        initializedForRef.current = artifactId;
      }
      return;
    }
    if (sendSeq !== lastSendSeqRef.current) {
      lastSendSeqRef.current = sendSeq;
      pinnedRef.current = true;
      if (box) jumpToBottom(box, programmaticTopRef);
      return;
    }
    if (box && pinnedRef.current) {
      jumpToBottom(box, programmaticTopRef);
    }
  }, [artifactId, count, visibleCount, lastId, sendSeq]);

  // A scroller that only becomes one after the first commit (the side
  // panel's ScrollArea viewport is overflow-hidden until Radix measures):
  // look again for up to a second of frames, then jump to the latest message.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-check if messages arrive before scroller is ready
  useEffect(() => {
    if (initializedForRef.current === artifactId && scrollerRef.current) return;
    let frame = 0;
    let tries = 0;
    const look = () => {
      const box = chatScrollerOf(logRef.current);
      if (box) {
        scrollerRef.current = box;
        if (initializedForRef.current !== artifactId) {
          initializedForRef.current = artifactId;
          pinnedRef.current = true;
          jumpToBottom(box, programmaticTopRef);
        } else if (pinnedRef.current) {
          jumpToBottom(box, programmaticTopRef);
        }
      } else if (++tries < 60) {
        frame = requestAnimationFrame(look);
      }
    };
    frame = requestAnimationFrame(look);
    return () => cancelAnimationFrame(frame);
  }, [artifactId, count, lastId]);

  // Track whether the viewer is pinned near the bottom as they scroll.
  useEffect(() => {
    const onScroll = (e: Event) => {
      const log = logRef.current;
      if (!log) return;
      const t = e.target;
      if (!(t instanceof HTMLElement)) return;
      if (t !== scrollerRef.current) {
        if (t !== log && !t.contains(log)) return;
        const box = chatScrollerOf(log);
        if (box !== t) return;
        scrollerRef.current = box;
      }
      initializedForRef.current = artifactId;
      const expected = programmaticTopRef.current;
      programmaticTopRef.current = null;
      if (expected !== null && Math.abs(t.scrollTop - expected) <= 1) {
        return;
      }
      pinnedRef.current = isNearBottom(t);
    };
    document.addEventListener("scroll", onScroll, {
      capture: true,
      passive: true,
    });
    return () =>
      document.removeEventListener("scroll", onScroll, { capture: true });
  }, [artifactId]);

  // Keep pinned to the bottom when message content grows after mount (e.g. photos loading).
  useEffect(() => {
    const log = logRef.current;
    if (!log || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (!pinnedRef.current) return;
      const box = chatScrollerOf(log);
      if (!box) return;
      scrollerRef.current = box;
      initializedForRef.current = artifactId;
      jumpToBottom(box, programmaticTopRef);
    });
    ro.observe(log);
    return () => ro.disconnect();
  }, [artifactId]);

  return (
    <div ref={logRef} role="log" aria-label="Messages" className="chat-log">
      {messages.map((m) => {
        if (m.author.kind === "page" && hiddenPageIds.has(m.id)) return null;
        const own = Boolean(
          viewerId &&
            m.author.kind === "user" &&
            m.author.id === viewerId &&
            m.author.id === ownerId,
        );
        const label = own
          ? "You"
          : m.author.kind === "page"
            ? pagePrefix
            : m.author.name;
        const replied = m.inReplyTo ? byId.get(m.inReplyTo) : undefined;
        const repliedPage =
          m.author.kind === "agent" &&
          replied?.author.kind === "page" &&
          (replied.text || replied.data !== undefined)
            ? replied
            : undefined;
        const pageQuote = repliedPage
          ? repliedPage.text
            ? `${pagePrefix}: ${repliedPage.text}`
            : pagePrefix
          : null;
        const bodyText =
          m.text ||
          (m.author.kind === "agent" && m.done
            ? "Handled without a reply."
            : "");
        if (m.author.kind === "page") {
          const line = (
            <>
              <strong>{label}</strong>
              {bodyText && (
                <>
                  {": "}
                  <span className="whitespace-pre-wrap">{bodyText}</span>
                </>
              )}
              {" (no answer yet)"}
            </>
          );
          return (
            <article
              key={m.id}
              className="sys min-w-0 [overflow-wrap:anywhere]"
            >
              {m.data !== undefined ? (
                <details>
                  <summary>{line}</summary>
                  <pre>{JSON.stringify(m.data, null, 2)}</pre>
                </details>
              ) : (
                line
              )}
              {m.pictures?.map((p, index) => (
                <a key={p.id} href={R.chatPicture(artifactId, p.id)}>
                  <img
                    className="max-h-40 max-w-full rounded"
                    src={R.chatPicture(artifactId, p.id)}
                    alt={p.alt ?? `Photo ${index + 1}`}
                  />
                </a>
              ))}
            </article>
          );
        }
        if (!own && m.author.kind !== "agent")
          return (
            <article key={m.id} className="min-w-0 [overflow-wrap:anywhere]">
              <strong className="block">{label}</strong>
              {m.pictures?.map((p, index) => (
                <a key={p.id} href={R.chatPicture(artifactId, p.id)}>
                  <img
                    className="max-h-40 max-w-full rounded"
                    src={R.chatPicture(artifactId, p.id)}
                    alt={p.alt ?? `Photo ${index + 1}`}
                  />
                </a>
              ))}
              {bodyText && (
                <p className="m-0 whitespace-pre-wrap">{bodyText}</p>
              )}
              {m.suggestedByPage && <small>suggested by the page</small>}
            </article>
          );
        return (
          <div
            key={m.id}
            className={`b ${own ? "me" : "ag"} min-w-0 [overflow-wrap:anywhere]`}
          >
            <small>{label}</small>
            {repliedPage &&
              pageQuote &&
              (repliedPage.data !== undefined ? (
                <details className="re">
                  <summary>{pageQuote}</summary>
                  <pre>{JSON.stringify(repliedPage.data, null, 2)}</pre>
                </details>
              ) : (
                <blockquote className="re">{pageQuote}</blockquote>
              ))}
            {m.author.kind === "agent" &&
              replied?.pictures?.map((p, index) => (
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
            {bodyText && <div className="whitespace-pre-wrap">{bodyText}</div>}
            {m.suggestedByPage && <small>suggested by the page</small>}
          </div>
        );
      })}
    </div>
  );
}
