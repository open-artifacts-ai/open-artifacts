import {
  AskInputSchema,
  anchorInputSchema,
  DOC_ENTRY,
  EditDocBodySchema,
  type HostedAiStatusPhase,
  IdSchema,
  type ListQuery,
  LoadMemoryInputSchema,
  type Member,
  MemoryReadInputSchema,
  MemorySearchInputSchema,
  MemorySearchScopeSchema,
  PublishInputSchema,
  SaveMemoryInputSchema,
  viewerPath,
} from "@oa/shared";
import { z } from "zod";
import { canConnect } from "../auth/agents.js";
import { canCtx, capOfCaller } from "../auth/authz.js";
import { can, capsReads, isGuestRole } from "../auth/policy.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import {
  authorizePage,
  type RequestCaller,
  readLiveDocText,
} from "../page-reads/index.js";
import { toRuntimeApiError } from "../runtime/do.js";
import type { AgentAttr } from "../services/agent-usage.js";
import {
  getSummary,
  list,
  listVersions,
  publish,
  readVersionFile,
} from "../services/artifacts.js";
import {
  addReply,
  addThread,
  type CommentViewer,
  type CommentWho,
  listComments,
  listThread,
} from "../services/comments.js";
import { editDoc } from "../services/doc-edit.js";
import {
  loadMemory,
  memoryRead,
  memorySearch,
  saveMemory,
} from "../services/memory.js";
import { htmlToText } from "../services/page-text.js";
import { search } from "../services/search.js";
import type { AiToolDefinition } from "./workers-ai.js";

/**
 * Strict allowlist of internal OA tools exposed to the hosted built-in agent (#5211).
 * Destructive and outward-sharing actions (delete, share, unshare, public visibility,
 * purge, member management) are NEVER registered and are explicitly refused on dispatch.
 */
export const HOSTED_AI_ALLOWED_TOOLS = [
  "get_artifact",
  "list_artifacts",
  "search_artifacts",
  "publish_artifact",
  "edit_doc",
  "list_comments",
  "add_comment",
  "load_memory",
  "memory_search",
  "memory_read",
  "save_memory",
] as const;

export type HostedAiToolName = (typeof HOSTED_AI_ALLOWED_TOOLS)[number];

const ALLOWED_SET: ReadonlySet<string> = new Set(HOSTED_AI_ALLOWED_TOOLS);

/** Max UTF-8 chars of inline content returned per tool result to keep context bounded. */
const MAX_TOOL_CONTENT_CHARS = 16_000;
const MAX_TOOL_RESULT_CHARS = 24_000;

const TEXT_TYPE =
  /^(text\/|application\/(json|javascript|ecmascript|xml|x-yaml|yaml|toml|x-sh|sql|graphql)\b|image\/svg\+xml\b|[a-z]+\/[\w.-]+\+(json|xml)\b)/i;
const HTML_TYPE = /^text\/html\b/i;

export type HostedAiToolSideEffects = {
  postedComments: Array<{
    artifactId: string;
    threadId: string;
    commentId: string;
  }>;
  published: Array<{
    id: string;
    version: number;
    url: string;
  }>;
  editedDocs: Array<{
    id: string;
    version: number;
  }>;
};

export type HostedAiToolContext = {
  env: Env;
  user: Member;
  caller: RequestCaller;
  agent: AgentAttr;
  exec?: Pick<ExecutionContext, "waitUntil">;
  /** Optional default page id (e.g. the page the user is asking on). */
  artifactId?: string;
  /** Optional default thread id (e.g. the comment thread that mentioned @Assistant). */
  threadId?: string;
  /** Mutable tracker for side effects recorded during the turn. */
  effects: HostedAiToolSideEffects;
};

export type HostedAiToolOutcome = {
  ok: boolean;
  output: Record<string, unknown>;
};

