/**
 * Live telemetry stream constants (#3998, M4): zero-dependency leaf so Workers
 * Durable Object entrypoints can import stream caps/regexes without pulling Zod.
 */

/** Valid stream name: lowercase alphanumeric, starting with a-z/0-9, up to 64 chars. */
export const STREAM_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Strict allowlisted action ID for bidirectional callbacks (v1, editors-only).
 * Never accepts arbitrary shell strings, spaces, or metacharacters.
 */
export const STREAM_ACTION_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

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
