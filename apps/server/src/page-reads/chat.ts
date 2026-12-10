import { type Chat, UNREAD_AFTER_MS } from "@oa/shared";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { artifacts, chatMessages, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import type { DeliveryOutcome } from "../services/bus-delivery.js";
import { pageDb } from "./db.js";
import { callerShareOn, commentsReadableSql } from "./guard.js";
import { callerOfProof, type PageProof, pageOf } from "./proof.js";

/**
 * The newest owner message the page's agent has not read, once it has waited
 * UNREAD_AFTER_MS after its notice was delivered, no list_chat by the agent
 * marked it read, and the agent has not answered it (#3822). Guarded by
 * readableSql in the same statement as the read.
 */
export async function unreadChatMessage(
  env: Env,
  proof: PageProof<"comments.read">,
  now: number,
): Promise<Chat["unread"]> {
  const page = pageOf(proof, "comments.read");
  const who = callerOfProof(proof, "comments.read");
  const cutoff = now - UNREAD_AFTER_MS;
  const [row] = await pageDb(env)
    .select({
      id: chatMessages.id,
      createdAt: sql<number>`coalesce(${chatMessages.deliveredAt}, ${chatMessages.createdAt})`,
    })
    .from(chatMessages)
    .innerJoin(artifacts, eq(artifacts.id, chatMessages.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        eq(chatMessages.artifactId, page),
        commentsReadableSql(who),
        eq(chatMessages.authorKind, "user"),
        eq(chatMessages.authorRef, artifacts.ownerId),
        eq(chatMessages.noticeOutcome, "delivered"),
        isNull(chatMessages.readAt),
        sql`coalesce(${chatMessages.deliveredAt}, ${chatMessages.createdAt}) <= ${cutoff}`,
        sql`not exists (
          select 1 from chat_messages a
          where a.artifact_id = ${chatMessages.artifactId}
            and a.author_kind = 'agent'
            and (a.in_reply_to = ${chatMessages.id} or (a.in_reply_to is null and a.seq > ${chatMessages.seq}))
        )`,
      ),
    )
    .orderBy(desc(chatMessages.seq))
    .limit(1);
  return row
    ? { messageId: row.id, since: new Date(row.createdAt).toISOString() }
    : null;
}

/**
 * Marks the person messages in `messageIds` read for the authorized page.
 * Returns nothing.
 */
export async function markChatMessagesRead(
  env: Env,
  proof: PageProof<"comments.read">,
  messageIds: readonly string[],
  now: number,
): Promise<void> {
  const page = pageOf(proof, "comments.read");
  if (messageIds.length === 0) return;
  const db = pageDb(env);
  for (let i = 0; i < messageIds.length; i += 50) {
    await db
      .update(chatMessages)
      .set({ readAt: now })
      .where(
        and(
          eq(chatMessages.artifactId, page),
          eq(chatMessages.authorKind, "user"),
          isNull(chatMessages.readAt),
          inArray(chatMessages.id, messageIds.slice(i, i + 50)),
        ),
      );
  }
}

/**
 * Records what became of a chat notice for the messages it covered. The grace
 * period before "the agent has not read it" runs from delivery (#3822).
 * Returns nothing.
 */
export async function recordChatNoticeOutcome(
  env: Env,
  messageIds: readonly string[],
  outcome: DeliveryOutcome,
  now: number,
): Promise<void> {
  if (messageIds.length === 0) return;
  const db = pageDb(env);
  for (let i = 0; i < messageIds.length; i += 50) {
    await db
      .update(chatMessages)
      .set({
        noticeOutcome: outcome,
        deliveredAt: outcome === "delivered" ? now : null,
      })
      .where(inArray(chatMessages.id, messageIds.slice(i, i + 50)));
  }
}
