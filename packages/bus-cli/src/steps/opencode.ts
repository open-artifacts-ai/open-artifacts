import { join } from "node:path";
import { enrolledProxyTargets } from "@oa/bus-adapter-claude-code";
import {
  MIN_OPENCODE_V1_VERSION,
  OPENCODE_V1_ORIGIN_FILE,
  opencodeVersion,
  supportsOpenCodeV1,
  supportsPromptId,
} from "@oa/bus-adapter-opencode";
import type { Exec } from "@oa/bus-adapter-opencode/version";
import { requireHubOrigin } from "../machine.ts";

export type OpenCodePlugin = "v1" | "v2";

/** Both installers probe the exact executable they found. Never guess a layout. */
export async function detectOpenCode(deps: {
  exec: Exec;
  findOnPath?: (cmd: string) => string | undefined;
  which?: (cmd: string) => boolean;
}) {
  const bin = deps.findOnPath
    ? deps.findOnPath("opencode")
    : deps.which?.("opencode") === false
      ? undefined
      : "opencode";
  if (!bin) return { kind: "absent" } as const;
  const version = await opencodeVersion((_, args) => deps.exec(bin, args));
  if (!version) return { kind: "unknown" } as const;
  if (supportsPromptId(version)) return { kind: "v2", version } as const;
  if (supportsOpenCodeV1(version)) return { kind: "v1", version } as const;
  return {
    kind: "unsupported",
    version,
    minimum: MIN_OPENCODE_V1_VERSION,
  } as const;
}

export function openCodePaths(config: string, busDir: string) {
  const opencodePlugin = join(busDir, "integrations", "opencode", "oa_bus");
  return {
    opencodeConfigs: [
      join(config, "opencode.json"),
      join(config, "opencode.jsonc"),
    ],
    opencodeCli: join(config, "cli.json"),
    opencodeV1Plugin: join(config, "plugins", "oa-bus.js"),
    opencodeV1Origin: join(busDir, OPENCODE_V1_ORIGIN_FILE),
    opencodePlugin,
    opencodeTui: join(opencodePlugin, "tui.js"),
  };
}

/** The v1 plugin and CyberStrike share the machine's approved MCP origins. */
export function openCodeV1Origins(busDir: string, hub?: string) {
  const targets = enrolledProxyTargets(busDir);
  const origin =
    targets.find((t) => !t.name)?.origin ?? (hub && requireHubOrigin(hub));
  const origins = targets.map((t) => t.origin).filter((o) => o !== origin);
  if (!origin && !origins.length) return;
  return `${JSON.stringify({ origin, ...(origins.length ? { origins } : {}) })}\n`;
}
