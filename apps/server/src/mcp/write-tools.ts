// #3593: the MCP tools that write. A must-link session that cannot prove
// itself is refused on every one of them (never on a read). No imports: both
// the tool dispatcher and the bus link step read it. A test pins that every
// TOOL_POLICY key is in this set or in READ_TOOLS, so a new tool must be
// classified.

export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "publish_artifact",
  "design_create",
  "design_apply",
  "design_undo",
  "request_signatures",
  "withdraw_signature_request",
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
  "share_artifact",
  "unshare_artifact",
  "set_visibility",
  "delete_artifact",
  "undelete_artifact",
  "artifact_data_set",
  "artifact_data_update",
  "artifact_data_delete",
  "create_comment_picture",
  "add_comment",
  "resolve_comment",
  "withdraw_ask",
  "edit_comment",
  "react_to_comment",
  "place_ask",
  "remove_ask_slot",
  "bus_role_propose",
  "manage_connectors",
  "propose_instance_change",
  "link_artifacts",
  "tag_entity",
  "save_memory",
  "forget_memory",
  "stage_memory_proposals",
]);

/** The tools that only read. */
export const READ_TOOLS: ReadonlySet<string> = new Set([
  "get_artifact",
  "design_inspect",
  "download_pdf",
  "signing_status",
  "get_folder",
  "suggest_folder",
  "list_artifacts",
  "search_artifacts",
  "list_versions",
  "artifact_data_get",
  "artifact_data_list",
  "artifact_data_query",
  "list_comments",
  "list_user_decisions",
  "get_comment_picture",
  "list_spaces",
  "github_get_pr",
  "github_get_checks",
  "github_list_releases",
  "github_get_file",
  "github_get_diff",
  "load_memory",
  "memory_search",
  "memory_read",
  "stream_health",
  "inspect_instance_config",
  "get_backlinks",
  "list_entities",
  "get_entity_timeline",
]);

/**
 * #3997 Slice 1: explicit allowlist of MCP tools permitted for a read-only
 * PAT (`scope: "read"`). Fails closed: any tool not listed here (including
 * newly added tools, all write tools, bus proposals, and GitHub repo reads)
 * is omitted from `tools/list` and refused with `403 insufficient_scope`.
 */
export const READONLY_TOKEN_TOOLS: ReadonlySet<string> = new Set([
  "get_artifact",
  "list_artifacts",
  "search_artifacts",
  "list_versions",
  "list_comments",
  "list_user_decisions",
  "artifact_data_get",
  "artifact_data_list",
  "artifact_data_query",
  "get_folder",
  "list_spaces",
  "get_comment_picture",
]);

/** #1218/#3593: `/memory/mcp` tools that mutate state (enforced by bus mustLink/linkUnknown). */
export const MEMORY_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "save_memory",
  "forget_memory",
  "stage_memory_proposals",
]);
