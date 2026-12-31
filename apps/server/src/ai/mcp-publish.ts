import {
  AI_GUARDED_AUTHORING_FLAG,
  AI_TOOL_SEARCH_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  DOCS_IMAGES_FLAG,
  DOCS_UNIFY_MARKDOWN_FLAG,
  HOSTED_AI_FLAG,
  type PublishInput,
  PublishResultSchema,
} from "@oa/shared";
import { capOfCaller, suspendedMember } from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { memoryTargets } from "../mcp/memory-guard.js";
import { createServer, type DocEditDiagnostic } from "../mcp/server.js";
import { toolConfig } from "../mcp/tool-defs.js";
import {
  authorizePage,
  markdownReadOnlyReason,
  refuseMemoryWrite,
} from "../page-reads/index.js";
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
    const docsOn = docsAvailable(env, flags);
    const unifyOn = flags[DOCS_UNIFY_MARKDOWN_FLAG] === true && docsOn;
    const config = toolConfig(
      "publish_artifact",
      spacesOn(env),
      docsOn,
      unifyOn,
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
    let isDocTarget = false;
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
      const isLegacyMarkdown =
        live.artifact.doc === 0 &&
        live.artifact.format === "markdown" &&
        live.artifact.nativeDesign === 0 &&
        live.artifact.slides === 0;
      isDocTarget = live.artifact.doc === 1 || isLegacyMarkdown;
      if (unifyOn && isLegacyMarkdown) {
        const roReason = await markdownReadOnlyReason(
          env,
          input.id,
          live.artifact.currentVersion,
          { imagesOn: flags[DOCS_IMAGES_FLAG] },
        );
        if (roReason) {
          return failure(
            roReason === "companion_files"
              ? "This document is in read-only backup mode because it includes companion files and cannot be edited. Download the original archive instead."
              : "This document is in read-only backup mode because it exceeds the 1.5 MB collaborative Doc limit and cannot be edited. Download the original .md file instead.",
            "read_only",
          );
        }
      }
      if (!input.edits && input.format !== "slides") {
        if (unifyOn && (live.artifact.doc === 1 || isLegacyMarkdown)) {
          if (
            input.format !== undefined &&
            input.format !== "doc" &&
            input.format !== "markdown"
          ) {
            return failure(
              "Preserve the format, entry and every current path. Use edits to change just the entry.",
            );
          }
          if (input.files !== undefined) {
            return failure(
              "Pass content or edits to revise a Doc, not a multi-file bundle.",
            );
          }
        } else {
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
      }
    } else {
      input.visibility = "private";
      isDocTarget = input.format === "doc" || input.format === "markdown";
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
    let docEditError: DocEditDiagnostic | undefined;
    const server = createServer({
      env,
      agent,
      exec,
      user,
      sessionEpoch: fresh.sessionEpoch,
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
      onDocEditError: (detail) => {
        docEditError = detail;
      },
    });
    let errorCode: string | undefined;
    const result = await callRegisteredTool(
      server,
      "publish_artifact",
      plan,
      (code) => {
        errorCode = code;
      },
    );
    if (!result) {
      if (unifyOn && isDocTarget) {
        if (docEditError?.reason === "doc_unreadable") {
          return {
            ok: false,
            output: {
              error: "doc_unreadable",
              message:
                "Part of the Doc could not be read. No edit was applied.",
            },
          };
        }
        if (docEditError?.reason === "markdown_read_only")
          return failure(
            "This document is in read-only backup mode and cannot be edited. Download the original file instead.",
            "read_only",
          );
        if (errorCode === "version_conflict") return changed;
        if (errorCode === "edit_failed")
          return failure(
            "That edit did not match the current document. Read the current version and try again.",
            "edit_failed",
          );
        if (errorCode === "too_large")
          return failure(
            "The document exceeds the collaborative Doc size limit.",
            "too_large",
          );
      }
      return denied;
    }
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
