import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { AgentRefSchema, LIMITS } from "@oa/bus-protocol";
import { z } from "zod";
import { readOwnFile } from "./own-file.ts";

/**
 * agy S2: what a restarted daemon needs to take back a live Antigravity (agy)
 * conversation. agy has no session file to rediscover and its hook says hello
 * only when the conversation changes, so the daemon keeps its own record of
 * each live one, as for Codex (#1748). Scope (namespace, instance) is derived
 * again from the cwd and today's config. The file is the daemon's: its 0700
 * home, mode 0600, written whole through a rename. It is trusted only as far
 * as it goes: the pid must still run agy, started at the time pinned.
 */
export const AntigravityAgentSchema = z.strictObject({
  ref: AgentRefSchema,
  pid: z.number().int().positive(),
  /** The process start as `ps` printed it when attested. */
  procStart: z.string().min(1).max(100),
  cwd: z.string().min(1).max(4096).refine(isAbsolute),
  proposedName: z.string().min(1).max(200),
  sentName: z.string().max(200).optional(),
  busName: z.string().min(1).max(200),
  /** #3386: whether a person chose this conversation's name (/rename). */
  nameChosen: z.literal(true).optional(),
  /** #3386: the latest person-chosen /rename observed for this conversation. */
  sessionName: z.string().min(1).max(200).optional(),
});
export type AntigravityAgent = z.infer<typeof AntigravityAgentSchema>;

const FileSchema = z.strictObject({
  v: z.literal(1),
  agents: z.array(z.unknown()),
});

/**
 * The records in `file`, or none when it is missing, unsafe (a symlink,
 * another owner, writable by others), unparseable or not this schema. One bad
 * record loses only itself. Never throws.
 */
export function readAntigravityAgents(
  file: string,
  uid: number | undefined = process.getuid?.(),
): AntigravityAgent[] {
  try {
    const f = readOwnFile(file, uid);
    if (f.state !== "ok") return [];
    const top = FileSchema.safeParse(JSON.parse(f.text));
    if (!top.success) return [];
    const seen = new Set<string>();
    const out: AntigravityAgent[] = [];
    for (const raw of top.data.agents) {
      if (out.length >= LIMITS.maxAgentsPerMachine) break;
      const one = AntigravityAgentSchema.safeParse(raw);
      if (!one.success || seen.has(one.data.ref)) continue;
      seen.add(one.data.ref);
      out.push(one.data);
    }
    return out;
  } catch {
    return [];
  }
}

/** Replaces the file atomically with `agents`, mode 0600. */
export function writeAntigravityAgents(
  file: string,
  agents: AntigravityAgent[],
): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ v: 1, agents }), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}
