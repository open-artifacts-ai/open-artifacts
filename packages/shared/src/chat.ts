/**
 * #3624: a page's chat with the agent behind it. Messages are kept on the
 * server with the page, like comments, and follow the page's sharing. One
 * conversation per page, shared by everyone who can open it, with each
 * message's sender named.
 */
import { z } from "zod";

import {
  COMMENT_PICTURES_MAX,
  CommentPictureRefSchema,
  CommentPictureSchema,
} from "./comments.js";

const Iso = z.string().datetime({ offset: true });

/** Who wrote one message: a person, the page's agent, or the page's own code. */
export const ChatAuthorSchema = z.object({
  kind: z.enum(["user", "agent", "page"]),
  /** The user id, or the agent's bus identity id; null for a page. */
  id: z.string().nullable(),
  name: z.string(),
});
export type ChatAuthor = z.infer<typeof ChatAuthorSchema>;

export const ChatMessageSchema = z.object({
  id: z.string(),
  author: ChatAuthorSchema,
  pictures: z.array(CommentPictureSchema).optional(),
  text: z.string(),
  /** An agent's reply may carry data for the page's code. */
  data: z.unknown().optional(),
  /** The message this one answers (a page message, usually). */
  inReplyTo: z.string().nullable(),
  /** An agent handled a page message without words (it answered by updating the page). */
  done: z.boolean(),
  /** Text the page suggested that the person sent without editing. */
  suggestedByPage: z.boolean(),
  createdAt: Iso,
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

/** GET R.chat: the whole conversation, oldest first, and who answers. */
export const ChatSchema = z.object({
  messages: z.array(ChatMessageSchema),
  /** The agent behind the page, as the page names it; null when none is set. */
  agent: z.string().nullable(),
  /** Whether anyone answers: false when the page's agent is gone. */
  answering: z.boolean(),
  /**
   * The newest person message the agent has not read after UNREAD_AFTER_MS
   * (its session may predate page chat); null when none.
   */
  // Optional on the wire so a dashboard newer than its server (mid-deploy) still reads the chat.
  unread: z
    .object({ messageId: z.string(), since: Iso })
    .nullable()
    .default(null),
});
export type Chat = z.infer<typeof ChatSchema>;

/** How long a delivered chat message may go unread before the page says so. */
export const UNREAD_AFTER_MS = 60_000;

/**
 * The most bytes (UTF-8) one message may hold, text and data together: text or
 * JSON up to 8 KB.
 */
export const CHAT_MAX_BYTES = 8192;

/**
 * POST R.chat: a person's message. `suggestedByPage` is set by the server when
 * the text is exactly what the page suggested and the person did not edit it.
 */
export const ChatPostBodySchema = z.object({
  text: z.string().max(CHAT_MAX_BYTES),
  pictures: z
    .array(CommentPictureRefSchema)
    .max(COMMENT_PICTURES_MAX)
    .optional(),
  /** The page suggested this text; the server drops the flag when it was edited. */
  suggested: z.string().max(CHAT_MAX_BYTES).optional(),
});
export type ChatPostBody = z.infer<typeof ChatPostBodySchema>;
