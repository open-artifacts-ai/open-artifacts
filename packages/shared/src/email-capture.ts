import { z } from "zod";

/**
 * Email-to-Artifact personal capture address (#5725, behind `capture.email`).
 *
 * `own_email_only` (default): only authenticated mail whose envelope and header
 * sender match the member's verified email is accepted.
 * `any_verified`: any sender is accepted, provided strict SPF and DKIM pass
 * (and align when `header.d` is present).
 */
export const EMAIL_CAPTURE_SENDER_POLICIES = [
  "own_email_only",
  "any_verified",
] as const;

export const EmailCaptureSenderPolicySchema = z.enum(
  EMAIL_CAPTURE_SENDER_POLICIES,
);
export type EmailCaptureSenderPolicy = z.infer<
  typeof EmailCaptureSenderPolicySchema
>;

/** GET/PUT /api/v1/capture/email and POST /api/v1/capture/email/rotate response. */
export const EmailCaptureConfigSchema = z.object({
  enabled: z.boolean(),
  address: z.string().nullable(),
  senderPolicy: EmailCaptureSenderPolicySchema,
  rotatedAt: z.string().nullable(),
});
export type EmailCaptureConfig = z.infer<typeof EmailCaptureConfigSchema>;

/** PUT /api/v1/capture/email body. */
export const EmailCapturePutInputSchema = z
  .object({
    enabled: z.boolean().optional(),
    senderPolicy: EmailCaptureSenderPolicySchema.optional(),
  })
  .strict();
export type EmailCapturePutInput = z.infer<typeof EmailCapturePutInputSchema>;

/**
 * 160-bit lowercase base32 token (`[a-z2-7]{32}`): case-insensitive,
 * RFC-5322-safe, URL-safe, and free of `+` so `+folder` sub-addressing is
 * unambiguous.
 */
export const CAPTURE_TOKEN_RE = /^[a-z2-7]{32}$/;

export function isValidCaptureToken(token: string): boolean {
  return CAPTURE_TOKEN_RE.test(token.toLowerCase());
}

export const DEFAULT_CAPTURE_FOLDER_NAME = "Captures" as const;

/** Hard size, attachment, and rate caps for inbound email capture (#5725). */
export const CAPTURE_EMAIL_LIMITS = {
  /** Raw MIME message cap (bytes). Matches Cloudflare Email Routing limit. */
  maxEmailBytes: 25 * 1024 * 1024,
  /** Maximum characters stored for the converted Markdown email body. */
  maxBodyChars: 200_000,
  /** Maximum number of PDF/image attachments saved per captured email. */
  maxAttachments: 10,
  /** Maximum decoded size (bytes) of a single attachment. */
  maxAttachmentBytes: 10 * 1024 * 1024,
  /** Maximum combined decoded size (bytes) of all saved attachments per email. */
  maxTotalAttachmentBytes: 20 * 1024 * 1024,
  /** Maximum captured emails per user per UTC hour. */
  hourlyCap: 30,
  /** Maximum captured emails per user per UTC day. */
  dailyCap: 100,
  /** Maximum length of a sanitized `+folder` tag. */
  maxFolderTagChars: 64,
} as const;
