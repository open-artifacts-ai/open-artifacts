// Track B: the few lines of 90 days of sessions worth remembering, redacted.
// The packet is all that leaves the machine; transcripts never do.
import { homedir } from "node:os";
import { findRepo } from "./git.ts";
import { readHarnesses, type Turn } from "./harnesses.ts";
import { redactText } from "./redact.ts";
import { ruleFiles } from "./rules.ts";

export type SignalKind = "correction" | "preference" | "decision" | "rule";

export type MemorySignal = {
  kind: SignalKind;
  text: string;
  /** `host/owner/repo`, when every sighting was in that one repository. */
  project?: string;
  harnesses?: string[];
  occurrences?: number;
  firstSeen?: string;
  lastSeen?: string;
};

export type MemoryPacket = {
  version: 1;
  generatedAt: string;
  since: string;
  until: string;
  redaction: { applied: true; count: number };
  provenance: {
    sessions: number;
    files: number;
    harnesses: { harness: string; sessions: number; files: number }[];
  };
  signals: MemorySignal[];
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
};

const MAX_SIGNAL_TEXT = 300;
const MAX_RULE_TEXT = 600;

const KINDS: [Exclude<SignalKind, "rule">, RegExp, number][] = [
  [
    "preference",
    /\b(?:i (?:prefer|like|want|need)|prefer|remember|from now on|going forward|please (?:use|keep)|by default)\b/i,
    3,
  ],
  [
    "correction",
    /\b(?:never|always|don'?t|do not|stop|instead|must|should(?:n'?t| not)?|avoid|wrong|not that)\b|^no,/i,
    3,
  ],
  [
    "decision",
    /\b(?:we(?:'ll| will)|we decided|decided|decision|let'?s (?:go|use|keep)|go with|architecture|source of truth)\b/i,
    1,
  ],
];

// Text a harness or a paste put in the user's turn.
const INJECTED =
  /<(system-reminder|pasted_content|task-notification|cross-session-message|command-[a-z-]+|local-command-[a-z-]+|environment_context|user_instructions|ADDITIONAL_METADATA)\b[^>]*>[\s\S]*?(?:<\/\1[^>]*>|$)/g;
