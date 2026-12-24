// Track B: the few lines of 90 days of sessions worth remembering, redacted.
// The packet is all that leaves the machine; transcripts never do.
import { homedir } from "node:os";
import { findRepo } from "./git.ts";
import { readHarnesses, type SourceReadStatus } from "./harnesses.ts";
import {
  type MemoryPacket,
  type MemorySignal,
  type MineStats,
  mineTurnsToPacket,
  type RawRule,
  type RawTurn,
  type SignalKind,
} from "./packet.ts";
import { ruleFiles } from "./rules.ts";

export type { MemoryPacket, MemorySignal, SignalKind };

export type MemorySourceStatus = {
  harness: string;
  status: SourceReadStatus;
  reason?: string;
  sessions: number;
  files: number;
  partial?: boolean;
};

export type MemoryScanStats = MineStats & {
  ruleFilesRead: number;
  transcriptsOnly: boolean;
};

export type MemoryScanReport = {
  packet: MemoryPacket;
  sources: MemorySourceStatus[];
  stats: MemoryScanStats;
};

export type MemoryScanOptions = {
  /** Its rule files are read too; left out when no folder is chosen. */
  workspace?: string;
  home?: string;
  env?: Record<string, string | undefined>;
  sinceDays?: number;
  now?: Date;
  /** Also remove emails and phone numbers (default true). */
  pii?: boolean;
  /** Ceiling on the packet's JSON, in bytes. */
  maxBytes?: number;
  maxSignals?: number;
  /** Newest session files read per harness. */
  maxFiles?: number;
  /** Session bytes read over all harnesses together. */
  maxTotalBytes?: number;
  /** Restrict which harnesses are walked or opened (pre-read filter). */
  harnesses?: readonly string[];
  /** Skip all static rule files (home and workspace) when true. */
  transcriptsOnly?: boolean;
  /** Cap unique clusters contributed per single session. */
  maxPerSession?: number;
};

export async function scanMemoriesWithReport(
  options: MemoryScanOptions,
): Promise<MemoryScanReport> {
  const {
    workspace,
    home = homedir(),
    env = process.env,
    sinceDays = 90,
    now = new Date(),
    pii = true,
    maxBytes = 64 * 1024,
    maxSignals = 200,
    maxFiles = 400,
    maxTotalBytes = 384 * 1024 * 1024,
    harnesses: selectedHarnesses,
    transcriptsOnly = false,
    maxPerSession = 20,
  } = options;
  const sinceMs = now.getTime() - sinceDays * 86_400_000;
  const projects = new Map<string, string | undefined>();
  const projectOf = (cwd: string) => {
    if (!projects.has(cwd)) projects.set(cwd, findRepo(cwd)?.project);
    return projects.get(cwd);
  };

  const reads = await readHarnesses(
    home,
    env,
    {
      since: sinceMs,
      maxFiles,
      maxFileBytes: 16 * 1024 * 1024,
      maxTotalBytes,
    },
    selectedHarnesses,
  );

  const turns: RawTurn[] = [];
  const harnesses: MemoryPacket["provenance"]["harnesses"] = [];
  const sources: MemorySourceStatus[] = [];

  for (const read of reads) {
    const sessions = new Set(read.turns.map((t) => t.session)).size;
    const status: SourceReadStatus =
      read.status ?? (read.turns.length ? "read" : "empty");
    sources.push({
      harness: read.harness,
      status,
      ...(read.reason ? { reason: read.reason } : {}),
      sessions,
      files: read.files,
      ...(read.partial ? { partial: true } : {}),
    });
    if (!read.turns.length) continue;
    for (const turn of read.turns) {
      const project = turn.cwd ? projectOf(turn.cwd) : undefined;
      turns.push({
        harness: read.harness,
        text: turn.text,
        ...(turn.at === undefined ? {} : { at: turn.at }),
        ...(project ? { project } : {}),
        session: turn.session,
      });
    }
    harnesses.push({ harness: read.harness, sessions, files: read.files });
  }

  let rules: RawRule[] = [];
  if (!transcriptsOnly) {
    const here = workspace ? findRepo(workspace)?.project : undefined;
    rules = ruleFiles(home, workspace, selectedHarnesses).map((file) => ({
      text: file.text,
      ...(file.inWorkspace && here ? { project: here } : {}),
    }));
  }

  const { packet, stats } = mineTurnsToPacket({
    turns,
    rules,
    harnesses,
    sinceMs,
    now,
    pii,
    home,
    maxBytes,
    maxSignals,
    maxPerSession,
  });

  return {
    packet,
    sources,
    stats: {
      ...stats,
      ruleFilesRead: rules.length,
      transcriptsOnly,
    },
  };
}

export async function scanMemories(
  options: MemoryScanOptions,
): Promise<MemoryPacket> {
  return (await scanMemoriesWithReport(options)).packet;
}
