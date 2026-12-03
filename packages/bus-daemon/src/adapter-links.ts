import { renameSync, rmSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { LINK_HASHES_MAX } from "./agents.ts";
import { readOwnFile } from "./own-file.ts";

/**
 * #3593: the proof hashes of live socket-adapter sessions (Pi, omp, Hermes,
 * OpenClaw, CyberStrike, socket OpenCode), kept across a daemon restart, as
 * claude-links.json does for Claude (#2050). The adapter keeps sending the
 * proof it already holds; the restarted daemon replays `link_bind` for it on
 * register, so the session stays linked with no new bind race. Hashes only,
 * keyed by ref + pid + process start so a reused pid gets nothing. 0600 in the
 * daemon's home, written whole through a rename. Its own file, so
 * claude-links.json stays what an older daemon reads.
 */
export const ADAPTER_LINKS_MAX = 64;

const EntrySchema = z.strictObject({
  ref: z.string().min(1).max(200),
  pid: z.number().int().positive(),
  procStart: z.string().min(1).max(100),
  hashes: z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1),
});
export type AdapterLink = z.infer<typeof EntrySchema>;

const FileSchema = z.strictObject({
  v: z.literal(1),
  links: z.array(z.unknown()),
});

/** The entries in `file`; none when missing, unsafe, unparseable or off schema. Never throws. */
export function readAdapterLinks(
  file: string,
  uid: number | undefined = process.getuid?.(),
  log: (m: string) => void = () => {},
): AdapterLink[] {
  try {
    const f = readOwnFile(file, uid);
    if (f.state === "unsafe") log(`ignoring ${file}: ${f.why}`);
    if (f.state !== "ok") return [];
    const top = FileSchema.safeParse(JSON.parse(f.text));
    if (!top.success) {
      log(`ignoring ${file}: not the expected shape`);
      return [];
    }
    const out: AdapterLink[] = [];
    for (const raw of top.data.links) {
      if (out.length >= ADAPTER_LINKS_MAX) break;
      const one = EntrySchema.safeParse(raw);
      if (one.success)
        out.push({
          ...one.data,
          hashes: one.data.hashes.slice(-LINK_HASHES_MAX),
        });
    }
    return out;
  } catch (e) {
    log(`ignoring ${file}: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

/** Replaces the file atomically, mode 0600; the tmp is created fresh, never followed. */
export function writeAdapterLinks(file: string, links: AdapterLink[]): void {
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync(
      tmp,
      JSON.stringify({ v: 1, links: links.slice(0, ADAPTER_LINKS_MAX) }),
      { mode: 0o600, flag: "wx" },
    );
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
