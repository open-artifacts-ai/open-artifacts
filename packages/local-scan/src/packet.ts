// Shared, Node-free signal mining, clustering, balanced cross-app selection,
// and redacted MemoryPacket builder (#5643). Used by both the local filesystem
// scanner (memories.ts) and the portable Export ZIP parser (export-zip.ts).
import { redactText } from "./redact.ts";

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

export type RawTurn = {
  harness: string;
  text: string;
  /** Epoch ms; absent when the record has no time. */
  at?: number;
  /** Resolved `host/owner/repo` project key, if known. */
  project?: string;
  session: string;
};

export type RawRule = {
  text: string;
  project?: string;
};

export type MineStats = {
  signalsFound: number;
  signalsClustered: number;
  signalsSelected: number;
  signalsExcluded: number;
  rulesSelected: number;
};

export type MinePacketOptions = {
  turns: RawTurn[];
  rules?: RawRule[];
  harnesses: { harness: string; sessions: number; files: number }[];
  sinceMs: number;
  now?: Date;
  pii?: boolean;
  home?: string;
  maxBytes?: number;
  maxSignals?: number;
  maxPerSession?: number;
};

const MAX_SIGNAL_TEXT = 300;
const MAX_RULE_TEXT = 600;
const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).length;

const KINDS: [Exclude<SignalKind, "rule">, RegExp, number][] = [
  [
    "preference",
    /\b(?:i (?:prefer|like|want|need)|prefer|remember|from now on|going forward|please (?:use|keep)|by default|prefiero|recuerda|por defecto|a partir de ahora|je pr[eé]f[eè]re|par d[eé]faut|ich bevorzuge|eu prefiro|lembre)\b/i,
    3,
  ],
  [
    "correction",
    /\b(?:never|always|don'?t|do not|stop|instead|must|should(?:n'?t| not)?|avoid|wrong|not that|nunca|siempre|evita|no uses|no hagas|debes|jamais|toujours|[eé]vite|niemals|immer|vermeide|sempre|evite)\b|^no,/i,
    3,
  ],
  [
    "decision",
    /\b(?:we(?:'ll| will)|we decided|decided|decision|let'?s (?:go|use|keep)|go with|architecture|source of truth|decidimos|decisi[oó]n)\b/i,
    1,
  ],
];

// Text a harness or a paste put in the user's turn.
const INJECTED =
  /<(system-reminder|pasted_content|task-notification|cross-session-message|command-[a-z-]+|local-command-[a-z-]+|environment_context|user_instructions|ADDITIONAL_METADATA)\b[^>]*>[\s\S]*?(?:<\/\1[^>]*>|$)/g;
