/**
 * #3624 slice 1A: a page's chat with its agent, kept in D1 with the page.
 *
 * One conversation per page, shared by everyone who can open it, with each
 * message's sender named. Chat follows the page's comments setting unless the
 * page sets its own (`artifacts.chat`: null follows, 1 on, 0 off). A guest may
 * read but never write, so a guest never reaches an agent.
 *
 * Slice 1A stores and lists a person's messages. The agent's side (MCP
 * list_chat/post_chat, the bus notice, page messages) is slice 1B; the rows
 * and columns here already hold it.
 */
import { CHAT_MAX_BYTES, type Chat, type ChatMessage, newId } from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";

type ChatRow = {
  id: string;
  seq: number;
  author_kind: "user" | "agent" | "page";
  author_ref: string | null;
  author_name: string;
  text: string;
  data: string | null;
  in_reply_to: string | null;
  done: number;
  suggested_by_page: number;
  created_at: number;
};

/** How many messages one page keeps listed in one read. */
export const CHAT_LIST_MAX = 500;

/**
 * Whether this page has chat: its own setting when set, else its comments
 * setting (so an app page can have chat without comments).
 */
export const chatOn = (a: {
  chat: number | null;
  comments: number;
}): boolean => (a.chat === null ? a.comments === 1 : a.chat === 1);

const toMessage = (r: ChatRow): ChatMessage => ({
  id: r.id,
  author: {
    kind: r.author_kind,
    id: r.author_ref,
    name: r.author_name,
  },
  text: r.text,
  ...(r.data === null ? {} : { data: JSON.parse(r.data) as unknown }),
  inReplyTo: r.in_reply_to,
  done: r.done === 1,
  suggestedByPage: r.suggested_by_page === 1,
  createdAt: new Date(r.created_at).toISOString(),
});

/** The whole conversation, oldest first. A page with chat off has no messages. */
export async function listChat(
  env: Env,
  artifact: { id: string; chat: number | null; comments: number },
): Promise<Chat> {
  if (!chatOn(artifact)) return { messages: [], agent: null, answering: false };
  const agent = await chatAgentOf(env, artifact.id);
  const { results } = await stmt(
    env.DB,
    `select id, seq, author_kind, author_ref, author_name, text, data, in_reply_to, done, suggested_by_page, created_at
       from chat_messages where artifact_id = ?1 order by seq limit ?2`,
  )
    .bind(artifact.id, CHAT_LIST_MAX)
    .all<ChatRow>();
  return {
    messages: results.map(toMessage),
    agent: agent?.name ?? null,
    // Slice 1A: no agent is bound until the page names one (slice 1B reads the
    // session). A page with a name but no live session says "No agent is
    // answering"; that resolution lands with the notice.
    answering: agent !== null,
  };
}

/**
 * The agent the page names: its bus identity (`chat_agent`) resolved to a
 * display name by the caller (slice 1B), or null. Slice 1A stores the id only.
 */
async function chatAgentOf(
  env: Env,
  artifactId: string,
): Promise<{ ref: string; name: string | null } | null> {
  const r = await stmt(env.DB, "select chat_agent from artifacts where id = ?1")
    .bind(artifactId)
    .first<{ chat_agent: string | null }>();
  const ref = r?.chat_agent ?? null;
  return ref === null ? null : { ref, name: null };
}

const utf8 = (s: string): number => new TextEncoder().encode(s).length;

/**
 * Posts a person's message. The caller has already been authorized to write to
 * `artifact`. `suggested` is what the page put in the box: when the text is
 * exactly that and unchanged, the message carries the "suggested by the page"
 * flag, which stays visible.
 */
export async function postChat(
  env: Env,
  artifact: { id: string; chat: number | null; comments: number },
  author: { id: string; name: string; guest: boolean },
  body: { text: string; suggested?: string },
  now = Date.now(),
): Promise<ChatMessage | { skipped: "empty" }> {
  if (!chatOn(artifact))
    throw new ApiError("chat_off", "Chat is off for this page");
  if (author.guest)
    throw new ApiError("forbidden", "Guests can read the chat but not write");
  const text = body.text.trim();
  if (text.length === 0) return { skipped: "empty" };
  const suggested =
    body.suggested !== undefined && body.suggested === body.text;
  if (utf8(text) > CHAT_MAX_BYTES)
    throw new ApiError("too_large", "A message holds at most 8 KB", {
      path: "text",
      reason: "too_large",
    });
  const id = newId();
  // One page, one sequence: the insert takes the next number itself, so two
  // writers never share one.
  await stmt(
    env.DB,
    `insert into chat_messages
       (id, artifact_id, seq, author_kind, author_ref, author_name, text, data, in_reply_to, done, suggested_by_page, created_at)
     select ?1, ?2, coalesce(max(seq), 0) + 1, 'user', ?3, ?4, ?5, null, null, 0, ?6, ?7
       from chat_messages where artifact_id = ?2`,
  )
    .bind(id, artifact.id, author.id, author.name, text, suggested ? 1 : 0, now)
    .run();
  const row = await stmt(env.DB, "select * from chat_messages where id = ?1")
    .bind(id)
    .first<ChatRow>();
  if (!row) throw new ApiError("internal", "Could not read the message back");
  return toMessage(row);
}
