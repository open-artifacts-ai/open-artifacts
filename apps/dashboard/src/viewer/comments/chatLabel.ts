import type { CommentsApi } from "./useComments";

/**
 * #3831: what the Chat tab and the title bar's Chat button say. The mock reads
 * "Chat with <agent>" (Q4s step 2) and "Chat" on a phone (TUC). The agent is
 * named only while it is answering, never a gone one (#3823).
 */
export function chatLabel(
  api: Pick<CommentsApi, "chatAgent" | "chatLive">,
  phone: boolean,
): string {
  return !phone && api.chatLive && api.chatAgent
    ? `Chat with ${api.chatAgent}`
    : "Chat";
}
