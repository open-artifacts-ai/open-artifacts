import {
  AI_TOOL_SEARCH_FLAG,
  AI_WORKSPACE_READS_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  type DataDoc,
  ESIGNING_FLAG,
  GetArtifactResultSchema,
  HOSTED_AI_FLAG,
  KNOWLEDGE_GRAPH_FLAG,
  PdfExportResultSchema,
  parseGithubRepoFullName,
  R,
  type RuntimeFlags,
  STREAMS_FLAG,
} from "@oa/shared";
import type { Env } from "../env.js";
import { appOrigin } from "../http/errors.js";
import { createMemoryServer } from "../mcp/memory-server.js";
import { createServer } from "../mcp/server.js";
import { READ_TOOLS } from "../mcp/write-tools.js";
import { authorizePage, recheck } from "../page-reads/index.js";
import { readVersionFile } from "../services/artifacts.js";
import { canAccessGithubRepo, getGithubRepo } from "../services/github.js";
import { githubReadsConfigured } from "../services/github-app.js";
import { spacesOn } from "../services/spaces.js";
import { assistant } from "./assistant-stub.js";
import { currentAuthor } from "./author-access.js";
import { rememberComments } from "./comment-edit.js";
import { consumeRecord, rememberRecord } from "./data-authoring.js";
import { assistantGithubRevision } from "./github-grant.js";
import type { ImageResult } from "./images.js";
import { callRegisteredTool } from "./mcp-handler.js";
import { forgetEmptyRecord, rememberEmptyRecord } from "./record-create.js";
import type { CatalogTool } from "./tool-catalog.js";
import {
  framedSlice,
  frameUntrustedContent,
  type HostedAiToolContext,
  type HostedAiToolOutcome,
  truncatedToolText,
  wrapUntrustedContent,
} from "./tools.js";

// Classify the result as well as the operation. New reads that mint download
// credentials or require a distinct session need a safe result adapter first.
const graphReads = new Set([
  "get_backlinks",
  "list_entities",
  "get_entity_timeline",
]);
const pageReads = new Set([
  "get_backlinks",
  "download_pdf",
  "get_artifact",
  "get_comment_picture",
  "list_comments",
  "list_versions",
  "design_inspect",
  "artifact_data_get",
  "artifact_data_list",
  "artifact_data_query",
  "signing_status",
]);
const core = new Set([
  "get_artifact",
  "get_comment_picture",
  "list_comments",
  "list_artifacts",
  "search_artifacts",
]);
const githubReads = new Set([
  "github_get_pr",
  "github_get_file",
  "github_get_checks",
  "github_list_releases",
  "github_get_diff",
]);
export function usesMcpRead(name: string) {
  return (
    name === "load_memory" ||
    (READ_TOOLS.has(name) &&
      (githubReads.has(name) ||
        graphReads.has(name) ||
        pageReads.has(name) ||
        core.has(name) ||
        [
          "list_spaces",
          "get_folder",
          "suggest_folder",
          "stream_health",
          "list_user_decisions",
          "memory_search",
          "memory_read",
        ].includes(name)))
  );
}

function available(
  env: Env,
  flags: RuntimeFlags,
  name: string,
  grant?: string,
) {
  if (
    !flags[HOSTED_AI_FLAG] ||
    !flags[AI_TOOL_SEARCH_FLAG] ||
    !usesMcpRead(name)
  )
    return false;
  if (
    name === "load_memory" ||
    name === "memory_search" ||
    name === "memory_read"
  )
    return flags["memory.enabled"];
  if (core.has(name)) return true;
  if (!flags[AI_WORKSPACE_READS_FLAG]) return false;
  if (graphReads.has(name)) return flags[KNOWLEDGE_GRAPH_FLAG];
  if (githubReads.has(name)) return !!grant && githubReadsConfigured(env);
  switch (name) {
    case "list_spaces":
      return spacesOn(env);
    case "stream_health":
      return !!env.STREAM_HUB && flags[STREAMS_FLAG];
    case "design_inspect":
      return flags["design.enabled"];
    case "download_pdf":
      return !!env.ASSISTANT_AGENT;
    case "signing_status":
      return flags[ESIGNING_FLAG];
    default:
      return true;
  }
}
export function localReadAvailable(
  env: Env,
  flags: RuntimeFlags,
  t: CatalogTool,
  grant?: string,
) {
  return (
    (t.registry === "mcp" || t.registry === "memory") &&
    available(env, flags, t.name, grant)
  );
}

const denied: HostedAiToolOutcome = {
  ok: false,
  output: {
    error: "unavailable",
    message: "Check the tool arguments and your access to this item.",
  },
};

