// Open Artifacts bus in-process plugin for OpenCode v1 and v1 forks (e.g. CyberStrike).
// Installed by `oa-bus install`; managed file. Do not edit: reinstall overwrites it.
// NOTE: OpenCode v1 / CyberStrike invoke EVERY exported function on a plugin module.
// Keep exactly one export here so the plugin initializes once per host process.
import { createOaBusPlugin } from "./v1-plugin.ts";

declare const __OA_BUS_VERSION__: string | undefined;

const VERSION =
  typeof __OA_BUS_VERSION__ === "string" ? __OA_BUS_VERSION__ : "0.0.0";

export const OaBusPlugin = createOaBusPlugin({
  clientVersion: VERSION,
  pluginUrl: import.meta.url,
});
