export const MAX_FILE_BYTES = 25 * 1024 * 1024; // 25 MB per file
export const MAX_PUBLISH_BYTES = 100 * 1024 * 1024; // 100 MB total publish
export const MAX_INLINE_BYTES = 128 * 1024; // 128 KB inline JSON limit
export const MAX_FOLDER_FILES = 500; // Safe cap below server's 1000-file version limit
export const MAX_FOLDER_DEPTH = 20; // Prevent excessive recursion / symlink cycles
export const MAX_INLINED_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB per inlined <img>
export const MAX_TOTAL_INLINED_BYTES = 10 * 1024 * 1024; // 10 MB total inlined assets
export const MAX_COMMIT_MESSAGE_CHARS = 500; // Matches PublishInputSchema max 500
export const MAX_FILENAME_CHARS = 128; // Safe filename length cap

export const DEFAULT_VISIBILITY = "private" as const;
export const DEFAULT_CAPTURES_FOLDER_NAME = "Captures";
export const ROOT_FOLDER_SENTINEL = "__root__";
export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024; // 10 MB PNG screenshot cap
export const MAX_MARKDOWN_CLIP_BYTES = 5 * 1024 * 1024; // 5 MB Markdown clip cap
export const OAUTH_SCOPE = "publish";
export const OAUTH_CLIENT_NAME = "Open Artifacts Chrome Extension";

export const STORAGE_KEYS = {
  instances: "oa.instances",
  activeInstanceId: "oa.activeInstanceId",
  urlArtifacts: "oa.urlArtifacts",
  lastFolderByInstance: "oa.lastFolderByInstance",
  oauthClients: "oa.oauthClients",
  lastCaptureError: "oa.lastCaptureError",
} as const;

export const CONTEXT_MENU_IDS = {
  captureSelection: "oa-capture-selection",
  capturePage: "oa-capture-page",
  publishLocalFolder: "oa-publish-local-folder",
} as const;