// Codes only: the tool's own words may repeat what a page or a caller wrote.
const readErrors: Record<string, string> = {
  stale_cursor:
    "The page changed, or the call differs from the one that returned this cursor. Read again without cursor.",
  bad_request:
    "Check the range. Use startLine or offset, not both and not past the end. find and cursor take neither. Only text files up to 1 MB have ranges.",
};

/** Page metadata, with as many bundle files as fit beside a window of text. */
function pageMetadata(page: Record<string, unknown>) {
  const { version } = GetArtifactResultSchema.pick({ version: true }).parse(
    page,
  );
  const files = [...version.files];
  for (;;) {
    const filesOmitted = version.files.length - files.length;
    const text = JSON.stringify({
      ...page,
      version: {
        ...version,
        files,
        ...(filesOmitted ? { filesOmitted } : {}),
      },
    });
    if (text.length <= 12_000 || !files.length) return text;
    files.length = Math.floor(files.length * 0.75);
  }
}

async function readImage(
  ctx: HostedAiToolContext,
  id: string,
  caller: HostedAiToolContext["caller"],
  verify: () => Promise<void>,
  value: Record<string, unknown>,
  args: Record<string, unknown>,
) {
  const { version } = GetArtifactResultSchema.parse(value);
  if (version.format !== "image") return;
  // Never send SVG source to the model as text, even when the ordinary
  // MCP result includes a text representation of the image.
  for (const key of [
    "content",
    "window",
    "matches",
    "returnedMatches",
    "search",
    "nextCursor",
  ])
    delete value[key];
  if (args.includeContent === false) return;
  const file = version.files.find(
    (f) => f.path === (args.path ?? version.entry),
  );
  if (!file) return;
  return ctx.images.attach(
    `page ${id} version ${version.version}`,
    file.contentType,
    file.size,
    async () => {
      const { body, contentType } = await readVersionFile(
        ctx.env,
        caller,
        id,
        version.version,
        file.path,
      );
      if (body.size !== file.size || contentType !== file.contentType) {
        await body.body.cancel();
        throw new Error("Image metadata mismatch.");
      }
      return body.body;
    },
    verify,
  );
}

