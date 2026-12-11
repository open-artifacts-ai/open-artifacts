import { Buffer } from "node:buffer";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { ApiError } from "../../http/errors.js";
import { authorizePage, recheck } from "../../page-reads/index.js";
import {
  chatOn,
  getChatPicture,
  isPageChatEnabled,
  listChat,
  PAGE_CHAT_OFF_LINE,
  postAgentChat,
} from "../../services/chat.js";
import { previewForAgent } from "../../services/comment-pictures.js";
import { guard, ok, type ToolEnv } from "../server.js";
import { toolConfig } from "../tool-defs.js";

/** #3910: what every chat tool answers while the install has page chat off. */
const chatOffResult = (): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: PAGE_CHAT_OFF_LINE }],
});

export function registerChatTools(server: McpServer, t: ToolEnv): void {
  async function open<A extends "comments.read" | "comments.write">(
    id: string,
    action: A,
  ) {
    const proof = await authorizePage(t.env, t.caller, id, action);
    if (!chatOn(proof.artifact))
      throw new ApiError("chat_off", "Chat is off for this page");
    return proof;
  }
  server.registerTool("list_chat", toolConfig("list_chat"), (i) =>
    guard(async () => {
      if (!(await isPageChatEnabled(t.env, t.caller, t.exec)))
        return chatOffResult();
      const proof = await open(i.id, "comments.read");
      const chat = await listChat(
        t.env,
        proof,
        i.messageId,
        undefined,
        t.tokenScope === "read"
          ? undefined
          : {
              userId: t.user.id,
              identityId: t.agentNow()?.identity?.identityId,
            },
        t.exec,
      );
      return ok(`Read ${chat.messages.length} chat messages.`, chat);
    }),
  );
  server.registerTool("get_chat_picture", toolConfig("get_chat_picture"), (i) =>
    guard(async () => {
      if (!(await isPageChatEnabled(t.env, t.caller, t.exec)))
        return chatOffResult();
      await open(i.id, "comments.read");
      const hit = await getChatPicture(t.env, i.id, i.pictureId);
      try {
        await recheck(t.env, i.id, t.caller, "chat.enabled");
      } catch (e) {
        await hit.body.cancel().catch(() => {});
        throw e;
      }
      const preview = await previewForAgent(t.env, hit);
      await recheck(t.env, i.id, t.caller, "chat.enabled");
      return {
        content: [
          {
            type: "image" as const,
            data: Buffer.from(preview.data).toString("base64"),
            mimeType: preview.mimeType,
          },
        ],
      };
    }),
  );
  server.registerTool("post_chat", toolConfig("post_chat"), (i) =>
    guard(async () => {
      if (!(await isPageChatEnabled(t.env, t.caller, t.exec)))
        return chatOffResult();
      await open(i.id, "comments.write");
      const message = await postAgentChat(
        t.env,
        i.id,
        t.user.id,
        t.agentNow()?.identity?.identityId,
        i,
        t.caller,
        t.exec,
      );
      return ok("Posted a chat reply.", message);
    }),
  );
}
