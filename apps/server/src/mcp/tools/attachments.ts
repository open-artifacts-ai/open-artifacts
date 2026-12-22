import type { McpServer } from "@modelcontextprotocol/server";
import { ApiError } from "../../http/errors.js";
import { attach, detach } from "../../services/attachments.js";
import { guard, ok, type ToolEnv } from "../server.js";
import { toolConfig } from "../tool-defs.js";

/**
 * #4363 attach_artifact and detach_artifact. TOOL_POLICY answers a clean
 * disabled error while `artifacts.attachments` is off; the service checks
 * edit on the parent and read on the attached page.
 */
export function registerAttachmentTools(server: McpServer, t: ToolEnv): void {
  server.registerTool(
    "attach_artifact",
    toolConfig("attach_artifact"),
    ({ parentId, artifactId, label }) =>
      guard(async () => {
        if (t.agent?.hosted || t.agentNow()?.hosted) {
          if (!t.assistantAttachment)
            throw new ApiError("not_found", "Not found");
          await t.assistantAttachment.apply(
            "attach_artifact",
            parentId,
            artifactId,
            label,
          );
          return ok("Applied the reviewed link change.", { applied: true });
        }
        const r = await attach(t.env, t.caller, parentId, {
          artifactId,
          ...(label === undefined ? {} : { label }),
        });
        return ok(
          r.created
            ? `Attached ${artifactId} to ${parentId}.`
            : `${artifactId} was already attached to ${parentId}; its label is up to date.`,
          { parentId, ...r.item, created: r.created },
        );
      }),
  );
  server.registerTool(
    "detach_artifact",
    toolConfig("detach_artifact"),
    ({ parentId, artifactId }) =>
      guard(async () => {
        if (t.agent?.hosted || t.agentNow()?.hosted) {
          if (!t.assistantAttachment)
            throw new ApiError("not_found", "Not found");
          await t.assistantAttachment.apply(
            "detach_artifact",
            parentId,
            artifactId,
          );
          return ok("Applied the reviewed link change.", { applied: true });
        }
        await detach(t.env, t.caller, parentId, artifactId);
        return ok(
          `Detached ${artifactId} from ${parentId}. The artifact itself is unchanged.`,
          { parentId, artifactId, detached: true },
        );
      }),
  );
}
