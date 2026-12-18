import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The TUI plugin `oa-bus install` copies into its own folder as tui.js. */
export const OPENCODE_TUI_PLUGIN = fileURLToPath(
  new URL("../assets/opencode-tui/tui.js", import.meta.url),
);
/**
 * The shared OpenCode v1 / CyberStrike in-process plugin bundle: the CLI
 * bundle's `assets/opencode-v1/oa-bus.js`, else the adapter's own build in a
 * source checkout.
 */
export const OPENCODE_V1_PLUGIN: string = (() => {
  const packaged = fileURLToPath(
    new URL("../assets/opencode-v1/oa-bus.js", import.meta.url),
  );
  if (existsSync(packaged)) return packaged;
  return fileURLToPath(
    new URL("../dist/opencode-v1/oa-bus.js", import.meta.url),
  );
})();
export { mcpUrl, OpenCodeProxy } from "./proxy.ts";
export {
  type Api,
  type OpenCodeSession,
  opencodeApi,
  rootOf,
  rootSession,
} from "./session.ts";
export {
  handleToolCall,
  helloFor,
  openCodeLinkHello,
  SESSION_META,
  TOOLS,
  type ToolResult,
} from "./tools.ts";
export {
  cleanSessionTitle,
  sanitizeMcpKey,
  V1Bus,
  type V1BusDeps,
  type V1Event,
  type V1SdkClient,
  type V1SessionInfo,
} from "./v1-bus.ts";
export {
  busHomeDir,
  detectV1Kind,
  OPENCODE_V1_ORIGIN_FILE,
  procComm,
  procStart,
  readV1Origin,
  readV1Origins,
  realConnect,
  type V1Connect,
  type V1Kind,
  V1LinkError,
  type V1Root,
} from "./v1-link.ts";
export {
  createOaBusPlugin,
  V1_TOOL_ARGS,
  V1_TOOL_NAMES,
  type V1Hooks,
  type V1Plugin,
  type V1PluginDeps,
  type V1PluginInput,
  type V1ToolContext,
  type V1ToolDef,
} from "./v1-plugin.ts";
export {
  compareVersions,
  MIN_OPENCODE_V1_VERSION,
  MIN_PROMPT_ID_VERSION,
  opencodeVersion,
  parseOpencodeVersion,
  supportsOpenCodeV1,
  supportsPromptId,
} from "./version.ts";
