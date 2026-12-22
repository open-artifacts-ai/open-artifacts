// `oa-bus scan` (#5643): what on this machine could be published or
// remembered. It only reads and prints; nothing is sent anywhere.
import { chmodSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripTerminalControls } from "@oa/bus-ipc";
import {
  type ArtifactScan,
  type MemoryPacket,
  scanArtifacts,
  scanMemories,
} from "@oa/local-scan";
import { type Ctx, say } from "../context.ts";

export type ScanCommand = {
  cmd: "scan";
  mode: "artifacts" | "memories" | "help";
  dir?: string;
  workspace?: string;
  sinceDays?: number;
  maxFiles?: number;
  out?: string;
  json?: boolean;
};

const HELP = (bus: string) => [
  `usage: ${bus} scan --artifacts [dir] | --memories`,
  "",
  "Look on this computer for work to bring to Open Artifacts. Nothing is sent.",
  "",
  "  --artifacts [dir]  Markdown, HTML, PDF and Slides files in a folder (default: here)",
  "  --max-files <n>    with --artifacts, list at most this many (default 200)",
  "  --memories         Preferences and rules from your agent sessions and rule files,",
  "                     with secrets, emails and home paths removed",
  "  --since <days>     with --memories, how far back to read, like 30d (default 90d)",
  "  --workspace <dir>  with --memories, whose rule files to read (default: here)",
  "  --json             the result as JSON on stdout",
  "  --out <file>       write the JSON to a file only you can read",
];

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const safe = (text: string) => stripTerminalControls(text);

function artifactLines(scan: ArtifactScan, bus: string): string[] {
  const { candidates, skipped } = scan;
  return [
    `Found ${count(candidates.length, "file")} in ${safe(scan.workspaceRoot)}`,
    ...candidates.map(
      (c) =>
        `  ${c.format.padEnd(9)}${safe(c.relativePath)}  (${Math.max(1, Math.round(c.bytes / 1024))} KB)`,
    ),
    ...(skipped.count
      ? [
          `Skipped ${skipped.count}: ${Object.entries(skipped.reasons)
            .map(([reason, n]) => `${reason.replaceAll("_", " ")} ${n}`)
            .join(", ")}`,
        ]
      : []),
    `Add --json for the import keys: ${bus} scan --artifacts --json`,
  ];
}

function memoryLines(packet: MemoryPacket, bus: string): string[] {
  const { provenance, signals, redaction } = packet;
  return [
    `Read ${count(provenance.sessions, "session")} since ${packet.since.slice(0, 10)}`,
    ...provenance.harnesses.map(
      (h) => `  ${h.harness.padEnd(13)}${count(h.sessions, "session")}`,
    ),
    `Kept ${count(signals.length, "signal")}; removed ${count(redaction.count, "secret or personal detail")}.`,
    ...(signals.length
      ? [`See them: ${bus} scan --memories --json, or --out <file>.`]
      : []),
  ];
}

export async function scan(cmd: ScanCommand, ctx: Ctx): Promise<number> {
  if (cmd.mode === "help") {
    say(ctx, HELP(ctx.busCmd));
    return 0;
  }
  const result =
    cmd.mode === "artifacts"
      ? scanArtifacts({
          root: resolve(ctx.cwd, cmd.dir ?? "."),
          ...(cmd.maxFiles ? { maxFiles: cmd.maxFiles } : {}),
        })
      : await scanMemories({
          workspace: resolve(ctx.cwd, cmd.workspace ?? "."),
          home: ctx.userHome,
          env: ctx.env,
          ...(cmd.sinceDays ? { sinceDays: cmd.sinceDays } : {}),
        });
  if (cmd.out) {
    const file = resolve(ctx.cwd, cmd.out);
    writeFileSync(file, `${JSON.stringify(result)}\n`, { mode: 0o600 });
    // The mode above applies only to a new file.
    chmodSync(file, 0o600);
    say(ctx, `Wrote ${safe(file)}`);
  }
  if (cmd.json) say(ctx, JSON.stringify(result));
  else if (!cmd.out)
    say(
      ctx,
      "candidates" in result
        ? artifactLines(result, ctx.busCmd)
        : memoryLines(result, ctx.busCmd),
    );
  return 0;
}
