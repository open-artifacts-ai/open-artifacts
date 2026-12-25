import {
  CAPTURE_MEETING_LIMITS,
  CAPTURE_MEETINGS_FLAG,
  isAllowedTranscriptFilename,
  type MeetingCaptureFormat,
  type MeetingCaptureInput,
  type MeetingCaptureResult,
  type Member,
  stripNameControls,
} from "@oa/shared";
import {
  callerOf,
  capOfCaller,
  planOfMember,
  suspendedMember,
} from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { refuseViewOnly } from "../billing/plan.js";
import { type Cap, refundAll, takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { logInfo, logWarn } from "../log.js";
import {
  publishMeetingMarkdown,
  resolveMeetingFolder,
} from "../page-reads/index.js";
import { utf8Encoder } from "../util/text.js";

// #5723: Zero-Bot Meeting Transcript Capture service.
// Behind Quonfig flag `capture.meetings` (default false in production).
// Strictly deterministic: zero automatic LLM calls on save.
// Never logs transcript content, titles, filenames, or participant names.

export type ParsedSpeakerTurn = {
  timestamp: string | null;
  speaker: string | null;
  text: string;
};

export type ParsedMeetingTranscript = {
  title: string;
  meetingFormat: MeetingCaptureFormat;
  meetingDate: string | null;
  capturedDate: string;
  participants: string[];
  turns: ParsedSpeakerTurn[];
  lineCount: number;
  markdown: string;
};

const NON_SPEAKER_LABELS = new Set([
  "note",
  "notes",
  "webvtt",
  "style",
  "region",
  "kind",
  "language",
  "http",
  "https",
  "ftp",
  "mailto",
  "url",
  "link",
  "date",
  "meeting date",
  "time",
  "duration",
  "title",
  "meeting",
  "subject",
  "topic",
  "attendees",
  "participants",
  "speakers",
  "summary",
  "transcript",
  "decisions",
  "key decisions",
  "action items",
  "open questions",
  "next steps",
  "agenda",
  "location",
  "recording",
  "source",
]);

const VTT_CUE_TIME_RE =
  /^\s*((?:\d{1,2}:)?\d{2}:\d{2}\.\d{3})\s*-->\s*(?:\d{1,2}:)?\d{2}:\d{2}\.\d{3}/;
const SRT_CUE_TIME_RE =
  /^\s*(\d{2}:\d{2}:\d{2},\d{3})\s*-->\s*\d{2}:\d{2}:\d{2},\d{3}/;
const INLINE_HTML_TAG_RE = /<[^<>]*>/g;
const TIMESTAMP_TOKEN_RE = /^(?:\d{1,2}:)?\d{2}:\d{2}(?:[.,]\d{1,3})?$/;
const ISO_DATE_RE = /\b(20\d{2}-\d{2}-\d{2})\b/;
const HEADER_DATE_RE = /^\s*(?:meeting\s+)?date\s*:\s*(.+)$/i;
const HEADER_TITLE_RE = /^\s*(?:title|meeting|subject)\s*:\s*(.+)$/i;
const MD_H1_RE = /^\s*#\s+(.+)$/;

// Speaker-timestamped plain-text patterns covering Granola, Zoom, Meet, Fireflies, Fathom, and DoR v6 sample.
const LEADING_TIME_SPEAKER_RE =
  /^\s*[[(]?((?:\d{1,2}:)?\d{2}:\d{2}(?:[.,]\d{1,3})?)[\])]?\s+(?:\*\*([^*]{1,64})\*\*|([A-Za-zÀ-ÖØ-öø-ÿ0-9][\wÀ-ÖØ-öø-ÿ .,'()-]{0,58}))\s*:\s*(.+)$/;
const SPEAKER_PAREN_TIME_RE =
  /^\s*(?:\*\*([^*]{1,64})\*\*|([A-Za-zÀ-ÖØ-öø-ÿ0-9][\wÀ-ÖØ-öø-ÿ .,'-]{0,58}))\s*[[(]?((?:\d{1,2}:)?\d{2}:\d{2}(?:[.,]\d{1,3})?)[\])]?\s*:\s*(.+)$/;
const PLAIN_SPEAKER_RE =
  /^\s*(?:[-*]\s+)?(?:\*\*([^*]{1,64})\*\*|([A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9 .,'-]{0,48}))\s*:\s+(.+)$/;
const BRACKET_SPEAKER_RE =
  /^\s*\[((?:\d{1,2}:)?\d{2}:\d{2}(?:[.,]\d{1,3})?)\]\s+([^:\n]{1,64})\s*:\s*(.+)$/;
const SPEAKER_ONLY_TIME_RE =
  /^\s*\[([A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9 .,'-]{0,48})\]\s+(.+)$/;

function normalizeText(raw: string): string {
  // Strip UTF-8 BOM, normalize line endings, remove unsafe control characters.
  const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const normalized = withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  let out = "";
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (
      code === 0x0a || // \n
      code === 0x09 || // \t
      (code >= 0x20 && code !== 0x7f)
    ) {
      out += normalized[i];
    }
  }
  return out;
}

function sanitizeInline(raw: string, maxChars: number): string {
  return stripNameControls(raw)
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function escapeHtmlAngles(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function neutralizeMarkdownInline(text: string): string {
  return escapeHtmlAngles(text)
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

function formatShortTimestamp(raw: string): string {
  const cleaned = raw.trim().replace(/,/, ".").split(".")[0] ?? raw.trim();
  const parts = cleaned.split(":");
  if (parts.length === 3 && parts[0] === "00") {
    return `${parts[1]}:${parts[2]}`;
  }
  return cleaned;
}

function looksLikeValidSpeaker(name: string): boolean {
  const trimmed = name.trim().replace(/\s+/g, " ");
  if (trimmed.length < 1 || trimmed.length > 64) return false;
  if (TIMESTAMP_TOKEN_RE.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (NON_SPEAKER_LABELS.has(lower)) return false;
  if (/^https?$/i.test(trimmed)) return false;
  if (/^\d+$/.test(trimmed)) return false;
  if (/[<>]/.test(trimmed)) return false;
  // Avoid prose fragments with too many words (e.g. "Note that we agreed to").
  const words = trimmed.split(/\s+/);
  if (words.length > 6) return false;
  return true;
}

function addParticipant(
  list: string[],
  seen: Set<string>,
  rawSpeaker: string | null,
): void {
  if (!rawSpeaker) return;
  const clean = sanitizeInline(rawSpeaker, 64);
  if (!looksLikeValidSpeaker(clean)) return;
  const key = clean.toLowerCase();
  if (seen.has(key)) return;
  if (list.length >= CAPTURE_MEETING_LIMITS.maxParticipants) return;
  seen.add(key);
  list.push(clean);
}

function detectFormat(text: string, filename?: string): MeetingCaptureFormat {
  const trimmed = text.trimStart();
  if (/^WEBVTT(?:\s|$)/i.test(trimmed)) return "vtt";
  const lines = trimmed.split("\n").slice(0, 12);
  for (let i = 0; i < lines.length; i++) {
    if (SRT_CUE_TIME_RE.test(lines[i] ?? "")) return "srt";
    if (VTT_CUE_TIME_RE.test(lines[i] ?? "")) return "vtt";
  }
  const lowerName = (filename ?? "").trim().toLowerCase();
  if (lowerName.endsWith(".vtt")) return "vtt";
  if (lowerName.endsWith(".srt")) return "srt";
  if (lowerName.endsWith(".md")) return "md";
  if (/^---\n[\s\S]*?\n---\n/.test(trimmed) || /^#{1,3}\s+\S/m.test(trimmed)) {
    return "md";
  }
  return "txt";
}

function stripVttMarkup(line: string): string {
  return line
    .replace(/<\d{1,2}:\d{2}:\d{2}\.\d{3}>/g, "")
    .replace(/<\d{2}:\d{2}\.\d{3}>/g, "")
    .replace(INLINE_HTML_TAG_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Linear-time WebVTT voice tag parser (`<v[.class...] Speaker>text</v>`).
 * Avoids regex backtracking on pathological inputs such as `"<v" + ".".repeat(60) + ">"`.
 */
function parseVttVoiceTag(
  input: string,
): { speaker: string; body: string } | null {
  if (input.length < 4 || input[0] !== "<") return null;
  const tagChar = input[1];
  if (tagChar !== "v" && tagChar !== "V") return null;
  const closeIdx = input.indexOf(">", 2);
  if (closeIdx === -1) return null;
  const header = input.slice(2, closeIdx);
  // Header is optional `.class` segments followed by whitespace and speaker name.
  let wsIdx = -1;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      wsIdx = i;
      break;
    }
  }
  if (wsIdx === -1) return null;
  if (wsIdx > 0 && header[0] !== ".") return null;
  const speaker = header.slice(wsIdx).trim();
  if (!speaker) return null;
  let body = input.slice(closeIdx + 1);
  if (body.length >= 4 && body.slice(-4).toLowerCase() === "</v>") {
    body = body.slice(0, -4);
  }
  return { speaker, body };
}

function parseVttOrSrt(
  text: string,
  format: "vtt" | "srt",
): { turns: ParsedSpeakerTurn[]; participants: string[] } {
  const cueRe = format === "vtt" ? VTT_CUE_TIME_RE : SRT_CUE_TIME_RE;
  const blocks = text.split(/\n{2,}/);
  const turns: ParsedSpeakerTurn[] = [];
  const participants: string[] = [];
  const seen = new Set<string>();

  for (const block of blocks) {
    const rawLines = block
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (rawLines.length === 0) continue;

    // Skip WebVTT preamble and style/note/region blocks.
    if (format === "vtt") {
      const head = rawLines[0] ?? "";
      if (
        /^WEBVTT(?:\s|$)/i.test(head) ||
        /^NOTE(?:\s|$)/i.test(head) ||
        /^STYLE(?:\s|$)/i.test(head) ||
        /^REGION(?:\s|$)/i.test(head)
      ) {
        continue;
      }
    }

    const timeLineIdx = rawLines.findIndex((l) => cueRe.test(l));
    if (timeLineIdx === -1) continue;
    const match = cueRe.exec(rawLines[timeLineIdx] ?? "");
    const timestamp = match?.[1] ? formatShortTimestamp(match[1]) : null;
    const cueBodyLines = rawLines.slice(timeLineIdx + 1);
    if (cueBodyLines.length === 0) continue;

    const joined = cueBodyLines.join(" ").trim();
    if (!joined) continue;

    let speaker: string | null = null;
    let body = joined;

    const voiceMatch = parseVttVoiceTag(joined);
    if (voiceMatch) {
      const candidate = sanitizeInline(voiceMatch.speaker, 64);
      if (looksLikeValidSpeaker(candidate)) {
        speaker = candidate;
      }
      body = stripVttMarkup(voiceMatch.body);
    } else {
      const stripped = stripVttMarkup(joined);
      const speakerMatch =
        /^([^:\n]{1,64}):\s+(.+)$/.exec(stripped) ??
        /^\[([^\]]{1,64})\]\s+(.+)$/.exec(stripped);
      if (speakerMatch && looksLikeValidSpeaker(speakerMatch[1] ?? "")) {
        speaker = sanitizeInline(speakerMatch[1] ?? "", 64);
        body = (speakerMatch[2] ?? "").trim();
      } else {
        body = stripped;
      }
    }

    if (!body) continue;
    addParticipant(participants, seen, speaker);
    turns.push({ timestamp, speaker, text: body });
  }

  return { turns, participants };
}

function parsePlainOrMarkdown(text: string): {
  turns: ParsedSpeakerTurn[];
  participants: string[];
  headerTitle: string | null;
  headerDate: string | null;
} {
  const lines = text.split("\n");
  const turns: ParsedSpeakerTurn[] = [];
  const participants: string[] = [];
  const seen = new Set<string>();
  let headerTitle: string | null = null;
  let headerDate: string | null = null;
  let inFrontmatter = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();

    if (i === 0 && trimmed === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === "---") {
        inFrontmatter = false;
        continue;
      }
      const tm = HEADER_TITLE_RE.exec(trimmed);
      if (tm && !headerTitle) {
        headerTitle = sanitizeInline(
          (tm[1] ?? "").replace(/^["']|["']$/g, ""),
          CAPTURE_MEETING_LIMITS.maxTitleChars,
        );
      }
      const dm = HEADER_DATE_RE.exec(trimmed);
      if (dm && !headerDate) {
        headerDate = sanitizeMeetingDate(
          (dm[1] ?? "").replace(/^["']|["']$/g, ""),
        );
      }
      continue;
    }

    if (!trimmed) continue;

    if (i < 12) {
      if (!headerTitle) {
        const h1 = MD_H1_RE.exec(trimmed);
        if (h1) {
          headerTitle = sanitizeInline(
            h1[1] ?? "",
            CAPTURE_MEETING_LIMITS.maxTitleChars,
          );
          continue;
        }
        const tm = HEADER_TITLE_RE.exec(trimmed);
        if (tm) {
          headerTitle = sanitizeInline(
            tm[1] ?? "",
            CAPTURE_MEETING_LIMITS.maxTitleChars,
          );
          continue;
        }
      }
      if (!headerDate) {
        const dm = HEADER_DATE_RE.exec(trimmed);
        if (dm) {
          headerDate = sanitizeMeetingDate(dm[1] ?? "");
          continue;
        }
      }
    }

    // 1. `[00:01:23] Maya Chen: text`
    const bracket = BRACKET_SPEAKER_RE.exec(trimmed);
    if (bracket && looksLikeValidSpeaker(bracket[2] ?? "")) {
      const speaker = sanitizeInline(bracket[2] ?? "", 64);
      const body = (bracket[3] ?? "").trim();
      if (body) {
        addParticipant(participants, seen, speaker);
        turns.push({
          timestamp: formatShortTimestamp(bracket[1] ?? ""),
          speaker,
          text: body,
        });
        continue;
      }
    }

    // 2. `09:14  Maya Chen: text` (DoR v6 sample, Zoom, Meet, Fireflies)
    const leading = LEADING_TIME_SPEAKER_RE.exec(trimmed);
    if (leading) {
      const rawSpeaker = leading[2] ?? leading[3] ?? "";
      if (looksLikeValidSpeaker(rawSpeaker)) {
        const speaker = sanitizeInline(rawSpeaker, 64);
        const body = (leading[4] ?? "").trim();
        if (body) {
          addParticipant(participants, seen, speaker);
          turns.push({
            timestamp: formatShortTimestamp(leading[1] ?? ""),
            speaker,
            text: body,
          });
          continue;
        }
      }
    }

    // 3. `Maya Chen (09:14): text` or `**Maya Chen** (09:14): text`
    const paren = SPEAKER_PAREN_TIME_RE.exec(trimmed);
    if (paren) {
      const rawSpeaker = paren[1] ?? paren[2] ?? "";
      if (looksLikeValidSpeaker(rawSpeaker)) {
        const speaker = sanitizeInline(rawSpeaker, 64);
        const body = (paren[4] ?? "").trim();
        if (body) {
          addParticipant(participants, seen, speaker);
          turns.push({
            timestamp: formatShortTimestamp(paren[3] ?? ""),
            speaker,
            text: body,
          });
          continue;
        }
      }
    }

    // 4. `Maya Chen: text` (avoiding URLs and metadata lines)
    const plain = PLAIN_SPEAKER_RE.exec(trimmed);
    if (plain) {
      const rawSpeaker = plain[1] ?? plain[2] ?? "";
      if (looksLikeValidSpeaker(rawSpeaker)) {
        const speaker = sanitizeInline(rawSpeaker, 64);
        const body = (plain[3] ?? "").trim();
        if (body && !body.startsWith("//")) {
          addParticipant(participants, seen, speaker);
          turns.push({ timestamp: null, speaker, text: body });
          continue;
        }
      }
    }

    // 5. `[Maya Chen] text`
    const bracketOnly = SPEAKER_ONLY_TIME_RE.exec(trimmed);
    if (bracketOnly && looksLikeValidSpeaker(bracketOnly[1] ?? "")) {
      const speaker = sanitizeInline(bracketOnly[1] ?? "", 64);
      const body = (bracketOnly[2] ?? "").trim();
      if (body) {
        addParticipant(participants, seen, speaker);
        turns.push({ timestamp: null, speaker, text: body });
        continue;
      }
    }

    // Continuation or plain prose line.
    if (turns.length > 0 && turns[turns.length - 1]?.speaker !== null) {
      const prev = turns[turns.length - 1];
      if (prev) prev.text = `${prev.text} ${trimmed}`;
    } else {
      turns.push({ timestamp: null, speaker: null, text: trimmed });
    }
  }

  return { turns, participants, headerTitle, headerDate };
}

function sanitizeMeetingDate(raw: string | undefined): string | null {
  if (!raw) return null;
  const clean = sanitizeInline(raw, CAPTURE_MEETING_LIMITS.maxDateChars);
  if (!clean) return null;
  const iso = ISO_DATE_RE.exec(clean);
  if (iso?.[1]) return iso[1];
  const parsed = Date.parse(clean);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return clean;
}

function titleFromFilename(filename: string | undefined): string | null {
  if (!filename) return null;
  const base = filename.trim().split(/[/\\]/).pop() ?? "";
  if (!base) return null;
  const stem = base
    .replace(/\.(vtt|srt|md|txt)$/i, "")
    .replace(/^20\d{2}-\d{2}-\d{2}[-_\s]+/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stem) return null;
  return sanitizeInline(stem, CAPTURE_MEETING_LIMITS.maxTitleChars);
}

function safeFence(content: string): string {
  let maxTildes = 2;
  for (const m of content.matchAll(/~+/g)) {
    if (m[0].length > maxTildes) maxTildes = m[0].length;
  }
  return "~".repeat(maxTildes + 1);
}

const FORMAT_LABELS: Record<MeetingCaptureFormat, string> = {
  vtt: "WebVTT",
  srt: "SRT",
  md: "Markdown",
  txt: "Text",
};

/**
 * Pure deterministic parser: transforms raw transcript text (`.vtt`, `.srt`,
 * `.md`, `.txt`, Zoom/Meet/Granola/Fireflies/Fathom exports, or plain prose)
 * into a structured Meeting Markdown document with zero LLM calls.
 */
export function parseMeetingTranscript(args: {
  transcript: string;
  filename?: string;
  title?: string;
  meetingDate?: string;
  now?: number;
}): ParsedMeetingTranscript {
  const normalized = normalizeText(args.transcript);
  const trimmed = normalized.trim();
  if (!trimmed) {
    throw new ApiError("bad_request", "Add some text before saving.");
  }

  const capturedDate = new Date(args.now ?? Date.now())
    .toISOString()
    .slice(0, 10);
  const meetingFormat = detectFormat(normalized, args.filename);
  const lineCount = normalized
    .split("\n")
    .filter((l) => l.trim().length > 0).length;

  let turns: ParsedSpeakerTurn[] = [];
  let participants: string[] = [];
  let headerTitle: string | null = null;
  let headerDate: string | null = null;

  if (meetingFormat === "vtt" || meetingFormat === "srt") {
    const parsed = parseVttOrSrt(normalized, meetingFormat);
    turns = parsed.turns;
    participants = parsed.participants;
  } else {
    const parsed = parsePlainOrMarkdown(normalized);
    turns = parsed.turns;
    participants = parsed.participants;
    headerTitle = parsed.headerTitle;
    headerDate = parsed.headerDate;
  }

  const filenameDateMatch = args.filename
    ? ISO_DATE_RE.exec(args.filename)
    : null;
  const meetingDate =
    sanitizeMeetingDate(args.meetingDate) ??
    headerDate ??
    filenameDateMatch?.[1] ??
    null;

  const explicitTitle = args.title
    ? sanitizeInline(args.title, CAPTURE_MEETING_LIMITS.maxTitleChars)
    : "";
  const title =
    explicitTitle ||
    headerTitle ||
    titleFromFilename(args.filename) ||
    (meetingDate
      ? `Meeting transcript (${meetingDate})`
      : "Meeting transcript");

  const safeTitle = neutralizeMarkdownInline(title);
  const dateLabel = meetingDate
    ? neutralizeMarkdownInline(meetingDate)
    : "Date unknown";
  const frontmatter = [
    "---",
    "type: meeting",
    "source: meeting_transcript",
    `meeting_format: ${JSON.stringify(meetingFormat)}`,
    `meeting_date: ${meetingDate ? JSON.stringify(meetingDate) : "null"}`,
    `captured_at: ${JSON.stringify(capturedDate)}`,
    `participants: ${JSON.stringify(participants)}`,
    "ai_used: false",
    "---",
  ];

  const attendeeLines =
    participants.length > 0
      ? participants.map((p) => `- ${neutralizeMarkdownInline(p)}`)
      : ["*Attendees not identified*"];

  const turnLines = turns.map((turn) => {
    const safeText = neutralizeMarkdownInline(turn.text);
    if (turn.speaker) {
      const safeSpeaker = neutralizeMarkdownInline(turn.speaker);
      const prefix = turn.timestamp ? `${turn.timestamp} ` : "";
      return `**${prefix}${safeSpeaker}:** ${safeText}`;
    }
    if (turn.timestamp) {
      return `**${turn.timestamp}:** ${safeText}`;
    }
    return safeText;
  });

  const fence = safeFence(trimmed);
  const markdownLines = [
    ...frontmatter,
    "",
    `# ${safeTitle}`,
    "",
    `Meeting: ${dateLabel} · Captured: ${capturedDate} · Format: ${FORMAT_LABELS[meetingFormat]}`,
    "",
    "> Saved privately with no AI credits used. Ask `@Assistant` to summarize, extract action items, or propose private memories on demand.",
    "",
    "## Attendees",
    "",
    ...attendeeLines,
    "",
    "## Decisions",
    "",
    "*Available after you request a summary.*",
    "",
    "## Action items",
    "",
    "*Available after you request a summary.*",
    "",
    "## Open questions",
    "",
    "*Available after you request a summary.*",
    "",
    "## Transcript",
    "",
    ...(turnLines.length > 0
      ? turnLines
          .map((l) => `${l}\n`)
          .join("\n")
          .split("\n")
      : ["*No structured turns extracted.*"]),
    "",
    "---",
    "",
    `### Verbatim transcript (${lineCount} ${lineCount === 1 ? "line" : "lines"})`,
    "",
    `${fence}text`,
    trimmed,
    fence,
  ];

  return {
    title,
    meetingFormat,
    meetingDate,
    capturedDate,
    participants,
    turns,
    lineCount,
    markdown: markdownLines.join("\n").replace(/\n{4,}/g, "\n\n\n"),
  };
}

function splitMeetingRateCaps(userId: string, now: number): Cap[] {
  const iso = new Date(now).toISOString();
  const hourBucket = iso.slice(0, 13);
  const dayBucket = iso.slice(0, 10);
  return [
    [`cap_meeting:h:${userId}`, CAPTURE_MEETING_LIMITS.hourlyCap, hourBucket],
    [`cap_meeting:d:${userId}`, CAPTURE_MEETING_LIMITS.dailyCap, dayBucket],
  ];
}

/**
 * Capture an existing meeting transcript into a private (`Only me`) structured
 * Meeting Markdown artifact (#5723). Zero automatic LLM calls are performed.
 */
export async function captureMeetingTranscript(
  env: Env,
  user: Member,
  input: MeetingCaptureInput,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  now = Date.now(),
): Promise<MeetingCaptureResult> {
  // Defense-in-depth flag check (route policy also enforces 404 before auth).
  const flags = await runtimeFlags(env, user, ctx, {
    allowStale: false,
    only: [CAPTURE_MEETINGS_FLAG],
  });
  if (flags[CAPTURE_MEETINGS_FLAG] !== true) {
    throw new ApiError("not_found", "Not found");
  }

  // Enforce org permission and view-only billing lock before parsing, consuming
  // rate-limit slots, or auto-creating the Meetings folder.
  if (
    !orgCan(user, "artifact.create", {
      cap: capOfCaller(callerOf(user)),
      suspended: suspendedMember(user),
    })
  ) {
    throw new ApiError(
      "forbidden",
      "You don't have permission to capture meeting transcripts.",
    );
  }
  refuseViewOnly(planOfMember(user));

  if (input.filename && !isAllowedTranscriptFilename(input.filename)) {
    throw new ApiError(
      "bad_request",
      "Choose a .vtt, .srt, .md or .txt transcript.",
    );
  }

  const byteLen = utf8Encoder.encode(input.transcript).byteLength;
  if (byteLen > CAPTURE_MEETING_LIMITS.maxBytes) {
    throw new ApiError(
      "too_large",
      "Transcript is too large. Choose a file up to 1 MB.",
    );
  }

  const parsed = parseMeetingTranscript({
    transcript: input.transcript,
    filename: input.filename,
    title: input.title,
    meetingDate: input.meetingDate,
    now,
  });

  const caps = splitMeetingRateCaps(user.id, now);
  const refusedCap = await takeAll(env, caps);
  if (refusedCap !== -1) {
    throw new ApiError(
      "rate_limited",
      refusedCap === 0
        ? "Hourly meeting capture limit reached. Try again soon."
        : "Daily meeting capture limit reached. Try again tomorrow.",
    );
  }

  try {
    const folder = await resolveMeetingFolder(env, user, input.folderId);
    const description = parsed.meetingDate
      ? `Meeting transcript (${parsed.meetingDate})`
      : `Meeting transcript (captured ${parsed.capturedDate})`;

    const published = await publishMeetingMarkdown(
      env,
      user,
      {
        title: parsed.title,
        description,
        markdown: parsed.markdown,
        folderId: folder.folderId,
      },
      now,
      ctx,
    );

    logInfo("meeting_transcript_captured", {
      format: parsed.meetingFormat,
      lineCount: parsed.lineCount,
      participantCount: parsed.participants.length,
    });

    return {
      id: published.id,
      title: parsed.title,
      format: "markdown",
      meetingFormat: parsed.meetingFormat,
      folderId: folder.folderId,
      folderName: folder.folderName,
      visibility: "private",
      meetingDate: parsed.meetingDate,
      participants: parsed.participants,
      lineCount: parsed.lineCount,
      turnCount: parsed.turns.length,
      aiUsed: false,
    };
  } catch (err) {
    await refundAll(env, caps).catch(() => {});
    if (!(err instanceof ApiError)) {
      logWarn("meeting_transcript_capture_failed", err);
    }
    throw err;
  }
}
