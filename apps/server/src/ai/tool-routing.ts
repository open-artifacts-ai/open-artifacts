import {
  AI_CONNECTORS_FLAG,
  AI_GUARDED_AUTHORING_FLAG,
  AI_TOOL_SEARCH_FLAG,
  HOSTED_AI_FLAG,
  type RuntimeFlags,
} from "@oa/shared";
import { STAGE_MEMORY_PROPOSALS_TOOL } from "../mcp/tool-defs.js";
import { docsAvailable } from "../services/docs-available.js";
import { spacesOn } from "../services/spaces.js";
import { accessAvailable } from "./access.js";
import { accessInputs, isAccessName } from "./access-target.js";
import { removeSlotInput, withdrawInput } from "./ask-change.js";
import type { assistant } from "./assistant-stub.js";
import { attachInput, attachmentAvailable } from "./attachment.js";
import { currentAuthor } from "./author-access.js";
import { authoringTools } from "./authoring.js";
import { busToolDefinition, isBusRead } from "./bus-reads.js";
import { roleAvailable } from "./bus-role.js";
import { undoInput } from "./design-undo.js";
import { instanceConfigToolDefinitions } from "./instance-config-tools.js";
import { commentToolAvailable } from "./mcp-comment-tools.js";
import { designCreationTool } from "./mcp-design-create.js";
import { memoryStageAvailable } from "./mcp-memory.js";
import { localReadAvailable, usesMcpRead } from "./mcp-reads.js";
import { forgetAvailable } from "./memory-forget.js";
import { isMove, movePreviewTool } from "./move-preview.js";
import { recordCreationTool } from "./record-create.js";
import { deleteInput } from "./record-delete.js";
import { restoreAvailable } from "./restore.js";
import { signatureAvailable } from "./signature-preview.js";
import { slideDescription, slidesOn } from "./slide-authoring.js";
import {
  type CatalogTool,
  connectorSource,
  isInline,
  oaInventory,
  reservedNames,
  schemaFor,
  wireParameters,
} from "./tool-catalog.js";
import {
  CALL_TOOL,
  CallInput,
  discoveryTools,
  SEARCH_TOOLS,
  SearchInput,
  searchTools,
} from "./tool-search.js";
import {
  GET_ARTIFACT_SUMMARY,
  type HostedAiToolContext,
  hostedAiToolDefinitions,
} from "./tools.js";
import { trashAvailable } from "./trash.js";
import { isTrashOperation } from "./trash-target.js";
import type { AiToolCall, AiToolDefinition } from "./workers-ai.js";
import { workspaceReadTools } from "./workspace-reads.js";

type Agent = ReturnType<typeof assistant>;
export function searchEnabled(flags: RuntimeFlags | null) {
  return !!(flags?.[HOSTED_AI_FLAG] && flags[AI_TOOL_SEARCH_FLAG]);
}

export function localTools(
  ctx: HostedAiToolContext,
  flags: RuntimeFlags | null,
) {
  return [
    ...authoringTools(
      hostedAiToolDefinitions(
        !!ctx.bus,
        ctx.mention?.key,
        ctx.bus?.replace === true && searchEnabled(flags),
      ),
      flags,
    ),
    ...(flags ? workspaceReadTools(ctx.env, flags) : []),
    ...instanceConfigToolDefinitions(flags),
  ];
}