const NOT_TYPED = /^\s*(?:# AGENTS\.md|Caveat:|\[Request interrupted)/;
const NOISE =
  /^(?: {4}|\t)|^\s*(?:\+|-(?! )|@@|diff |index |at |\$ |>|\||[{}<])|^\s*(?:[A-Za-z]*Error|Traceback|FAIL|WARN|npm ERR)\b|Error:/;

const keyOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** The sentences of one turn a person wrote, code and output removed. */
function sentences(text: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    else if (!fenced && !NOISE.test(line)) {
      const plain = line.replace(/^\s*(?:[-*]|\d+\.|#+)\s+/, "");
      for (const sentence of plain.split(/(?<=[.!?])\s+/)) {
        const s = sentence.trim();
        const symbols = s.replace(/[\p{L}\p{N}\s.,'"!?:;()/_-]/gu, "").length;
        if (s.length >= 12 && s.length <= 600 && symbols <= s.length * 0.2)
          out.push(s);
      }
    }
  }
  return out;
}

/** A rule file as pieces that each fit one signal, split at headings. */
function chunks(text: string): string[] {
  const out: string[] = [];
  let piece = "";
  const flush = () => {
    if (piece.replace(/^#.*$/gm, "").trim()) out.push(piece.trim());
    piece = "";
  };
  for (const line of text.split("\n")) {
    const next = clip(line.trimEnd(), MAX_RULE_TEXT);
    if (/^#{1,6} /.test(next) || piece.length + next.length >= MAX_RULE_TEXT)
      flush();
    piece += `${next}\n`;
  }
  flush();
  return out.slice(0, 12);
}

/** The first `max` characters, never ending inside a word: a cut key hides. */
function head(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  while (end > 0 && !/\s/.test(text[end] as string)) end--;
  return text.slice(0, end);
}

/** A turn's paragraphs, without what a harness or a paste put in it. */
const blocks = (text: string) =>
  head(text, 16_000)
    .replace(INJECTED, "")
    .split(/\n\s*\n/);

/**
 * Long paragraphs that turn up word for word again and again are a harness's
 * or a brief's template; a rule the user repeats is a short line.
 */
function repeatedBlocks(turns: Turn[]): Set<string> {
  const counts = new Map<string, number>();
  for (const turn of turns)
    for (const block of new Set(blocks(turn.text)))
      if (block.length >= 200) counts.set(block, (counts.get(block) ?? 0) + 1);
  return new Set([...counts].filter(([, n]) => n >= 3).map(([b]) => b));
}

type Seen = {
  kind: Exclude<SignalKind, "rule">;
  weight: number;
  text: string;
  harnesses: Set<string>;
  sessions: Set<string>;
  projects: Set<string>;
  occurrences: number;
  first: number;
  last: number;
};

export async function scanMemories(
  options: MemoryScanOptions,
): Promise<MemoryPacket> {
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
  } = options;
  const since = now.getTime() - sinceDays * 86_400_000;
  let redactions = 0;
  const redact = (text: string) => {
    const done = redactText(text, { pii, home });
    redactions += done.count;
    return done.text;
  };
  const projects = new Map<string, string | undefined>();
  const projectOf = (cwd: string) => {
    if (!projects.has(cwd)) projects.set(cwd, findRepo(cwd)?.project);
    return projects.get(cwd);
  };

  const reads = await readHarnesses(home, env, {
    since,
    maxFiles,
    maxFileBytes: 16 * 1024 * 1024,
    maxTotalBytes,
  });
  const templates = repeatedBlocks(reads.flatMap((r) => r.turns));
  const mined = new Map<string, Seen>();
  const collect = (harness: string, turn: Turn) => {
    if (NOT_TYPED.test(turn.text)) return;
    const typed = blocks(turn.text)
      .filter((block) => !templates.has(block))
      .join("\n\n");
    if (!KINDS.some(([, pattern]) => pattern.test(typed))) return;
    const project = turn.cwd ? projectOf(turn.cwd) : undefined;
    const at = turn.at ?? now.getTime();
    // Redact whole, before splitting could cut a secret out of its pattern.
    for (const sentence of sentences(redact(typed))) {
      const kind = KINDS.find(([, pattern]) => pattern.test(sentence));
      const key = keyOf(sentence);
      if (!kind || !key) continue;
      let seen = mined.get(key);
      if (!seen) {
        seen = {
          kind: kind[0],
          weight: kind[2],
          text: clip(sentence, MAX_SIGNAL_TEXT),
          harnesses: new Set(),
          sessions: new Set(),
          projects: new Set(),
          occurrences: 0,
          first: at,
          last: at,
        };
        mined.set(key, seen);
      }
      // The latest wording stands; at the same time, the first by sort order.
      const wording = clip(sentence, MAX_SIGNAL_TEXT);
      if (at > seen.last || (at === seen.last && wording < seen.text))
        seen.text = wording;
      seen.harnesses.add(harness);
      seen.sessions.add(turn.session);
      seen.projects.add(project ?? "");
      seen.occurrences++;
      seen.first = Math.min(seen.first, at);
      seen.last = Math.max(seen.last, at);
    }
  };
  const harnesses: MemoryPacket["provenance"]["harnesses"] = [];
  for (const { harness, turns, files } of reads) {
    if (!turns.length) continue;
    for (const turn of turns) collect(harness, turn);
    const sessions = new Set(turns.map((t) => t.session)).size;
    harnesses.push({ harness, sessions, files });
  }

  // Rules take turns by file, so one long file does not crowd out the rest.
  const here = workspace ? findRepo(workspace)?.project : undefined;
  const files = ruleFiles(home, workspace).map((file) => ({
    project: file.inWorkspace ? here : undefined,
    pieces: chunks(redact(file.text)),
  }));
  const rules: MemorySignal[] = [];
  let ruleBytes = Math.min(24 * 1024, maxBytes * 0.4);
  for (let i = 0; i < 12; i++)
    for (const { project, pieces } of files) {
      const text = pieces[i];
      if (!text || rules.length >= 80) continue;
      const rule: MemorySignal = {
        kind: "rule",
        text: clip(text, MAX_RULE_TEXT),
        ...(project ? { project } : {}),
      };
      const size = Buffer.byteLength(JSON.stringify(rule));
      if (size > ruleBytes) continue;
      ruleBytes -= size;
      rules.push(rule);
    }

  const score = (s: Seen) => s.sessions.size * 3 + s.occurrences - 1 + s.weight;
  const ranked = [...mined.values()]
    .sort((a, b) => score(b) - score(a) || b.last - a.last)
    .map((s): MemorySignal => {
      const [project] = s.projects;
      return {
        kind: s.kind,
        text: s.text,
        ...(s.projects.size === 1 && project ? { project } : {}),
        harnesses: [...s.harnesses].sort().slice(0, 10),
        occurrences: s.occurrences,
        firstSeen: new Date(s.first).toISOString(),
        lastSeen: new Date(s.last).toISOString(),
      };
    });

  const packet: MemoryPacket = {
    version: 1,
    generatedAt: now.toISOString(),
    since: new Date(since).toISOString(),
    until: now.toISOString(),
    redaction: { applied: true, count: redactions },
    provenance: {
      sessions: harnesses.reduce((n, h) => n + h.sessions, 0),
      files: harnesses.reduce((n, h) => n + h.files, 0),
      harnesses: harnesses.slice(0, 20),
    },
    signals: [],
  };
  let bytes = Buffer.byteLength(JSON.stringify(packet));
  for (const signal of [...rules, ...ranked]) {
    if (packet.signals.length >= maxSignals) break;
    const size = Buffer.byteLength(JSON.stringify(signal)) + 1;
    if (bytes + size > maxBytes) continue;
    bytes += size;
    packet.signals.push(signal);
  }
  return packet;
}
