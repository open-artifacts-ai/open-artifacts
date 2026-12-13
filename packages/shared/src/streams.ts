import { z } from "zod";

/**
 * Live telemetry streams (#3998, M4): shared names, caps, and wire schemas.
 * Gated behind Quonfig runtime flag `artifacts.streams` (default false).
 */

/** Valid stream name: lowercase alphanumeric, starting with a-z/0-9, up to 64 chars. */
export const STREAM_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const StreamNameSchema = z
  .string()
  .regex(STREAM_NAME_RE, "invalid stream name");

/**
 * Strict allowlisted action ID for bidirectional callbacks (v1, editors-only).
 * Never accepts arbitrary shell strings, spaces, or metacharacters.
 */
export const STREAM_ACTION_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const StreamActionIdSchema = z
  .string()
  .regex(STREAM_ACTION_RE, "invalid stream action id");

/** Bounded in-memory ring buffer per stream DO (zero D1 write amplification). */
export const STREAM_RING_BUFFER_SIZE = 200;
/** Maximum serialized frame size in UTF-8 bytes (16 KiB). */
export const STREAM_MAX_FRAME_BYTES = 16 * 1024;
/** Maximum accepted telemetry frames per second per producer. */
export const STREAM_MAX_FRAMES_PER_SEC = 5;
/** Maximum concurrent viewer WebSockets per stream. */
export const STREAM_MAX_VIEWERS = 50;
/** Maximum allowlisted action IDs a producer may declare. */
export const STREAM_MAX_ALLOWLIST_ACTIONS = 64;
/** Maximum stream names an artifact may declare in capabilities.streams. */
export const STREAM_MAX_CAPABILITY_NAMES = 16;

export const StreamFrameSchema = z.strictObject({
  seq: z.number().int().min(1),
  ts: z.number().int().min(0),
  data: z.unknown(),
});
export type StreamFrame = z.infer<typeof StreamFrameSchema>;

export const StreamActionBodySchema = z.strictObject({
  action: StreamActionIdSchema,
});
export type StreamActionBody = z.infer<typeof StreamActionBodySchema>;

export const StreamActionResultSchema = z.strictObject({
  ok: z.literal(true),
});
export type StreamActionResult = z.infer<typeof StreamActionResultSchema>;

export const StreamHealthSchema = z.strictObject({
  stream: StreamNameSchema,
  producerConnected: z.boolean(),
  lastFrameAt: z.number().int().min(0).nullable(),
  acceptedFrames: z.number().int().min(0),
  refusedFrames: z.number().int().min(0),
  activeViewers: z.number().int().min(0),
  bufferedFrames: z.number().int().min(0),
  allowedActions: z.array(StreamActionIdSchema),
});
export type StreamHealth = z.infer<typeof StreamHealthSchema>;

/** Most streams the Settings list reports (one health call each). */
export const STREAM_LIST_MAX = 50;

/** One row of GET /api/v1/streams: a stream the caller holds a live key for. */
export const StreamListItemSchema = z.strictObject({
  name: StreamNameSchema,
  /** Live write-only keys for this stream. */
  keys: z.number().int().min(1),
  /** Producer health; null when the stream hub could not be read. */
  health: StreamHealthSchema.nullable(),
});
export type StreamListItem = z.infer<typeof StreamListItemSchema>;
export const StreamListSchema = z.array(StreamListItemSchema);

export const StreamHealthInputSchema = z.strictObject({
  stream: StreamNameSchema.describe(
    "Name of the live telemetry stream to inspect (lowercase alphanumeric, dots, dashes, underscores; 1-64 chars).",
  ),
});
export type StreamHealthInput = z.infer<typeof StreamHealthInputSchema>;

/** Wire messages sent from StreamHub DO to viewer WebSockets. */
export const StreamViewerWireSchema = z.union([
  z.strictObject({
    type: z.literal("frame"),
    seq: z.number().int().min(1),
    ts: z.number().int().min(0),
    data: z.unknown(),
  }),
  z.strictObject({
    type: z.literal("status"),
    producerConnected: z.boolean(),
  }),
]);
export type StreamViewerWire = z.infer<typeof StreamViewerWireSchema>;

/**
 * `oa-bus keys create --scope stream --name <stream>` (#3998 Slice 3b). A bus
 * machine token may only open a pending request; a person approves it in a
 * browser, and only then is the key minted. The machine token never mints.
 */
export const StreamKeyRequestInputSchema = z.strictObject({
  stream: StreamNameSchema,
  /** The key's label in Settings; the approver can change it. */
  label: z.string().min(1).max(80).optional(),
});
export type StreamKeyRequestInput = z.infer<typeof StreamKeyRequestInputSchema>;

export const StreamKeyRequestCreatedSchema = z.strictObject({
  /** The polling secret: only the CLI holds it (the server keeps its hash). */
  pollSecret: z.string(),
  /** What the person compares with the terminal, e.g. "K7M4-9Q2P". */
  userCode: z.string(),
  /** The instance's own approval page for this request. */
  approveUrl: z.string(),
  /** ISO time the request lapses (about 10 minutes). */
  expiresAt: z.string(),
  /** Seconds to wait between polls. */
  intervalSec: z.number().int().positive(),
});
export type StreamKeyRequestCreated = z.infer<
  typeof StreamKeyRequestCreatedSchema
>;

export const StreamKeyPollInputSchema = z.strictObject({
  pollSecret: z.string().min(16).max(128),
});
export type StreamKeyPollInput = z.infer<typeof StreamKeyPollInputSchema>;

/** Poll answer. `key` is present exactly once, on the claim. */
export const StreamKeyPollResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("pending") }),
  z.strictObject({
    status: z.literal("approved"),
    key: z.string(),
    stream: StreamNameSchema,
    keyId: z.string(),
  }),
  z.strictObject({ status: z.literal("denied") }),
  z.strictObject({ status: z.literal("expired") }),
  z.strictObject({ status: z.literal("failed"), reason: z.string() }),
  /** The key was already handed over (a second claim gets nothing). */
  z.strictObject({ status: z.literal("claimed") }),
]);
export type StreamKeyPollResult = z.infer<typeof StreamKeyPollResultSchema>;
