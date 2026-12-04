import { Buffer } from "node:buffer";
import type { McpServer } from "@modelcontextprotocol/server";
import { authorize } from "../../auth/authz.js";
import { ApiError } from "../../http/errors.js";
import {
  chatOn,
  getChatPicture,
  listChat,
  postAgentChat,
} from "../../services/chat.js";
import { previewForAgent } from "../../services/comment-pictures.js";
import { guard, ok, type ToolEnv } from "../server.js";
import { toolConfig } from "../tool-defs.js";

export function registerChatTools(server: McpServer, t: ToolEnv): void {
  async function open<A extends "comments.read" | "comments.write">(
    id: string,
    action: A,
  ) {
    const access = await authorize(t.env, t.caller, id, action);
    if (!chatOn(access.artifact))
      throw new ApiError("chat_off", "Chat is off for this page");
    return access;
  }
  server.registerTool("list_chat", toolConfig("list_chat"), (i) =>
    guard(async () => {
      const access = await open(i.id, "comments.read");
      const chat = await listChat(t.env, access, i.messageId);
      return ok(`Read ${chat.messages.length} chat messages.`, chat);
    }),
  );
  server.registerTool("get_chat_picture", toolConfig("get_chat_picture"), (i) =>
    guard(async () => {
      const access = await open(i.id, "comments.read");
      const hit = await getChatPicture(t.env, access, i.pictureId);
      const preview = await previewForAgent(t.env, hit);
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
      await open(i.id, "comments.write");
      const message = await postAgentChat(
        t.env,
        i.id,
        t.user.id,
        t.agentNow()?.identity?.identityId,
        i,
      );
      return ok("Posted a chat reply.", message);
    }),
  );
}
