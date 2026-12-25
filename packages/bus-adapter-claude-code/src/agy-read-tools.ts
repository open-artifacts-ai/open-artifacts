// #3520: no imports, so the server's drift test can load it.

/**
 * The read tools of `/mcp` and `/memory/mcp` a split-brain copy may still
 * call. Anything else is taken for a write. A test pins it to the server's.
 */
export const AGY_READ_TOOLS: ReadonlySet<string> = new Set([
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
  "memory_search",
  "memory_read",
  "load_memory",
  "stream_health",
  "inspect_instance_config",
  "get_backlinks",
  "list_entities",
  "get_entity_timeline",
]);