export async function executeMcpRead(
  ctx: HostedAiToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  try {
    if (name === "artifact_data_get") {
      forgetEmptyRecord(ctx);
      consumeRecord(ctx);
    }
    const { env, agent, exec } = ctx;
    const { fresh, flags } = await currentAuthor(ctx);
    const grant = ctx.githubGrant;
    if (!available(env, flags, name, grant)) return denied;
    const external = githubReads.has(name);
    const repo =
      external && typeof args.repo === "string"
        ? parseGithubRepoFullName(args.repo)
        : null;
    if (external && !repo) return denied;
    const user = fresh.user;

    // Backlinks scope both page checks to the MCP artifactId. The graph
    // service filters linked pages, comments and entities for this caller.
    const target = name === "get_backlinks" ? args.artifactId : args.id;
    const id = typeof target === "string" ? target : "";
    const page = pageReads.has(name)
      ? await authorizePage(env, fresh.caller, id, "view")
      : null;
    if (page?.sealed) return denied;
    const options = {
      env,
      user,
      agent,
      // Internal calls are metered by the turn. Do not record an OAuth
      // client session or credit an external MCP activation.
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
      exec,
      credential: {
        kind: "assistant_read" as const,
        userId: user.id,
        sessionEpoch: fresh.sessionEpoch,
      },
    };
    const server =
      name === "load_memory"
        ? createMemoryServer({
            ...options,
            caller: fresh.caller,
            tokenScope: "read",
          })
        : createServer({
            ...options,
            assistantGithubGrant: external ? grant : undefined,
            sessionEpoch: fresh.sessionEpoch,
          });
    let code = "";
    const result = await callRegisteredTool(server, name, args, (c) => {
      code = c;
    });
    if (!result) {
      const message = name === "get_artifact" ? readErrors[code] : undefined;
      return message ? { ok: false, output: { error: code, message } } : denied;
    }
    const comments =
      name === "get_comment_picture" ||
      name === "list_comments" ||
      (name === "design_inspect" && args.includeComments === true);
    // Re-mint at each release boundary, including after image bytes arrive.
    const reauthorize = async () => {
      const current = await currentAuthor(ctx);
      if (
        !available(env, current.flags, name, grant) ||
        current.fresh.sessionEpoch !== fresh.sessionEpoch
      )
        throw new Error("Read no longer authorized.");
      if (
        repo &&
        (!(await canAccessGithubRepo(
          env,
          current.fresh.user,
          await getGithubRepo(env, repo),
        )) ||
          (await assistantGithubRevision(
            env,
            current.fresh.user,
            current.flags,
          )) !== grant)
      )
        throw new Error("Repository access changed.");
      if (page)
        await recheck(
          env,
          id,
          current.fresh.caller,
          comments ? "comments.enabled" : "view",
        );
      return current;
    };
    const current = await reauthorize();
    const verify = async () => {
      await reauthorize();
    };

    // Keep the response structured and bounded. MCP text blocks can contain
    // signed download links, client instructions and base64 previews.
    if (name === "download_pdf") {
      const parsed = PdfExportResultSchema.safeParse(result.structuredContent);
      if (!parsed.success || parsed.data.artifactId !== id) return denied;
      const { url: _, ...selection } = parsed.data;
      const receipt = await assistant(env, user.id).rememberPdf(user.id, {
        ...selection,
        epoch: fresh.sessionEpoch,
      });
      if (!receipt) return denied;
      await verify();
      return {
        ok: true,
        output: {
          content: wrapUntrustedContent(
            name,
            JSON.stringify({
              ...selection,
              url: appOrigin(env) + R.aiPdf(receipt),
              access:
                "Only the requesting member can download while signed in.",
            }),
          ),
        },
      };
    }
    const data: Record<string, unknown> = {
      ...(result.structuredContent as Record<string, unknown> | undefined),
    };
    delete data.notices;
    // A historical answer is evidence, never authority for a new action.
    if (name === "list_user_decisions" && Array.isArray(data.entries)) {
      data.entries = data.entries.map(({ yes: _, ...entry }) => entry);
    }
    let image: ImageResult | undefined;
    if (name === "get_artifact") {
      delete data.downloadUrl;
      image = await readImage(
        ctx,
        id,
        current.fresh.caller,
        verify,
        data,
        args,
      );
    } else if (
      name === "artifact_data_get" &&
      page &&
      typeof args.collection === "string"
    ) {
      Object.assign(
        data,
        rememberRecord(
          ctx,
          id,
          args.collection,
          page.artifact.currentVersion,
          data.doc as DataDoc | null,
          current.flags,
          current.fresh.sessionEpoch,
        ),
      );
      if (
        data.doc === null &&
        typeof args.docId === "string" &&
        (await rememberEmptyRecord(
          ctx,
          page,
          args.collection,
          args.docId,
          current,
        ))
      ) {
        await verify();
        data.pageVersion = page.artifact.currentVersion;
      }
    } else if (name === "get_comment_picture" || name === "design_inspect") {
      const preview = result.content.find((c) => c.type === "image");
      if (preview) {
        const bytes = Buffer.from(preview.data, "base64");
        const stream = new Response(bytes).body;
        if (!stream) return denied;
        image = await ctx.images.attach(
          `preview for ${id}`,
          preview.mimeType,
          bytes.length,
          stream,
          verify,
        );
      }
    }
    // attach() treats a failed recheck as a skipped image. Withhold the
    // associated metadata as well if access changed during the fetch.
    if (image && !image.attached) await verify();
    if (!image && !result.structuredContent) return denied;
    if (name === "get_artifact") {
      const {
        content,
        window,
        matches,
        returnedMatches,
        search,
        nextCursor,
        ...page
      } = GetArtifactResultSchema.loose().parse(data);
      return {
        ok: true,
        windowed: true,
        output: {
          page: wrapUntrustedContent(name, pageMetadata(page)),
          ...framedSlice(name, {
            content,
            window,
            matches,
            returnedMatches,
            search,
            nextCursor,
          }),
          image,
        },
      };
    }
    const encoded = JSON.stringify(data);
    const nextCursor =
      typeof data.nextCursor === "string" && data.nextCursor.length <= 1024
        ? data.nextCursor
        : undefined;
    const { content, clipped } = frameUntrustedContent(name, encoded);
    const output = {
      content,
      nextCursor,
      image,
    };
    const cut = JSON.stringify(output).length > 23000;
    if (cut)
      output.content = wrapUntrustedContent(
        name,
        truncatedToolText(encoded, 9000),
      );
    else if (name === "list_comments" && !clipped)
      rememberComments(ctx, id, current.fresh.sessionEpoch, data.threads);
    return clipped || cut
      ? { ok: true, output, full: { source: name, data } }
      : { ok: true, output };
  } catch {
    if (name === "artifact_data_get") {
      forgetEmptyRecord(ctx);
      consumeRecord(ctx);
    }
    return denied;
  }
}