const NOT_TYPED = /^\s*(?:# AGENTS\.md|Caveat:|\[Request interrupted)/;
const NOISE =
  /^(?: {4}|\t)|^\s*(?:\+|-(?! )|@@|diff |index |at |\$ |>|\||[{}<])|^\s*(?:[A-Za-z]*Error|Traceback|FAIL|WARN|npm ERR)\b|Error:/;

/**
 * Clustering key that collapses numeric/ID/hash variants (e.g. "case 101" vs
 * "case 202") while preserving wording and negation words ("always" vs "never").
 */
export function clusterKeyOf(text: string): string {
  return text
    .toLowerCase()
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g,
      "#",
    )
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/g, "#")
    .replace(
      /\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2})?(?:z|[+-]\d{2}:?\d{2})?)?\b/g,
      "#",
    )
    .replace(/\d+/g, "#")
    .replace(/[^\p{L}\p{N}#]+/gu, " ")
    .replace(/#(?:\s+#)+/g, "#")
    .trim();
}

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
function repeatedBlocks(turns: RawTurn[]): Set<string> {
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
  project?: string;
  harnesses: Set<string>;
  sessions: Set<string>;
  occurrences: number;
  first: number;
  last: number;
};

/**
 * Round-robin interleaves scored clusters across harnesses so no single noisy
 * app fills the packet before smaller apps with useful evidence are included.
 */
function balanceAcrossHarnesses(ranked: Seen[]): Seen[] {
  const buckets = new Map<string, Seen[]>();
  for (const s of ranked) {
    const primary = [...s.harnesses].sort()[0] ?? "unknown";
    let list = buckets.get(primary);
    if (!list) {
      list = [];
      buckets.set(primary, list);
    }
    list.push(s);
  }
  const names = [...buckets.keys()].sort();
  if (names.length <= 1) return ranked;
  const out: Seen[] = [];
  let round = 0;
  for (;;) {
    let added = false;
    for (const name of names) {
      const item = buckets.get(name)?.[round];
      if (item) {
        out.push(item);
        added = true;
      }
    }
    if (!added) break;
    round++;
  }
  return out;
}

export function mineTurnsToPacket(options: MinePacketOptions): {
  packet: MemoryPacket;
  stats: MineStats;
} {
  const {
    turns,
    rules: rawRules = [],
    harnesses,
    sinceMs,
    now = new Date(),
    pii = true,
    home,
    maxBytes = 64 * 1024,
    maxSignals = 200,
    maxPerSession = 20,
  } = options;
  let redactions = 0;
  const redact = (text: string) => {
    const done = redactText(text, { pii, ...(home ? { home } : {}) });
    redactions += done.count;
    return done.text;
  };

  const templates = repeatedBlocks(turns);
  const mined = new Map<string, Seen>();
  const perSession = new Map<string, number>();
  let signalsFound = 0;

  for (const turn of turns) {
    if (NOT_TYPED.test(turn.text)) continue;
    const typed = blocks(turn.text)
      .filter((block) => !templates.has(block))
      .join("\n\n");
    if (!KINDS.some(([, pattern]) => pattern.test(typed))) continue;
    const at = turn.at ?? now.getTime();
    // Redact whole, before splitting could cut a secret out of its pattern.
    for (const sentence of sentences(redact(typed))) {
      const kind = KINDS.find(([, pattern]) => pattern.test(sentence));
      const ckey = clusterKeyOf(sentence);
      if (!kind || !ckey) continue;
      signalsFound++;
      // Keep scope distinct: never merge repo-scoped evidence across repos
      // into an unscoped global signal.
      const mapKey = `${turn.project ?? ""}\0${ckey}`;
      let seen = mined.get(mapKey);
      if (!seen) {
        const used = perSession.get(turn.session) ?? 0;
        if (used >= maxPerSession) continue;
        perSession.set(turn.session, used + 1);
        seen = {
          kind: kind[0],
          weight: kind[2],
          text: clip(sentence, MAX_SIGNAL_TEXT),
          ...(turn.project ? { project: turn.project } : {}),
          harnesses: new Set(),
          sessions: new Set(),
          occurrences: 0,
          first: at,
          last: at,
        };
        mined.set(mapKey, seen);
      }
      // The latest wording stands; at the same time, the first by sort order.
      const wording = clip(sentence, MAX_SIGNAL_TEXT);
      if (at > seen.last || (at === seen.last && wording < seen.text))
        seen.text = wording;
      seen.harnesses.add(turn.harness);
      seen.sessions.add(turn.session);
      seen.occurrences++;
      seen.first = Math.min(seen.first, at);
      seen.last = Math.max(seen.last, at);
    }
  }

  // Rules take turns by file, so one long file does not crowd out the rest.
  const files = rawRules.map((file) => ({
    project: file.project,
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
      const size = byteLength(JSON.stringify(rule));
      if (size > ruleBytes) continue;
      ruleBytes -= size;
      rules.push(rule);
    }

  const score = (s: Seen) => s.sessions.size * 3 + s.occurrences - 1 + s.weight;
  const rankedSeen = [...mined.values()].sort(
    (a, b) => score(b) - score(a) || b.last - a.last,
  );
  const balanced = balanceAcrossHarnesses(rankedSeen).map(
    (s): MemorySignal => ({
      kind: s.kind,
      text: s.text,
      ...(s.project ? { project: s.project } : {}),
      harnesses: [...s.harnesses].sort().slice(0, 10),
      occurrences: s.occurrences,
      firstSeen: new Date(s.first).toISOString(),
      lastSeen: new Date(s.last).toISOString(),
    }),
  );

  const packet: MemoryPacket = {
    version: 1,
    generatedAt: now.toISOString(),
    since: new Date(sinceMs).toISOString(),
    until: now.toISOString(),
    redaction: { applied: true, count: redactions },
    provenance: {
      sessions: harnesses.reduce((n, h) => n + h.sessions, 0),
      files: harnesses.reduce((n, h) => n + h.files, 0),
      harnesses: harnesses.slice(0, 20),
    },
    signals: [],
  };

  const candidates = [...rules, ...balanced];
  let bytes = byteLength(JSON.stringify(packet));
  let rulesSelected = 0;
  for (const signal of candidates) {
    if (packet.signals.length >= maxSignals) break;
    const size = byteLength(JSON.stringify(signal)) + 1;
    if (bytes + size > maxBytes) continue;
    bytes += size;
    packet.signals.push(signal);
    if (signal.kind === "rule") rulesSelected++;
  }

  return {
    packet,
    stats: {
      signalsFound,
      signalsClustered: mined.size,
      signalsSelected: packet.signals.length,
      signalsExcluded: Math.max(0, candidates.length - packet.signals.length),
      rulesSelected,
    },
  };
}