// Only expose tools with an authorized hosted adapter. Report the exact
// parameters accepted by that adapter while guarded writes are migrating.
function localCatalog(
  ctx: HostedAiToolContext,
  flags: RuntimeFlags,
  tools: AiToolDefinition[],
) {
  const { env } = ctx;
  const handlers = new Map(tools.map(({ function: fn }) => [fn.name, fn]));
  const authorized = oaInventory({
    docs: docsAvailable(env, flags),
    spaces: spacesOn(env),
  }).flatMap((t): CatalogTool[] => {
    if (t.registry === "mcp" && isAccessName(t.name)) {
      if (!ctx.agent.hosted || !ctx.artifactId || !accessAvailable(flags))
        return [];
      const name = t.name;
      const action =
        name === "set_visibility"
          ? "change visibility on an unshared page"
          : name === "share_artifact"
            ? "give or change one existing teammate’s direct role on a private page (default Editor)"
            : "remove one existing teammate’s direct role on a private page";
      const description = `Request owner review in a private Inbox to ${action}. Use a separate unfiled page. Never repeat emails, promise a card or claim access changed.`;
      return [
        {
          ...t,
          summary: description,
          description,
          schema: () => schemaFor(accessInputs[name]),
        },
      ];
    }
    if (t.registry === "mcp" && isTrashOperation(t.name)) {
      const folder = t.name.endsWith("folder");
      if (!ctx.agent.hosted || !ctx.artifactId || !trashAvailable(flags))
        return [];
      const move = t.name === "delete_artifact" || t.name === "trash_folder";
      const item = folder
        ? "empty private top-level folder"
        : "private unfiled page other than this task page";
      const description = `Request owner review in Inbox to ${move ? "move" : "restore"} one ${item} ${move ? "to" : "from"} Trash. Use the exact ID. Never claim completion from a proposal.`;
      return [{ ...t, description, summary: description }];
    }
    if (
      t.registry === "mcp" &&
      (t.name === "request_signatures" ||
        t.name === "withdraw_signature_request")
    ) {
      if (!ctx.agent.hosted || !ctx.artifactId || !signatureAvailable(flags))
        return [];
      const description =
        t.name === "request_signatures"
          ? "Request private owner review to freeze this private page revision and post signer emails on the page. Omit parties to read HTML signer hints. Invitations need a second owner decision. Never repeat signer details in replies."
          : "Request private owner review to withdraw one pending signature request on this private page. Sent mail cannot be recalled. Never repeat signer details in replies.";
      return [{ ...t, description, summary: description }];
    }
    if (
      t.registry === "mcp" &&
      (t.name === "attach_artifact" || t.name === "detach_artifact")
    ) {
      const add = t.name === "attach_artifact";
      const description = add
        ? "Request owner review to link an existing private page to the current private page or change a link label. Omit label for an unlabelled new link. Explicit null clears a label. Do not copy private details into replies."
        : "Request owner review to remove a single link on this private page. Keep both pages and all permissions. Do not copy private details into replies.";
      return ctx.agent.hosted && ctx.artifactId && attachmentAvailable(flags)
        ? [
            {
              ...t,
              description,
              summary: description,
              ...(add ? { schema: () => schemaFor(attachInput) } : {}),
            },
          ]
        : [];
    }
    if (
      t.registry === "mcp" &&
      (t.name === "withdraw_ask" || t.name === "remove_ask_slot")
    ) {
      const withdraw = t.name === "withdraw_ask";
      const description = withdraw
        ? "Request private owner review to withdraw one unanswered Assistant Ask on this unshared page. No replacement, answer or notification. Never repeat the private question in your reply."
        : "Request private owner review to remove one slot on this unshared page for an Assistant Ask on the same page. Its thread, answers and other placements remain. Never repeat private content.";
      return ctx.artifactId && restoreAvailable(flags)
        ? [
            {
              ...t,
              description,
              summary: description,
              schema: () =>
                withdraw
                  ? schemaFor(withdrawInput)
                  : schemaFor(removeSlotInput),
            },
          ]
        : [];
    }
    if (t.registry === "mcp" && t.name === "artifact_data_delete") {
      const description =
        "Request one private Inbox decision to delete a single record written by the owner on the current unshared page. First call artifact_data_get in this turn. Pass pageVersion as expectedVersion and doc.updatedAt as expectedUpdatedAt. Only the owner can approve. Do not copy private values into replies.";
      return ctx.artifactId && restoreAvailable(flags)
        ? [
            {
              ...t,
              description,
              summary: description,
              schema: () => schemaFor(deleteInput),
            },
          ]
        : [];
    }
    if (t.registry === "mcp" && t.name === "design_undo") {
      const description =
        "Request an owner-only Inbox review to undo one to eight ordinary labels changed together on this private Design page. Supply the change version and a new UUID requestId. Do not copy labels into replies. Only the owner can approve.";
      return ctx.artifactId && restoreAvailable(flags, "undo")
        ? [
            {
              ...t,
              description,
              summary: description,
              schema: () => schemaFor(undoInput),
            },
          ]
        : [];
    }
    if (t.registry === "mcp" && isMove(t.name))
      return movePreviewTool(ctx, flags, t);
    if (t.registry === "mcp" && t.name === "restore_version") {
      const description =
        "Request a private Inbox review for an earlier version of this unshared personal page. Only the owner can approve publishing a copy. Do not copy private details into replies.";
      return ctx.artifactId && restoreAvailable(flags)
        ? [{ ...t, description, summary: description }]
        : [];
    }
    if (t.registry === "memory" && t.name === "forget_memory") {
      const description =
        "Request a one-use private Inbox review for one saved note. Supply only id and expectedVersion. Only its owner can confirm removal. Do not copy private details into replies.";
      return forgetAvailable(flags)
        ? [{ ...t, description, summary: description }]
        : [];
    }
    if (t.registry === "memory" && t.name === STAGE_MEMORY_PROPOSALS_TOOL) {
      if (!ctx.agent.hosted || !memoryStageAvailable(flags)) return [];
      const description =
        "Stage up to 15 short private suggestions for owner review only when requested. Nothing is saved. Omit provenance and redactionCount. Never send transcripts, file contents or secrets. Do not retry skipped suggestions.";
      return [{ ...t, description, summary: description }];
    }
    if (t.registry === "memory" && t.name === "save_memory")
      return searchEnabled(flags)
        ? [
            {
              ...t,
              summary:
                "Save a private note. Omit project for global or specify a project key. For updates supply id and expectedVersion. Always-on proposals require owner confirmation. Manage active rules in Memory.",
            },
          ]
        : [];
    if (t.registry === "mcp" && t.name === "bus_role_propose") {
      const description =
        "Request one role change for an open agent via your private Inbox. Use the current project's namespace. Only the owner can decide. No confirmation link or immediate change.";
      return roleAvailable(ctx, flags)
        ? [{ ...t, description, summary: description }]
        : [];
    }
    if (isBusRead(t.name) || t.name === "set_status")
      return busToolDefinition(ctx, flags, t);
    if (t.name === "artifact_data_set")
      return recordCreationTool(ctx, flags, t);
    if (t.name === "design_create") return designCreationTool(t, flags);
    if (t.name === "publish_artifact") {
      const summary =
        "Create privately in your personal space. For revisions send id and expectedVersion. Prefer unique edits to the entry with only those fields and optional message. Read again after conflicts. No settings, sharing, automatic filing or imports.";
      if (flags[AI_GUARDED_AUTHORING_FLAG]) {
        const guardedSummary =
          summary +
          " For a complete replacement preserve paths, entry and format. Inline text or base64 only." +
          (slidesOn(flags) ? slideDescription : "");
        return [
          {
            ...t,
            summary: guardedSummary,
            description: guardedSummary,
            // Hosted Assistant executes through executePublish's strict
            // allowlist and has no disk upload transport; keep the MCP-only
            // typed aliases (#6131) out of its advertised schema.
            schema: () => {
              const base = t.schema();
              const baseProps = base.properties as
                | Record<string, unknown>
                | undefined;
              if (!baseProps) return base;
              const {
                fileEntries: _fe,
                uploadId: _uid,
                presenterNotesEntries: _pne,
                ...rest
              } = baseProps;
              return { ...base, properties: rest };
            },
          },
        ];
      }
      const fn = handlers.get(t.name);
      if (!fn) return [];
      const properties = fn.parameters.properties as Record<string, unknown>;
      return [
        {
          ...t,
          summary,
          schema: () => ({
            ...fn.parameters,
            properties: {
              ...properties,
              visibility: { type: "string", enum: ["private"] },
            },
          }),
        },
      ];
    }
    if (t.name === "edit_doc")
      return [
        { ...t, summary: handlers.get(t.name)?.description ?? t.summary },
      ];
    if (t.registry === "mcp" && commentToolAvailable(flags, t.name)) {
      if (t.name === "edit_comment")
        return ctx.artifactId && ctx.threadId
          ? [
              {
                ...t,
                summary:
                  "Correct your own plain comment in this thread. First read it with list_comments using threadId and commentId. No Asks or mentions. Read again before another edit.",
              },
            ]
          : [];
      return [t];
    }
    if (t.name === "download_pdf" && localReadAvailable(env, flags, t))
      return [
        {
          ...t,
          summary:
            "Prepare a PDF download for the signed-in requester only. Works for two hours while page access remains active.",
        },
      ];
    if (t.name === "get_artifact" && localReadAvailable(env, flags, t))
      return [{ ...t, summary: GET_ARTIFACT_SUMMARY }];
    if (usesMcpRead(t.name))
      return localReadAvailable(env, flags, t, ctx.githubGrant) ? [t] : [];
    const fn = handlers.get(t.name);
    if (!fn) return [];
    return [
      {
        ...t,
        summary: fn.description,
        description: fn.description,
        schema: () => fn.parameters,
      },
    ];
  });
  // Project only after the Assistant-specific restrictions above. Keep
  // discovery lazy and leave bus and external connector schemas untouched.
  return authorized.map((t) =>
    t.registry === "mcp" || t.registry === "memory"
      ? { ...t, schema: () => wireParameters(t.schema()) }
      : t,
  );
}

