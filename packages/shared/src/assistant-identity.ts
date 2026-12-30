import { z } from "zod";
import {
  ANIMALS,
  type AnimalId,
  PRESENCE_PALETTE_SIZE,
} from "./viewer-presence.js";

/** #6108: Per-member Assistant personalization (@handle + custom/animal avatar). */

export const ASSISTANT_HANDLE_MIN = 2;
export const ASSISTANT_HANDLE_MAX = 24;
export const ASSISTANT_HANDLE_RE = /^[A-Za-z0-9_]{2,24}$/;

/** Max raw upload size for custom assistant avatar photos: 2 MB. */
export const ASSISTANT_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
/** Allowed raster MIME types (magic-byte verified server-side; never SVG/GIF/HEIC). */
export const ASSISTANT_AVATAR_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;
export type AssistantAvatarMimeType = (typeof ASSISTANT_AVATAR_TYPES)[number];
export const AssistantAvatarMimeTypeSchema = z.enum(ASSISTANT_AVATAR_TYPES);

export const ASSISTANT_AVATAR_KINDS = ["default", "animal", "upload"] as const;
export type AssistantAvatarKind = (typeof ASSISTANT_AVATAR_KINDS)[number];

/** Reserved keywords (case-insensitive) that cannot be claimed as a personal assistant handle. */
export const ASSISTANT_RESERVED_HANDLES: ReadonlySet<string> = new Set([
  "everyone",
  "here",
  "all",
  "system",
  "admin",
  "support",
  "billing",
  "owner",
  "root",
  "channel",
  "nobody",
  "anonymous",
  "guest",
  "member",
  "agent",
  "openartifacts",
  "open_artifacts",
  "oa",
]);

const ANIMAL_ID_SET: ReadonlySet<string> = new Set(ANIMALS.map((a) => a.id));

export function isValidAssistantAnimal(id: string): id is AnimalId {
  return ANIMAL_ID_SET.has(id);
}

export const AssistantAnimalIdSchema = z
  .string()
  .refine(isValidAssistantAnimal, "Choose a valid built-in animal mark.");

export const AssistantAvatarColorSchema = z
  .number()
  .int()
  .min(0)
  .max(PRESENCE_PALETTE_SIZE - 1);

export const AssistantAvatarSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("default") }),
  z.object({
    kind: z.literal("animal"),
    animal: AssistantAnimalIdSchema,
    color: AssistantAvatarColorSchema,
  }),
  z.object({
    kind: z.literal("upload"),
    url: z.string(),
    version: z.number().int().min(1),
  }),
]);
export type AssistantAvatar = z.infer<typeof AssistantAvatarSchema>;

export const AssistantAvatarPatchSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("default") }),
  z.strictObject({
    kind: z.literal("animal"),
    animal: AssistantAnimalIdSchema,
    color: AssistantAvatarColorSchema,
  }),
]);
export type AssistantAvatarPatch = z.infer<typeof AssistantAvatarPatchSchema>;

export const AssistantIdentitySchema = z.object({
  /** Custom handle without `@`, or null when using default `@Assistant`. */
  handle: z.string().nullable(),
  /** Display handle with `@`, e.g. `@Jarvis` or `@Assistant`. */
  displayHandle: z.string(),
  /** Universal fallback alias for the caller's own assistant. */
  fallbackHandle: z.literal("@Assistant"),
  avatar: AssistantAvatarSchema,
  updatedAt: z.string().nullable(),
});
export type AssistantIdentity = z.infer<typeof AssistantIdentitySchema>;

export const AssistantIdentityPatchSchema = z
  .strictObject({
    /** Custom handle (without `@`, or null to revert handle to `@Assistant`). */
    handle: z.string().nullable().optional(),
    /** Switch avatar to default mark or a built-in animal + color tile. */
    avatar: AssistantAvatarPatchSchema.optional(),
    /** Reset both handle and avatar back to default `@Assistant` + OA mark. */
    reset: z.literal(true).optional(),
  })
  .refine(
    (v) => v.reset === true || v.handle !== undefined || v.avatar !== undefined,
    "Specify handle, avatar, or reset.",
  )
  .refine(
    (v) =>
      v.reset !== true || (v.handle === undefined && v.avatar === undefined),
    "reset cannot be combined with handle or avatar.",
  );
export type AssistantIdentityPatch = z.infer<
  typeof AssistantIdentityPatchSchema
>;

export const AssistantHandleCheckReasonSchema = z.enum([
  "ok",
  "empty",
  "fallback",
  "length",
  "format",
  "taken_member",
  "taken_assistant",
  "reserved_role",
  "reserved_keyword",
]);
export type AssistantHandleCheckReason = z.infer<
  typeof AssistantHandleCheckReasonSchema
>;

export const AssistantHandleCheckSchema = z.object({
  available: z.boolean(),
  reason: AssistantHandleCheckReasonSchema,
  message: z.string(),
});
export type AssistantHandleCheck = z.infer<typeof AssistantHandleCheckSchema>;

export type AssistantHandleFormatResult =
  | { ok: true; handle: string; handleLower: string }
  | {
      ok: false;
      reason: "empty" | "fallback" | "length" | "format" | "reserved_keyword";
      message: string;
    };

/** Strips whitespace and an optional single leading `@`. */
export function normalizeAssistantHandleInput(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
}

/**
 * Validates syntax and built-in reserved names for a personal assistant handle
 * (#6108, DoR GCQ79KA9b5ANE9ZA v2). Workspace collisions (teammate handles,
 * other assistants, active bus roles) are checked separately on the server.
 */
export function validateAssistantHandleFormat(
  raw: string,
): AssistantHandleFormatResult {
  const clean = normalizeAssistantHandleInput(raw);
  const lower = clean.toLowerCase();
  if (!clean) {
    return {
      ok: false,
      reason: "empty",
      message: "Enter a handle between 2 and 24 characters.",
    };
  }
  if (lower === "assistant") {
    return {
      ok: false,
      reason: "fallback",
      message: "@Assistant is reserved as everyone's fallback alias.",
    };
  }
  if (
    clean.length < ASSISTANT_HANDLE_MIN ||
    clean.length > ASSISTANT_HANDLE_MAX
  ) {
    return {
      ok: false,
      reason: "length",
      message: "Handle must be 2 to 24 characters.",
    };
  }
  if (!ASSISTANT_HANDLE_RE.test(clean)) {
    return {
      ok: false,
      reason: "format",
      message: "Use only letters, numbers, or underscores.",
    };
  }
  if (ASSISTANT_RESERVED_HANDLES.has(lower)) {
    return {
      ok: false,
      reason: "reserved_keyword",
      message: `@${clean} is a reserved name.`,
    };
  }
  return { ok: true, handle: clean, handleLower: lower };
}
