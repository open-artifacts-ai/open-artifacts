import { z } from "zod";

/**
 * Zero-Bot Meeting Transcript Capture (#5723, behind `capture.meetings`).
 *
 * Parses existing transcripts (`.vtt`, `.srt`, `.md`, `.txt`) deterministically
 * into private (`Only me`) structured Meeting Markdown artifacts in `Meetings`
 * (or a chosen writable personal folder) with zero automatic LLM spend on save.
 */

export const DEFAULT_MEETINGS_FOLDER_NAME = "Meetings" as const;

export const MEETING_TRANSCRIPT_EXTENSIONS = [
  ".vtt",
  ".srt",
  ".md",
  ".txt",
] as const;

export const MEETING_TRANSCRIPT_ACCEPT = ".vtt,.srt,.txt,.md" as const;

export const MeetingCaptureFormatSchema = z.enum(["vtt", "srt", "md", "txt"]);
export type MeetingCaptureFormat = z.infer<typeof MeetingCaptureFormatSchema>;

/** Hard size and rate caps for meeting transcript capture (#5723). */
export const CAPTURE_MEETING_LIMITS = {
  /** Maximum UTF-8 byte size for a transcript file or request payload. */
  maxBytes: 1024 * 1024,
  /** Maximum JSON HTTP body size (1 MiB transcript + JSON escaping headroom). */
  maxBodyBytes: 1024 * 1024 + 512 * 1024,
  /** Maximum transcript characters accepted. */
  maxChars: 500_000,
  /** Maximum explicit or inferred title length. */
  maxTitleChars: 200,
  /** Maximum optional source filename length. */
  maxFilenameChars: 200,
  /** Maximum optional meetingDate string length. */
  maxDateChars: 64,
  /** Maximum unique speakers extracted into the Attendees list. */
  maxParticipants: 64,
  /** Maximum meeting captures per user per UTC hour. */
  hourlyCap: 30,
  /** Maximum meeting captures per user per UTC day. */
  dailyCap: 100,
} as const;

/** Sample transcript shown by the DoR v6 "Try sample" control. */
export const SAMPLE_MEETING_FILENAME = "Launch planning.txt" as const;
export const SAMPLE_MEETING_TRANSCRIPT = [
  "09:14  Maya Chen: We agreed to launch on Tuesday.",
  "09:16  Sam Lee: I'll send the checklist on Monday.",
  "09:19  Maya Chen: Who owns support after launch?",
].join("\n");

const ALLOWED_TRANSCRIPT_EXT_RE = /\.(vtt|srt|md|txt)$/i;

export function isAllowedTranscriptFilename(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && ALLOWED_TRANSCRIPT_EXT_RE.test(trimmed);
}

/** POST /api/v1/capture/meeting request body. */
export const MeetingCaptureInputSchema = z
  .object({
    transcript: z
      .string()
      .min(1, "Add some text before saving.")
      .max(CAPTURE_MEETING_LIMITS.maxChars),
    filename: z
      .string()
      .max(CAPTURE_MEETING_LIMITS.maxFilenameChars)
      .optional(),
    title: z.string().max(CAPTURE_MEETING_LIMITS.maxTitleChars).optional(),
    meetingDate: z.string().max(CAPTURE_MEETING_LIMITS.maxDateChars).optional(),
    /**
     * Destination folder ID in the caller's personal space.
     * - `undefined`: save into the caller's personal `Meetings` folder (auto-created if absent).
     * - `null`: save at Library root (Unfiled).
     * - `string`: save into that verified writable personal folder.
     */
    folderId: z.string().max(128).nullable().optional(),
  })
  .strict();
export type MeetingCaptureInput = z.infer<typeof MeetingCaptureInputSchema>;

/** POST /api/v1/capture/meeting response body (201 Created). */
export const MeetingCaptureResultSchema = z.object({
  id: z.string(),
  title: z.string(),
  format: z.literal("markdown"),
  meetingFormat: MeetingCaptureFormatSchema,
  folderId: z.string().nullable(),
  folderName: z.string().nullable(),
  visibility: z.literal("private"),
  meetingDate: z.string().nullable(),
  participants: z.array(z.string()),
  lineCount: z.number().int().min(0),
  turnCount: z.number().int().min(0),
  aiUsed: z.literal(false),
});
export type MeetingCaptureResult = z.infer<typeof MeetingCaptureResultSchema>;