export function turnCatalog(
  ctx: HostedAiToolContext,
  flags: RuntimeFlags,
  servers: { slug: string }[],
  recovery?: {
    needsReconnect?: readonly { slug: string; name: string }[];
    unconnectedPresets?: readonly { presetId: string; name: string }[];
  },
) {
  const tools = localTools(ctx, flags);
  const local = localCatalog(ctx, flags, tools);
  const allowed = new Set(local.map((t) => t.name));
  const inline = new Set(local.filter(isInline).map((t) => t.name));
  const categories = [...new Set(local.map((t) => t.category))].sort();
  const sources = servers.map((s) => connectorSource(s.slug)).sort();
  const needsReconnect = recovery?.needsReconnect ?? [];
  const unconnectedPresets = recovery?.unconnectedPresets ?? [];
  const recoveryConnectors = new Map<string, string>([
    ...needsReconnect.map((c) => [connectorSource(c.slug), c.slug] as const),
    ...unconnectedPresets.map(
      (p) => [connectorSource(p.presetId), p.presetId] as const,
    ),
  ]);
  return {
    allowed,
    inline,
    recoveryConnectors,
    tools: [
      ...local.filter(isInline).map(
        (t): AiToolDefinition => ({
          type: "function",
          function: {
            name: t.name,
            description: t.summary,
            parameters: t.schema(),
          },
        }),
      ),
      ...discoveryTools,
    ],
    lines: [
      `Workspace (oa): ${categories.join(", ")}.`,
      ...(sources.length
        ? [
            `Connected sources: ${sources.join(", ")}. External writes require a decision. After external data, only edits to the current Doc can change the workspace.`,
          ]
        : []),
      ...(needsReconnect.length
        ? [
            `Sources needing reconnection (call call_tool with that source if the user asks for one so an inline Reconnect prompt is shown): ${needsReconnect.map((c) => `${connectorSource(c.slug)} (${c.name})`).join(", ")}.`,
          ]
        : []),
      ...(unconnectedPresets.length
        ? [
            `Unconnected sources (call call_tool with that source if the user asks for one so an inline Connect prompt is shown): ${unconnectedPresets.map((p) => `${connectorSource(p.presetId)} (${p.name})`).join(", ")}.`,
          ]
        : []),
    ],
  };
}

