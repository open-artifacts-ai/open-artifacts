import { PAT_SCOPES, type PatScope, PatScopeSchema } from "@oa/shared";
import { READONLY_TOKEN_TOOLS } from "../mcp/write-tools.js";
import { READONLY_TOKEN_ROUTES } from "./route-policy-table.js";

const ARTS = "/api/v1/artifacts/:id";
const FOLDERS = "/api/v1/folders/:id";

const [
  BUS_SEND,
  READ_PAGES,
  WRITE_PAGES,
  WRITE_COMMENTS,
  READ_MEMORY,
  WRITE_MEMORY,
] = PAT_SCOPES;

/**
 * #5782: fine-grained route allowlists per Phase 1 PAT scope.
 * Fails closed: any route not listed in at least one granted scope is refused
 * with `403 insufficient_scope`. Token management, sharing/visibility, billing,
 * directory, passkeys, OAuth clients, GitHub reads, and admin routes are never
 * granted to any scoped PAT.
 */
const ARTIFACTS_WRITE_ROUTES: ReadonlySet<string> = new Set([
  "POST /api/v1/artifacts",
  `PATCH ${ARTS}`,
  `DELETE ${ARTS}`,
  `POST ${ARTS}/undelete`,
  `POST ${ARTS}/folder`,
  `POST ${ARTS}/versions`,
  `POST ${ARTS}/versions/:v/restore`,
  `PUT ${ARTS}/versions/:v/text`,
  `PUT ${ARTS}/thumbnail`,
  `POST ${ARTS}/design`,
  `POST ${ARTS}/design/undo`,
  `POST ${ARTS}/attachments`,
  `DELETE ${ARTS}/attachments/:attachedId`,
  `POST ${ARTS}/doc/images`,
  `POST ${ARTS}/doc/ops`,
  `POST ${ARTS}/doc/versions`,
  `POST ${ARTS}/doc/versions/:v/restore`,
  `PUT ${ARTS}/data/:col/:doc`,
  `PATCH ${ARTS}/data/:col/:doc`,
  `DELETE ${ARTS}/data/:col/:doc`,
  `PUT ${ARTS}/data`,
  "POST /api/v1/uploads",
  "POST /api/v1/folders",
  `PATCH ${FOLDERS}`,
  `POST ${FOLDERS}/trash`,
  `POST ${FOLDERS}/restore`,
  `POST ${FOLDERS}/move`,
  `POST ${FOLDERS}/merge`,
]);

const COMMENTS_WRITE_ROUTES: ReadonlySet<string> = new Set([
  `POST ${ARTS}/comments`,
  `PATCH ${ARTS}/comments/:threadId`,
  `POST ${ARTS}/comments/:threadId/replies`,
  `PATCH ${ARTS}/comments/:threadId/comments/:commentId`,
  `POST ${ARTS}/comments/:threadId/comments/:commentId/withdraw`,
  `POST ${ARTS}/comments/:threadId/:commentId/reactions`,
  `POST ${ARTS}/pictures`,
  `PUT ${ARTS}/pictures/:pictureId`,
]);

const MEMORY_READ_ROUTES: ReadonlySet<string> = new Set([
  "GET /api/v1/memory/proposals",
  "GET /api/v1/memory/proposals/distill/:receiptId",
]);

const MEMORY_WRITE_ROUTES: ReadonlySet<string> = new Set([
  "POST /api/v1/memory/proposals",
  "POST /api/v1/memory/proposals/distill",
  "PATCH /api/v1/memory/proposals/:id",
]);

const EMPTY_SET: ReadonlySet<string> = new Set();

export const PAT_SCOPE_ROUTES: Readonly<Record<PatScope, ReadonlySet<string>>> =
  {
    [BUS_SEND]: EMPTY_SET,
    [READ_PAGES]: READONLY_TOKEN_ROUTES,
    [WRITE_PAGES]: ARTIFACTS_WRITE_ROUTES,
    [WRITE_COMMENTS]: COMMENTS_WRITE_ROUTES,
    [READ_MEMORY]: MEMORY_READ_ROUTES,
    [WRITE_MEMORY]: MEMORY_WRITE_ROUTES,
  };

/** #5782: main `/mcp` tool allowlists per Phase 1 PAT scope. */
const ARTIFACTS_READ_TOOLS: ReadonlySet<string> = new Set([
  ...READONLY_TOKEN_TOOLS,
  "design_inspect",
  "download_pdf",
  "suggest_folder",
]);

const ARTIFACTS_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "publish_artifact",
  "design_create",
  "design_apply",
  "design_undo",
  "create_upload",
  "append_upload_chunk",
  "attach_artifact",
  "detach_artifact",
  "create_folder",
  "rename_folder",
  "trash_folder",
  "restore_folder",
  "move_artifact_folder",
  "move_artifacts_folder",
  "move_folder",
  "restore_version",
  "edit_doc",
  "delete_artifact",
  "undelete_artifact",
  "artifact_data_set",
  "artifact_data_update",
  "artifact_data_delete",
]);

