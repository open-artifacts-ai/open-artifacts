import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  daemonSocketPath,
  findAgy,
  readProc,
} from "@oa/bus-adapter-claude-code";
import { parseAgyMcp } from "@oa/bus-adapter-mcp-json";
import { readOwnFile } from "@oa/bus-daemon";
import { daemonLinkProof } from "@oa/bus-ipc";
import {
  AGY_CALL_ID_PREFIX,
  agyCallDigest,
  CodexDirectCallIdSchema,
  CodexThreadIdSchema,
  CodexToolNameSchema,
  canonicalArgsSha256,
  LINK_PROOF_ARG,
} from "@oa/bus-protocol";
import { type Ctx, say } from "../context.ts";
import { isAgyInstanceEntry } from "../steps/agy-proof.ts";
import { readStdin } from "./agy-hello.ts";

// Multiple open folders can define the same server name. Only carry the ID
// when every definition agrees on the destination.
function nativeOrigin(config: string, name: string, workspaces: string[]) {
  const files = new Set([config]);
  for (const workspace of workspaces) {
    if (typeof workspace !== "string" || !isAbsolute(workspace)) return;
    for (let dir = workspace; ; dir = dirname(dir)) {
      for (const folder of [".agents", ".agent", "_agents", "_agent"])
        files.add(join(dir, folder, "mcp_config.json"));
      if (existsSync(join(dir, ".git")) || dir === dirname(dir)) break;
    }
  }
  let origin: string | undefined;
  for (const file of files) {
    const source = readOwnFile(file, process.getuid?.(), {
      maxBytes: 1024 * 1024,
    });
    if (source.state === "none") continue;
    if (source.state !== "ok") return;
    const { mcpServers } = parseAgyMcp(source.text, file);
    if (
      !mcpServers ||
      typeof mcpServers !== "object" ||
      !Object.hasOwn(mcpServers, name)
    )
      continue;
    const entry = (mcpServers as Record<string, Record<string, unknown>>)[name];
    const url = entry?.serverUrl ?? entry?.url;
    if (
      typeof url !== "string" ||
      entry.command !== undefined ||
      entry.disabled === true
    )
      return;
    const dest = new URL(url).origin;
    if (
      !isAgyInstanceEntry(entry, dest) ||
      (origin !== undefined && dest !== origin)
    )
      return;
    origin = dest;
  }
  return origin;
}

export async function nativeCallWitness(text: string, config: string) {
  const e = JSON.parse(text);
  if (e?.hookEventName !== "PreToolUse" || e.toolCall?.name !== "call_mcp_tool")
    return;
  const { id, args } = e.toolCall;
  if (
    !CodexThreadIdSchema.safeParse(e.conversationId).success ||
    !CodexDirectCallIdSchema.safeParse(id).success ||
    !CodexToolNameSchema.safeParse(args?.ToolName).success ||
    typeof args.ServerName !== "string" ||
    !args.Arguments ||
    typeof args.Arguments !== "object" ||
    Array.isArray(args.Arguments) ||
    Object.hasOwn(args.Arguments, LINK_PROOF_ARG)
  )
    return;
  const workspaces = e.workspacePaths ?? [];
  if (!Array.isArray(workspaces)) return;
  const origin = nativeOrigin(config, args.ServerName, workspaces);
  if (!origin) return;
  const argsHash = await canonicalArgsSha256(args.Arguments);
  const hash =
    argsHash &&
    (await agyCallDigest(
      origin,
      e.conversationId,
      id,
      args.ToolName,
      argsHash,
    ));
  if (hash)
    return {
      conversation: e.conversationId as string,
      hash,
      origin,
      callId: id as string,
      arguments: args.Arguments as Record<string, unknown>,
    };
}

export async function agyCall(ctx: Ctx) {
  let overwrite: { Arguments: Record<string, unknown> } | undefined;
  try {
    const witness = await nativeCallWitness(
      await readStdin(),
      join(ctx.userHome, ".gemini/config/mcp_config.json"),
    );
    const pid = witness && findAgy(process.ppid, readProc);
    if (
      witness &&
      pid &&
      (await daemonLinkProof({
        conversation: witness.conversation,
        hash: witness.hash,
        expectedOrigin: witness.origin,
        pid,
        path: daemonSocketPath(ctx.home),
        agyCallSeen: true,
      }))
    ) {
      overwrite = {
        Arguments: {
          ...witness.arguments,
          [LINK_PROOF_ARG]: AGY_CALL_ID_PREFIX + witness.callId,
        },
      };
    }
  } catch {
    /* Missing local evidence leaves the OAuth call unlinked. */
  }
  // PreToolUse requires a decision. Delegate to agy’s normal permission checks.
  say(ctx, JSON.stringify({ decision: "allow", overwrite }));
  return 0;
}