/** Maps each allowed tool to a user-facing live status phase and label. */
export function statusForTool(toolName: string): {
  phase: HostedAiStatusPhase;
  label: string;
} {
  switch (toolName) {
    case "load_memory":
    case "memory_search":
    case "memory_read":
      return { phase: "searching_memory", label: "Searching memory..." };
    case "save_memory":
      return { phase: "searching_memory", label: "Saving to memory..." };
    case "get_artifact":
    case "list_comments":
      return { phase: "reading_page", label: "Reading page..." };
    case "list_artifacts":
    case "search_artifacts":
      return { phase: "searching_workspace", label: "Searching workspace..." };
    case "edit_doc":
    case "publish_artifact":
      return { phase: "editing_page", label: "Editing page..." };
    case "add_comment":
      return { phase: "commenting", label: "Posting reply..." };
    default:
      return { phase: "thinking", label: "Thinking..." };
  }
}

/** Wraps untrusted user/document content so the model treats it strictly as data. */
export function wrapUntrustedContent(source: string, text: string): string {
  const clipped =
    text.length > MAX_TOOL_CONTENT_CHARS
      ? `${text.slice(0, MAX_TOOL_CONTENT_CHARS)}\n[truncated]`
      : text;
  const safeSource = source.replace(/["<>]/g, "");
  return `<untrusted_content source="${safeSource}">\n${clipped}\n</untrusted_content>`;
}

/** OpenAI-compatible JSON schemas for the 11 allowlisted internal OA tools. */
export function hostedAiToolDefinitions(): AiToolDefinition[] {
  return [
    {
      type: "function",
      function: {
        name: "get_artifact",
        description:
          "Read a page's metadata and text content under the invoking user's permissions.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Page ID." },
            version: {
              type: "integer",
              minimum: 1,
              description: "Optional revision number (defaults to latest).",
            },
            path: {
              type: "string",
              description: "Optional file path inside the bundle.",
            },
            includeContent: {
              type: "boolean",
              description: "Include inline text content (default true).",
            },
            view: {
              type: "string",
              enum: ["raw", "text"],
              description: "Use 'text' to extract readable text from HTML.",
            },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_artifacts",
        description:
          "List pages the invoking user can read in their workspace.",
        parameters: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 50 },
            cursor: { type: "string" },
            format: { type: "string" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "search_artifacts",
        description:
          "Search readable pages in the invoking user's workspace by keyword.",
        parameters: {
          type: "object",
          properties: {
            q: { type: "string", description: "Search query." },
            limit: { type: "integer", minimum: 1, maximum: 25 },
            cursor: { type: "string" },
          },
          required: ["q"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "publish_artifact",
        description:
          "Create a new page or publish a new revision of an existing editable page. Never sets public visibility autonomously.",
        parameters: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "Existing page ID to update (omit to create v1).",
            },
            title: { type: "string" },
            description: { type: "string" },
            format: {
              type: "string",
              enum: ["doc", "markdown", "html", "code"],
            },
            content: { type: "string" },
            message: { type: "string", description: "Short change summary." },
            visibility: {
              type: "string",
              enum: ["private", "team"],
              description: "Only 'private' or 'team' is allowed autonomously.",
            },
            spaceId: { type: "string" },
            folderId: { type: "string" },
            expectedVersion: { type: "integer", minimum: 1 },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "edit_doc",
        description:
          "Apply structured edits or tracked suggestions to a collaborative Live Doc.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Live Doc page ID." },
            ops: {
              type: "array",
              items: { type: "object" },
              description: "Doc edit operations.",
            },
            expectedVersion: { type: "integer", minimum: 1 },
            suggest: {
              type: "boolean",
              description: "Propose changes as tracked suggestions.",
            },
            message: { type: "string" },
          },
          required: ["id", "ops"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_comments",
        description: "List comment threads on a readable page.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Page ID." },
            threadId: {
              type: "string",
              description: "Optional single thread ID to read.",
            },
            status: {
              type: "string",
              enum: ["open", "resolved", "all"],
            },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "add_comment",
        description:
          "Post a reply in a comment thread, open a new comment thread, or post an Ask card for a user decision.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Page ID." },
            threadId: {
              type: "string",
              description: "Thread ID to reply to (omit for a new thread).",
            },
            body: { type: "string", description: "Comment text." },
            anchor: {
              type: "object",
              description:
                "Anchor when starting a new thread (default { kind: 'note' }).",
            },
            ask: {
              type: "object",
              description:
                "Optional Ask card payload ({ question, options, to, recommended }).",
            },
          },
          required: ["id", "body"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "load_memory",
        description:
          "Load the invoking user's private sealed memory (global always-on rules, global index, and optional project notes).",
        parameters: {
          type: "object",
          properties: {
            project: { type: "string" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "memory_search",
        description:
          "Search the invoking user's private memory and readable workspace decisions, threads, and revisions.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            project: { type: "string" },
            scopes: {
              type: "array",
              items: {
                type: "string",
                enum: [...MemorySearchScopeSchema.options],
              },
            },
            limit: { type: "integer", minimum: 1, maximum: 20 },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "memory_read",
        description:
          "Read a private memory note, readable page excerpt, or thread/decision by ID.",
        parameters: {
          type: "object",
          properties: {
            kind: {
              type: "string",
              enum: ["memory", "artifact", "thread", "decision"],
            },
            id: { type: "string" },
            artifactId: { type: "string" },
            threadId: { type: "string" },
            commentId: { type: "string" },
            fromLine: { type: "integer", minimum: 1 },
            maxLines: { type: "integer", minimum: 1, maximum: 400 },
          },
          required: ["kind"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "save_memory",
        description:
          "Save or update a note in the invoking user's private Memory. Setting alwaysOn: true creates a tap-confirm Ask card for the user and never activates always-on silently.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string" },
            project: { type: "string" },
            title: { type: "string" },
            summary: { type: "string" },
            body: { type: "string" },
            alwaysOn: { type: "boolean" },
            expectedVersion: { type: "integer", minimum: 1 },
            sources: { type: "array", items: { type: "object" } },
            ttl: { type: "string" },
          },
          required: ["title", "summary", "body"],
          additionalProperties: false,
        },
      },
    },
  ];
}

const GetArtifactArgs = z.strictObject({
  id: IdSchema,
  version: z.number().int().min(1).optional(),
  path: z.string().min(1).max(256).optional(),
  includeContent: z.boolean().optional(),
  view: z.enum(["raw", "text"]).optional(),
});

const ListArtifactsArgs = z.strictObject({
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().optional(),
  format: z.string().optional(),
});

const SearchArtifactsArgs = z.strictObject({
  q: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(25).optional(),
  cursor: z.string().optional(),
});

const ListCommentsArgs = z.strictObject({
  id: IdSchema,
  threadId: IdSchema.optional(),
  status: z.enum(["open", "resolved", "all"]).optional(),
});

const AddCommentArgs = z.strictObject({
  id: IdSchema,
  threadId: IdSchema.optional(),
  body: z.string().trim().min(1).max(2000),
  anchor: anchorInputSchema.optional(),
  ask: AskInputSchema.optional(),
});

function commentAccessContext(
  ctx: HostedAiToolContext,
  moderator: boolean,
): { viewer: CommentViewer; who: CommentWho } {
  const viewer: CommentViewer = {
    agent: ctx.agent,
    userId: ctx.user.id,
    short: null,
    guest: isGuestRole(ctx.user.role),
    capped: capsReads(capOfCaller(ctx.caller)),
    moderator,
    caller: ctx.caller,
  };
  const who: CommentWho = {
    kind: "user",
    id: ctx.user.id,
    agent: ctx.agent,
  };
  return { viewer, who };
}

function formatError(e: unknown): HostedAiToolOutcome {
  const api = e instanceof ApiError ? e : toRuntimeApiError(e);
  if (api) {
    return {
      ok: false,
      output: {
        error: api.code,
        message: api.message,
        ...(api.details !== undefined ? { details: api.details } : {}),
      },
    };
  }
  if (e instanceof z.ZodError) {
    return {
      ok: false,
      output: {
        error: "bad_request",
        message: "Invalid tool arguments.",
        issues: e.issues.slice(0, 5).map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      },
    };
  }
  return {
    ok: false,
    output: {
      error: "tool_failed",
      message: e instanceof Error ? e.message : "Tool execution failed.",
    },
  };
}

/**
 * Executes an allowlisted internal OA tool strictly under the invoking user's
 * real identity, membership, and ACLs (#5211). Never bypasses authorization.
 */
export async function executeHostedAiTool(
  ctx: HostedAiToolContext,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  if (!ALLOWED_SET.has(toolName)) {
    return {
      ok: false,
      output: {
        error: "tool_forbidden",
        message: `Tool "${toolName}" is not permitted for autonomous execution. Ask the user with an Ask card for destructive or outward-sharing actions.`,
      },
    };
  }

  try {
    const name = toolName as HostedAiToolName;
    switch (name) {
      case "get_artifact": {
        const input = GetArtifactArgs.parse(rawArgs);
        const proof = await authorizePage(
          ctx.env,
          ctx.caller,
          input.id,
          "view",
        );
        const page = await getSummary(ctx.env, proof);
        const v = input.version ?? page.currentVersion;
        const [ver] = await listVersions(ctx.env, ctx.caller, input.id, v + 1);
        if (!ver || ver.version !== v) {
          throw new ApiError("not_found", "Not found");
        }
        const path = input.path ?? ver.entry;
        const file = ver.files.find((f) => f.path === path);
        let content: string | undefined;
        if (input.includeContent !== false && file) {
          if (
            page.format === "doc" &&
            v === page.currentVersion &&
            path === DOC_ENTRY
          ) {
            const live = await readLiveDocText(ctx.env, proof);
            if (live !== null) {
              content = wrapUntrustedContent(`doc:${page.id}`, live);
            }
          }
          if (content === undefined && TEXT_TYPE.test(file.contentType)) {
            const rawText = await (
              await readVersionFile(ctx.env, ctx.caller, input.id, v, path)
            ).body.text();
            const text =
              input.view === "text" && HTML_TYPE.test(file.contentType)
                ? htmlToText(rawText)
                : rawText;
            content = wrapUntrustedContent(`page:${page.id}/${path}`, text);
          }
        }
        return {
          ok: true,
          output: {
            id: page.id,
            title: page.title,
            format: page.format,
            version: v,
            visibility: page.visibility,
            url: appOrigin(ctx.env) + viewerPath(page.id),
            ...(content !== undefined ? { content } : {}),
          },
        };
      }

      case "list_artifacts": {
        const input = ListArtifactsArgs.parse(rawArgs);
        const result = await list(
          ctx.env,
          ctx.caller,
          { limit: input.limit ?? 20, cursor: input.cursor } as ListQuery,
          { excludeMemory: true, maxBytes: 12_000 },
        );
        return {
          ok: true,
          output: {
            items: result.items.map((item) => ({
              id: item.id,
              title: item.title,
              format: item.format,
              currentVersion: item.currentVersion,
              visibility: item.visibility,
            })),
            nextCursor: result.nextCursor,
          },
        };
      }

      case "search_artifacts": {
        const input = SearchArtifactsArgs.parse(rawArgs);
        const result = await search(
          ctx.env,
          ctx.caller,
          input.q,
          input.cursor,
          input.limit ?? 10,
          undefined,
          undefined,
          { excludeMemory: true, maxBytes: 12_000 },
        );
        return {
          ok: true,
          output: {
            items: result.items.map((hit) => ({
              id: hit.id,
              title: hit.title,
              format: hit.format,
              snippet: hit.snippet
                ? wrapUntrustedContent(`search:${hit.id}`, hit.snippet)
                : undefined,
            })),
            nextCursor: result.nextCursor,
          },
        };
      }

      case "publish_artifact": {
        // Never allow autonomous public visibility escalation!
        if (rawArgs.visibility === "public") {
          return {
            ok: false,
            output: {
              error: "tool_forbidden",
              message:
                "Autonomous public publishing is forbidden. Publish as 'private' or 'team' and post an Ask card if the user should make it public.",
            },
          };
        }
        const parsed = PublishInputSchema.parse({
          ...rawArgs,
          ...(rawArgs.visibility === undefined && rawArgs.id === undefined
            ? { visibility: "private" }
            : {}),
        });
        if (parsed.visibility === "public") {
          return {
            ok: false,
            output: {
              error: "tool_forbidden",
              message: "Autonomous public publishing is forbidden.",
            },
          };
        }
        const res = await publish(
          ctx.env,
          ctx.user,
          parsed,
          ctx.agent,
          ctx.exec,
          "any",
        );
        ctx.effects.published.push({
          id: res.id,
          version: res.version,
          url: res.url,
        });
        return {
          ok: true,
          output: {
            id: res.id,
            version: res.version,
            url: res.url,
            ...(res.warning ? { warning: res.warning } : {}),
          },
        };
      }

      case "edit_doc": {
        const { id, ...rest } = rawArgs;
        const docId = IdSchema.parse(id);
        const body = EditDocBodySchema.parse(rest);
        const res = await editDoc(
          ctx.env,
          ctx.user,
          ctx.agent,
          docId,
          body,
          ctx.exec,
        );
        ctx.effects.editedDocs.push({ id: docId, version: res.version });
        return {
          ok: true,
          output: res as unknown as Record<string, unknown>,
        };
      }

      case "list_comments": {
        const input = ListCommentsArgs.parse(rawArgs);
        const proof = await authorizePage(
          ctx.env,
          ctx.caller,
          input.id,
          "comments.read",
        );
        if (proof.artifact.comments !== 1) {
          throw new ApiError("comments_off", "Comments are off for this page.");
        }
        const moderator = can(
          proof.level,
          "comments.moderate",
          canCtx(ctx.caller, proof.artifact),
        );
        const { viewer } = commentAccessContext(ctx, moderator);
        const rawList = input.threadId
          ? await listThread(ctx.env, input.id, viewer, input.threadId)
          : await listComments(ctx.env, proof, input.status ?? "all", viewer);
        return {
          ok: true,
          output: {
            open: rawList.open,
            truncated: rawList.truncated,
            threads: rawList.threads.slice(0, 20).map((t) => ({
              id: t.id,
              status: t.status,
              comments: t.comments.slice(0, 25).map((c) => ({
                id: c.id,
                author: c.author.name,
                authorKind: c.author.kind,
                createdAt: c.createdAt,
                body: wrapUntrustedContent(`comment:${c.id}`, c.body),
                ...(c.ask
                  ? {
                      ask: {
                        question: c.ask.question,
                        closed: c.ask.closed,
                        answer: c.ask.answer ?? null,
                      },
                    }
                  : {}),
              })),
            })),
          },
        };
      }

      case "add_comment": {
        const input = AddCommentArgs.parse(rawArgs);
        const proof = await authorizePage(
          ctx.env,
          ctx.caller,
          input.id,
          "comments.write",
        );
        if (proof.artifact.comments !== 1) {
          throw new ApiError("comments_off", "Comments are off for this page.");
        }
        const moderator = can(
          proof.level,
          "comments.moderate",
          canCtx(ctx.caller, proof.artifact),
        );
        const { viewer, who } = commentAccessContext(ctx, moderator);
        const after = {
          version: proof.artifact.currentVersion,
          ...(ctx.exec ? { ctx: ctx.exec } : {}),
        };
        if (input.threadId) {
          const reply = await addReply(
            ctx.env,
            input.id,
            input.threadId,
            who,
            viewer,
            input.body,
            { ...(input.ask ? { ask: input.ask } : {}) },
            { moderator, after },
          );
          ctx.effects.postedComments.push({
            artifactId: input.id,
            threadId: input.threadId,
            commentId: reply.id,
          });
          return {
            ok: true,
            output: {
              threadId: input.threadId,
              commentId: reply.id,
              ...(reply.ask ? { askId: reply.id } : {}),
            },
          };
        }
        const thread = await addThread(
          ctx.env,
          proof.artifact,
          who,
          viewer,
          {
            anchor: input.anchor ?? { kind: "note" },
            body: input.body,
            ...(input.ask ? { ask: input.ask } : {}),
          },
          { moderator, after },
        );
        const firstComment = thread.comments[0];
        if (firstComment) {
          ctx.effects.postedComments.push({
            artifactId: input.id,
            threadId: thread.id,
            commentId: firstComment.id,
          });
        }
        return {
          ok: true,
          output: {
            threadId: thread.id,
            commentId: firstComment?.id,
            ...(firstComment?.ask ? { askId: firstComment.id } : {}),
          },
        };
      }

      case "load_memory": {
        if (!canConnect(ctx.user)) {
          throw new ApiError(
            "forbidden",
            "Private memory is only available to active workspace members.",
          );
        }
        const input = LoadMemoryInputSchema.parse(rawArgs);
        const res = await loadMemory(ctx.env, ctx.user, input, ctx.exec);
        return {
          ok: true,
          output: res as unknown as Record<string, unknown>,
        };
      }

      case "memory_search": {
        if (!canConnect(ctx.user)) {
          throw new ApiError(
            "forbidden",
            "Memory search is only available to active workspace members.",
          );
        }
        const input = MemorySearchInputSchema.parse(rawArgs);
        const res = await memorySearch(ctx.env, ctx.caller, input, {
          allowWorkspace: true,
        });
        return {
          ok: true,
          output: res as unknown as Record<string, unknown>,
        };
      }

      case "memory_read": {
        if (!canConnect(ctx.user)) {
          throw new ApiError(
            "forbidden",
            "Memory read is only available to active workspace members.",
          );
        }
        const input = MemoryReadInputSchema.parse(rawArgs);
        const res = await memoryRead(ctx.env, ctx.caller, input, ctx.exec, {
          agent: ctx.agent,
          allowWorkspace: true,
        });
        return {
          ok: true,
          output: res as unknown as Record<string, unknown>,
        };
      }

      case "save_memory": {
        if (!canConnect(ctx.user)) {
          throw new ApiError(
            "forbidden",
            "Private memory is only available to active workspace members.",
          );
        }
        const input = SaveMemoryInputSchema.parse(rawArgs);
        // Preserves user-only scoping and alwaysOn tap-confirm Ask card protection:
        // saveMemory leaves always_on = 0 and posts a confirmation Ask card whenever alwaysOn: true.
        const res = await saveMemory(
          ctx.env,
          ctx.user,
          input,
          ctx.agent,
          ctx.exec,
          { caller: ctx.caller },
        );
        return {
          ok: true,
          output: res as unknown as Record<string, unknown>,
        };
      }
    }
  } catch (e) {
    return formatError(e);
  }
}

/** Serializes a tool result into a bounded JSON string safe for model tool messages. */
export function serializeToolResult(outcome: HostedAiToolOutcome): string {
  const json = JSON.stringify(outcome);
  if (json.length <= MAX_TOOL_RESULT_CHARS) return json;
  return JSON.stringify({
    ok: outcome.ok,
    truncated: true,
    preview: json.slice(0, MAX_TOOL_RESULT_CHARS - 200),
  });
}