const COMMENTS_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "add_comment",
  "edit_comment",
  "react_to_comment",
  "resolve_comment",
  "create_comment_picture",
  "withdraw_ask",
]);

const MEMORY_MAIN_READ_TOOLS: ReadonlySet<string> = new Set([
  "load_memory",
  "memory_search",
  "memory_read",
]);

const MEMORY_MAIN_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "save_memory",
  "forget_memory",
  "stage_memory_proposals",
]);

export const PAT_SCOPE_MCP_TOOLS: Readonly<
  Record<PatScope, ReadonlySet<string>>
> = {
  [BUS_SEND]: EMPTY_SET,
  [READ_PAGES]: ARTIFACTS_READ_TOOLS,
  [WRITE_PAGES]: ARTIFACTS_WRITE_TOOLS,
  [WRITE_COMMENTS]: COMMENTS_WRITE_TOOLS,
  [READ_MEMORY]: MEMORY_MAIN_READ_TOOLS,
  [WRITE_MEMORY]: MEMORY_MAIN_WRITE_TOOLS,
};

/** #5782: `/memory/mcp` tool allowlists per Phase 1 PAT scope. */
const MEMORY_MCP_READ_TOOLS: ReadonlySet<string> = new Set([
  "load_memory",
  "memory_search",
  "memory_read",
]);

const MEMORY_MCP_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "save_memory",
  "forget_memory",
  "stage_memory_proposals",
]);

export const PAT_SCOPE_MEMORY_TOOLS: Readonly<
  Record<PatScope, ReadonlySet<string>>
> = {
  [BUS_SEND]: EMPTY_SET,
  [READ_PAGES]: EMPTY_SET,
  [WRITE_PAGES]: EMPTY_SET,
  [WRITE_COMMENTS]: EMPTY_SET,
  [READ_MEMORY]: MEMORY_MCP_READ_TOOLS,
  [WRITE_MEMORY]: MEMORY_MCP_WRITE_TOOLS,
};

/**
 * Parses a stored `tokens.scopes` JSON column.
 * - `null`/`undefined`: legacy full/read token (returns `null`).
 * - Valid JSON array of known scopes: deduplicated `PatScope[]`.
 * - Anything malformed or containing an unknown scope: fails closed to `[]`.
 */
export function parsePatScopes(
  raw: string | null | undefined,
): PatScope[] | null {
  if (raw == null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out = new Set<PatScope>();
  for (const item of parsed) {
    const res = PatScopeSchema.safeParse(item);
    if (!res.success) return [];
    out.add(res.data);
  }
  return [...out];
}

/** Deduplicates scopes in canonical `PatScope` order. */
export function normalizePatScopes(scopes: readonly PatScope[]): PatScope[] {
  return [...new Set(scopes)];
}

/** True iff at least one granted scope explicitly allows `route`. */
export function patRouteAllowed(
  scopes: readonly PatScope[],
  route: string,
): boolean {
  for (const scope of scopes) {
    if (PAT_SCOPE_ROUTES[scope]?.has(route)) return true;
  }
  return false;
}

/** True iff at least one granted scope explicitly allows `toolName` on `endpoint`. */
export function patMcpToolAllowed(
  scopes: readonly PatScope[],
  toolName: string,
  endpoint: "main" | "memory",
): boolean {
  const table =
    endpoint === "memory" ? PAT_SCOPE_MEMORY_TOOLS : PAT_SCOPE_MCP_TOOLS;
  for (const scope of scopes) {
    if (table[scope]?.has(toolName)) return true;
  }
  return false;
}

/** True iff a scoped PAT may send an Agent Bus message to `recipient`. */
export function canPatSendTo(
  pat: { scopes: readonly PatScope[] | null; busRecipient: string | null },
  recipient: string,
): boolean {
  if (!pat.scopes?.includes("bus:send")) return false;
  if (!pat.busRecipient) return true;
  return pat.busRecipient.toLowerCase() === recipient.trim().toLowerCase();
}

/**
 * #5782: refuses visibility, capability, and sharing-adjacent mutations on
 * scoped PATs (which only hold narrow write scopes, never share/visibility).
 * Returns an error message when disallowed, else null.
 */
export function scopedPatArtifactWriteError(
  tokenScopes: readonly PatScope[] | null | undefined,
  input: {
    visibility?: string;
    capabilities?: unknown;
    dataWriters?: unknown;
    allowAnonymousWrites?: unknown;
  },
  mode: "create" | "update",
): string | null {
  if (tokenScopes == null) return null;
  if (
    input.capabilities !== undefined ||
    input.dataWriters !== undefined ||
    input.allowAnonymousWrites !== undefined
  ) {
    return "This token does not have permission to change artifact capabilities or data writers";
  }
  if (mode === "create") {
    if (input.visibility !== undefined && input.visibility !== "private") {
      return "This token can only create private pages";
    }
  } else if (input.visibility !== undefined) {
    return "This token does not have permission to change artifact visibility";
  }
  return null;
}