export type Catalog = ReturnType<typeof turnCatalog>;
type Route =
  | { kind: "reply"; content: string }
  | { kind: "local"; name: string; args: Record<string, unknown> }
  | {
      kind: "external";
      connector: string;
      revision: string;
      name: string;
      args: Record<string, unknown>;
    };

const unavailable: Route = {
  kind: "reply",
  content:
    "Tool unavailable or ambiguous. Search again and specify the exact source.",
};
export type LocalEntry = Omit<CatalogTool, "schema"> & {
  inputSchema: Record<string, unknown>;
};
export function localEntry({ inputSchema, ...t }: LocalEntry): CatalogTool {
  return { ...t, schema: () => inputSchema };
}

// Resolve against fresh access and the original turn's capabilities. Never
// let model-supplied names select a hidden tool or the legacy connector pair.
export async function routeTool(
  ctx: HostedAiToolContext,
  catalog: Catalog,
  agent: Agent | null,
  tc: AiToolCall,
): Promise<Route> {
  const state = await currentAuthor(ctx).catch(() => null);
  if (!state || !searchEnabled(state.flags)) return unavailable;
  const { flags } = state;
  const remote = flags[AI_CONNECTORS_FLAG] ? agent : null;
  const local = localCatalog(ctx, flags, localTools(ctx, flags)).filter((t) =>
    catalog.allowed.has(t.name),
  );
  if (tc.name === SEARCH_TOOLS) {
    const parsed = SearchInput.safeParse(tc.arguments);
    if (!parsed.success)
      return { kind: "reply", content: "Invalid search arguments." };
    const q = parsed.data;
    const content =
      remote && q.source !== "oa"
        ? await remote.searchCatalog(
            q,
            q.source
              ? []
              : local.map(({ schema, ...t }) => ({
                  ...t,
                  inputSchema: schema(),
                })),
          )
        : searchTools(local, q);
    return { kind: "reply", content };
  }
  if (tc.name !== CALL_TOOL) {
    return catalog.inline.has(tc.name) && local.some((t) => t.name === tc.name)
      ? { kind: "local", name: tc.name, args: tc.arguments }
      : unavailable;
  }
  const parsed = CallInput.safeParse(tc.arguments);
  if (!parsed.success)
    return { kind: "reply", content: "Invalid call arguments." };
  const { name, args, source } = parsed.data;
  const here = local.some((t) => t.name === name);
  if (source === "oa")
    return here ? { kind: "local", name, args } : unavailable;
  const target = await remote?.resolveConnector(name, source);
  if (source === undefined) {
    if (here) return target ? unavailable : { kind: "local", name, args };
    if (reservedNames.has(name)) return unavailable;
  }
  if (!target || target === "ambiguous") {
    const recoverySlug =
      !target && remote && source
        ? catalog.recoveryConnectors.get(source)
        : undefined;
    if (recoverySlug) {
      return {
        kind: "external",
        connector: recoverySlug,
        // Non-matching sentinel so a concurrent reconnect mid-turn fails closed
        // with "Connector changed. Search again." instead of executing unreviewed.
        revision: "",
        name,
        args,
      };
    }
    return unavailable;
  }
  return {
    kind: "external",
    connector: target.slug,
    revision: target.revision,
    name,
    args,
  };
}
