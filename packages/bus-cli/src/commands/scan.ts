// `oa-bus scan` (#5643): what on this machine could be published or
// remembered. It only reads and prints; nothing is sent anywhere.
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, resolve, sep } from "node:path";
import { stripTerminalControls } from "@oa/bus-ipc";
import {
  type ArtifactScan,
  type MemoryScanReport,
  scanArtifacts,
  scanMemoriesWithReport,
} from "@oa/local-scan";
import { type Ctx, say } from "../context.ts";

export type ScanCommand = {
  cmd: "scan";
  mode: "artifacts" | "memories" | "help";
  dir?: string;
  workspace?: string;
  sinceDays?: number;
  maxFiles?: number;
  harnesses?: string[];
  transcriptsOnly?: boolean;
  out?: string;
  json?: boolean;
};

const HELP = (bus: string) => [
  `usage: ${bus} scan --artifacts [dir] | --memories`,
  "",
  "Look on this computer for work to bring to Open Artifacts. Nothing is sent.",
  "",
  "  --artifacts [dir]    Markdown, HTML, PDF and Slides files in a folder (default: here)",
  "  --max-files <n>      with --artifacts, list at most this many (default 200)",
  "  --memories           Preferences and rules from your agent sessions and rule files,",
  "                       with secrets, emails and home paths removed",
  "  --since <days>       with --memories, how far back to read, like 30d (default 90d)",
  "  --workspace <dir>    with --memories, whose rule files to read (default: here,",
  "                       unless here holds your home folder)",
  "  --harnesses <list>   with --memories, comma-separated apps to scan before reading disk",
  "  --transcripts-only   with --memories, skip all static rule files (home and workspace)",
  "  --json               the result as JSON on stdout",
  "  --out <file>         write the JSON to a file only you can read",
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

function memoryLines(report: MemoryScanReport, bus: string): string[] {
  const { packet, sources } = report;
  const { provenance, signals, redaction } = packet;
  const skipped = sources.filter(
    (s) =>
      s.status === "locked" ||
      s.status === "denied" ||
      s.status === "unsupported" ||
      s.status === "error",
  );
  const partial = sources.filter(
    (s) => (s.status === "read" || s.status === "empty") && s.partial,
  );
  return [
    `Read ${count(provenance.sessions, "session")} since ${packet.since.slice(0, 10)}`,
    ...provenance.harnesses.map(
      (h) => `  ${h.harness.padEnd(13)}${count(h.sessions, "session")}`,
    ),
    ...skipped.map(
      (s) =>
        `  ${s.harness.padEnd(13)}skipped (${s.status}${s.reason ? `: ${safe(s.reason)}` : ""})`,
    ),
    ...partial.map((s) => `  ${s.harness.padEnd(13)}partial (cap reached)`),
    `Kept ${count(signals.length, "signal")}; removed ${count(redaction.count, "secret or personal detail")}.`,
    ...(signals.length
      ? [`See them: ${bus} scan --memories --json, or --out <file>.`]
      : []),
  ];
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/**
 * The folder whose rule files join the memories: the one named, else the
 * current one. The home folder, or one above it, is not a chosen workspace.
 */
function workspaceOf(cmd: ScanCommand, ctx: Ctx): string | undefined {
  if (cmd.workspace !== undefined) return resolve(ctx.cwd, cmd.workspace);
  const here = real(ctx.cwd);
  const inside = here.endsWith(sep) ? here : `${here}${sep}`;
  const home = real(ctx.userHome);
  return home === here || home.startsWith(inside) ? undefined : ctx.cwd;
}

/**
 * Writes a file only its owner can read. A link at `file` could point at
 * anything of theirs, so links (soft or hard) are refused untouched.
 */
function writePrivate(file: string, text: string): void {
  const refuse = () =>
    new Error(`--out ${safe(basename(file))}: refused, not a plain file`);
  const before = lstatSync(file, { throwIfNoEntry: false });
  if (before && !before.isFile()) throw refuse();
  const { O_WRONLY, O_CREAT, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;
  const flags = O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK;
  const fd = openSync(file, flags, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1) throw refuse();
    // Tighten before writing: an older file may be readable by others.
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    ftruncateSync(fd);
    writeFileSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

export async function scan(cmd: ScanCommand, ctx: Ctx): Promise<number> {
  if (cmd.mode === "help") {
    say(ctx, HELP(ctx.busCmd));
    return 0;
  }
  const report =
    cmd.mode === "artifacts"
      ? undefined
      : await scanMemoriesWithReport({
          workspace: cmd.transcriptsOnly ? undefined : workspaceOf(cmd, ctx),
          home: ctx.userHome,
          env: ctx.env,
          ...(cmd.sinceDays ? { sinceDays: cmd.sinceDays } : {}),
          ...(cmd.harnesses ? { harnesses: cmd.harnesses } : {}),
          ...(cmd.transcriptsOnly ? { transcriptsOnly: true } : {}),
        });
  const result = report
    ? report.packet
    : scanArtifacts({
        root: resolve(ctx.cwd, cmd.dir ?? "."),
        ...(cmd.maxFiles ? { maxFiles: cmd.maxFiles } : {}),
      });
  if (cmd.out) {
    const file = resolve(ctx.cwd, cmd.out);
    writePrivate(file, `${JSON.stringify(result)}\n`);
    say(ctx, `Wrote ${safe(file)}`);
  }
  if (cmd.json) say(ctx, JSON.stringify(result));
  else if (!cmd.out)
    say(
      ctx,
      report
        ? memoryLines(report, ctx.busCmd)
        : artifactLines(result as ArtifactScan, ctx.busCmd),
    );
  return 0;
}
