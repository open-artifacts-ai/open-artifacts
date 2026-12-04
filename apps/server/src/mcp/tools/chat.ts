import { Buffer } from "node:buffer";
import type { McpServer } from "@modelcontextprotocol/server";
import { authorize } from "../../auth/authz.js";
import { ApiError } from "../../http/errors.js";
import {
  chatOn,
  getChatPicture,
  listChat,
  markChatRead,
  postAgentChat,
} from "../../services/chat.js";
import { previewForAgent } from "../../services/comment-pictures.js";
import { guard, ok, type ToolEnv } from "../server.js";
import { toolConfig } from "../tool-defs.js";

export function registerChatTools(server: McpServer, t: ToolEnv): void {
  async function open(id: string, action: "comments.read" | "comments.write") {
    const { artifact } = await authorize(t.env, t.caller, id, action);
    if (!chatOn(artifact))
      throw new ApiError("chat_off", "Chat is off for this page");
    return artifact;
  }
  server.registerTool("list_chat", toolConfig("list_chat"), (i) =>
    guard(async () => {
      const artifact = await open(i.id, "comments.read");
      const chat = await listChat(t.env, artifact, i.messageId);
      await markChatRead(
        t.env,
        i.id,
        t.user.id,
        t.agentNow()?.identity?.identityId,
        chat.messages.filter((m) => m.author.kind === "user").map((m) => m.id),
      );
      return ok(`Read ${chat.messages.length} chat messages.`, chat);
    }),
  );
  server.registerTool("get_chat_picture", toolConfig("get_chat_picture"), (i) =>
    guard(async () => {
      await open(i.id, "comments.read");
      const hit = await getChatPicture(t.env, i.id, i.pictureId);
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
