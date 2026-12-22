import {
  AI_GUARDED_AUTHORING_FLAG,
  AI_TOOL_SEARCH_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  HOSTED_AI_FLAG,
  type PublishInput,
  PublishResultSchema,
} from "@oa/shared";
import { capOfCaller, suspendedMember } from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { memoryTargets } from "../mcp/memory-guard.js";
import { createServer } from "../mcp/server.js";
import { toolConfig } from "../mcp/tool-defs.js";
import { authorizePage, refuseMemoryWrite } from "../page-reads/index.js";
import { listVersions } from "../services/artifacts.js";
import { docsAvailable } from "../services/docs-available.js";
import { planFiles } from "../services/manifest.js";
import { spacesOn } from "../services/spaces.js";
import { currentAuthor } from "./author-access.js";
import { EntryPatch } from "./authoring.js";
import { callRegisteredTool } from "./mcp-handler.js";
import {
  InvalidSlideBundle,
  normalizeSlideBundle,
  prepareSlides,
  slideBundleHint,
  slidesOn,
} from "./slide-authoring.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

// Future MCP fields must not silently enable sharing, settings, import-key
// upserts, automatic filing, or consuming somebody's upload reservation.
const fields = new Set([
  "id",
  "title",
  "description",
  "format",
  "content",
  "message",
  "expectedVersion",
  "edits",
  "visibility",
  "folderId",
  "spaceId",
]);
const bundleFields = new Set([
  "files",
  "entry",
  "language",
  "folderPath",
  "presenterNotes",
]);
const failure = (
  message: string,
  error = "bad_request",
): HostedAiToolOutcome => ({ ok: false, output: { error, message } });
const denied = failure(
  "Check access and read the current page before publishing.",
  "unavailable",
);
const changed = failure(
  "Read the current version before publishing.",
  "version_conflict",
);

export async function executePublish(
  ctx: HostedAiToolContext,
  raw: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  try {
    const { env, agent, exec } = ctx;
    const { fresh, flags } = await currentAuthor(ctx);
    const { user, caller } = fresh;
    if (
      !flags[HOSTED_AI_FLAG] ||
      !flags[AI_TOOL_SEARCH_FLAG] ||
      !agent.hosted ||
      capOfCaller(ctx.caller) !== null ||
      capOfCaller(caller) !== null
    )
      return denied;
    const extended = flags[AI_GUARDED_AUTHORING_FLAG];
    if (
      Object.keys(raw).some(
        (k) => !fields.has(k) && !(extended && bundleFields.has(k)),
      ) ||
      (raw.visibility !== undefined &&
        (raw.id !== undefined || raw.visibility !== "private")) ||
      (raw.spaceId !== undefined && raw.spaceId !== user.id)
    )
      return failure(
        "Create privately or revise content without changing sharing or settings.",
        "tool_forbidden",
      );
    if (
      raw.files &&
      typeof raw.files === "object" &&
      Object.values(raw.files).some(
        (file) =>
          file && typeof file === "object" && Object.hasOwn(file, "uploadId"),
      )
    )
      return failure(
        "Pass inline text or base64 files. Upload reservations are unavailable.",
      );
    if (
      raw.id === undefined &&
      !orgCan(user, "artifact.create", {
        cap: capOfCaller(caller),
        suspended: suspendedMember(user),
      })
    )
      return denied;
    if (
      raw.id !== undefined &&
      (raw.expectedVersion === undefined ||
        (raw.content === undefined &&
          raw.edits === undefined &&
          raw.files === undefined))
    )
      return changed;
    if (raw.edits !== undefined && !EntryPatch.safeParse(raw).success)
      return failure(
        "For edits send only id, expectedVersion, edits and optional message.",
      );
    const config = toolConfig(
      "publish_artifact",
      spacesOn(env),
      docsAvailable(env, flags),
    );
    const args =
      raw.format === "slides" && slidesOn(flags)
        ? normalizeSlideBundle(raw)
        : raw;
    const parsed = config.inputSchema.safeParse(args);
    if (!parsed.success)
      return raw.format === "slides" && slidesOn(flags)
        ? failure(slideBundleHint)
        : denied;
    const input: PublishInput = parsed.data;
    if (
      !extended &&
      input.format &&
      !["html", "markdown", "code", "doc"].includes(input.format)
    )
      return denied;
    if (input.id) {
      const original = await authorizePage(
        env,
        ctx.caller,
        input.id,
        "publish",
      );
      if (original.sealed) return denied;
      const live = await authorizePage(env, caller, input.id, "publish");
      if (live.sealed) return denied;
      if (input.expectedVersion !== live.artifact.currentVersion)
        return changed;
      if (
        input.folderId !== undefined ||
        input.folderPath !== undefined ||
        input.spaceId !== undefined
      )
        return denied;
      if (!input.edits && input.format !== "slides") {
        if (input.format === "doc")
          return failure("Use edit_doc for a Live Doc.");
        const [head] = await listVersions(
          env,
          caller,
          input.id,
          live.artifact.currentVersion + 1,
        );
        if (!head || head.version !== input.expectedVersion) return changed;
        const plan = planFiles(input);
        const paths = new Set(plan.files.map((file) => file.path));
        if (
          head.format !== plan.format ||
          head.entry !== plan.entry ||
          head.files.some((f) => !paths.has(f.path))
        )
          return failure(
            "Preserve the format, entry and every current path. Use edits to change just the entry.",
          );
      }
    } else {
      input.visibility = "private";
      // Pin the personal space even when a folder fixes the destination.
      if (input.folderId !== undefined || input.folderPath !== undefined)
        input.spaceId = user.id;
    }
    await refuseMemoryWrite(
      env,
      user.id,
      memoryTargets("tool", "publish_artifact", { input }),
    );
    // Private speaker notes are merged only in the trusted server path.
    const plan =
      input.format === "slides" ? (await prepareSlides(ctx, args)).plan : input;
    const server = createServer({
      env,
      agent,
      exec,
      user,
      sessionEpoch: fresh.sessionEpoch,
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
    });
    const result = await callRegisteredTool(server, "publish_artifact", plan);
    if (!result) return denied;
    const { id, version, url } = PublishResultSchema.parse(
      result.structuredContent,
    );
    ctx.effects.published.push({ id, version, url });
    return { ok: true, output: { id, version, url } };
  } catch (error) {
    if (error instanceof InvalidSlideBundle) return failure(slideBundleHint);
    return denied;
  }
}
