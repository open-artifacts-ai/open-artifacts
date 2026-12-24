import { normalizeEmail } from "@oa/auth-core";
import {
  CAPTURE_EMAIL_FLAG,
  CAPTURE_EMAIL_LIMITS,
  DEFAULT_CAPTURE_FOLDER_NAME,
  type EmailCaptureConfig,
  type EmailCapturePutInput,
  type EmailCaptureSenderPolicy,
  isValidCaptureToken,
  type Member,
  newId,
  normalizeHost as normHost,
  stripNameControls,
} from "@oa/shared";
import { isGuestRole } from "../auth/policy.js";
import { stmt } from "../db/stmt.js";
import { verifyInboundSender } from "../email/inbound-auth.js";
import { type ParsedAttachment, parseMimeEmail } from "../email/mime.js";
import { type Cap, refundAll, takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { logInfo, logWarn } from "../log.js";
import { makeFolder, publishOrdinary } from "../page-reads/index.js";
import { htmlToText } from "./page-text.js";
import { getUser } from "./users.js";

// #5725: Email-to-Artifact Slice 1 backend.
// Behind Quonfig flag `capture.email` (default false in production).
// Never logs subject, body, sender email, recipient token, or filenames with PII.

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const CAPTURE_LOCAL_RE = /^capture\+([a-z2-7]{32})(?:\+([^+@\s]+))?$/i;

const CAPTURE_FLAG_USER = {
  id: "system:capture-email",
  role: "member" as const,
  email: "",
};

type CaptureRow = {
  user_id: string;
  local_part_token: string;
  enabled: number;
  sender_policy: string;
  created_at: number;
  rotated_at: number;
  updated_at: number;
};

type CaptureOwnerRow = CaptureRow & {
  role: string;
  status: string;
  restricted_manual: number;
  restricted_sync: number;
  erased_at: number | null;
};

/** Generate a 160-bit cryptographically random lowercase base32 token (32 chars). */
export function generateCaptureToken(): string {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out;
}

/** Resolve the domain used for personal capture email addresses. */
export function captureEmailDomain(
  env: Pick<Env, "CAPTURE_EMAIL_DOMAIN" | "EMAIL_FROM" | "APP_HOST">,
): string {
  const explicit = (env.CAPTURE_EMAIL_DOMAIN ?? "")
    .trim()
    .toLowerCase()
    .replace(/^@+/, "");
  if (explicit) return explicit;
  const from = (env.EMAIL_FROM ?? "").trim();
  const angle = /<[^<>@]+@([^<>@\s]+)>/i.exec(from);
  if (angle?.[1]) return angle[1].trim().toLowerCase();
  const at = from.lastIndexOf("@");
  if (at >= 0 && at < from.length - 1) {
    return from
      .slice(at + 1)
      .replace(/[>\s]+$/g, "")
      .toLowerCase();
  }
  return normHost(env.APP_HOST ?? "") || "localhost";
}

export function formatCaptureAddress(
  env: Pick<Env, "CAPTURE_EMAIL_DOMAIN" | "EMAIL_FROM" | "APP_HOST">,
  token: string,
  folderTag?: string,
): string {
  const domain = captureEmailDomain(env);
  const tag = folderTag ? `+${folderTag}` : "";
  return `capture+${token.toLowerCase()}${tag}@${domain}`;
}

export type ParsedCaptureRecipient = {
  token: string;
  folderTag: string | null;
  domain: string;
};

/** Parse `capture+<token>(+<folder>)?@<domain>` strictly. */
export function parseCaptureRecipient(
  rawTo: string,
): ParsedCaptureRecipient | null {
  const trimmed = rawTo.trim();
  const angle = /<([^<>@\s]+@[^<>@\s]+)>/.exec(trimmed);
  const addr = (angle?.[1] ?? trimmed).trim();
  const at = addr.lastIndexOf("@");
  if (at <= 0 || at === addr.length - 1) return null;
  const local = addr.slice(0, at);
  const domain = addr
    .slice(at + 1)
    .trim()
    .toLowerCase();
  const m = CAPTURE_LOCAL_RE.exec(local);
  if (!m?.[1]) return null;
  const token = m[1].toLowerCase();
  if (!isValidCaptureToken(token)) return null;
  const folderTag = m[2] ? m[2] : null;
  return { token, folderTag, domain };
}

/**
 * Sanitize an optional `+folder` tag into a safe top-level folder name.
 * Strips control/bidi chars, slashes, traversal tokens, and unsupported symbols.
 * Falls back to `"Captures"` when empty or unsafe (e.g. `..`, `/`, or `Memory`).
 */
export function sanitizeCaptureFolderName(raw: string | null): string {
  if (!raw) return DEFAULT_CAPTURE_FOLDER_NAME;
  let cleaned = stripNameControls(raw).trim();
  // Remove slashes, backslashes, and anything outside safe folder tag chars.
  cleaned = cleaned
    .replace(/[/\\]/g, "")
    .replace(/[^a-zA-Z0-9._ -]/g, "")
    .replace(/\.\.+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // Strip leading/trailing dots and spaces so hidden/relative names are impossible.
  cleaned = cleaned.replace(/^[.\s]+|[.\s]+$/g, "");
  if (cleaned.length > CAPTURE_EMAIL_LIMITS.maxFolderTagChars) {
    cleaned = cleaned.slice(0, CAPTURE_EMAIL_LIMITS.maxFolderTagChars).trim();
  }
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return DEFAULT_CAPTURE_FOLDER_NAME;
  }
  // Never target the sealed Memory root folder by email tag.
  if (cleaned.toLowerCase() === "memory") {
    return DEFAULT_CAPTURE_FOLDER_NAME;
  }
  return cleaned;
}

function toPolicy(raw: string): EmailCaptureSenderPolicy {
  return raw === "any_verified" ? "any_verified" : "own_email_only";
}

function toConfigView(env: Env, row: CaptureRow | null): EmailCaptureConfig {
  if (!row) {
    return {
      enabled: false,
      address: null,
      senderPolicy: "own_email_only",
      rotatedAt: null,
    };
  }
  return {
    enabled: row.enabled === 1,
    address: formatCaptureAddress(env, row.local_part_token),
    senderPolicy: toPolicy(row.sender_policy),
    rotatedAt: new Date(row.rotated_at).toISOString(),
  };
}

async function readCaptureRow(
  env: Env,
  userId: string,
): Promise<CaptureRow | null> {
  return stmt(
    env.DB,
    `select user_id, local_part_token, enabled, sender_policy, created_at, rotated_at, updated_at
     from email_capture_addresses where user_id = ?1`,
  )
    .bind(userId)
    .first<CaptureRow>();
}

/** GET /api/v1/capture/email — strictly side-effect-free. */
export async function getCaptureEmailConfig(
  env: Env,
  userId: string,
): Promise<EmailCaptureConfig> {
  return toConfigView(env, await readCaptureRow(env, userId));
}

/** PUT /api/v1/capture/email — enable/disable and/or update senderPolicy. */
export async function updateCaptureEmailConfig(
  env: Env,
  userId: string,
  input: EmailCapturePutInput,
  now = Date.now(),
): Promise<EmailCaptureConfig> {
  const existing = await readCaptureRow(env, userId);
  if (!existing) {
    const token = generateCaptureToken();
    const enabled = input.enabled === true ? 1 : 0;
    const policy: EmailCaptureSenderPolicy =
      input.senderPolicy ?? "own_email_only";
    await stmt(
      env.DB,
      `insert into email_capture_addresses
         (user_id, local_part_token, enabled, sender_policy, created_at, rotated_at, updated_at)
       values (?1, ?2, ?3, ?4, ?5, ?5, ?5)
       on conflict (user_id) do update set
         enabled = ?3,
         sender_policy = ?4,
         updated_at = ?5`,
    )
      .bind(userId, token, enabled, policy, now)
      .run();
  } else {
    const enabled =
      input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled;
    const policy: EmailCaptureSenderPolicy =
      input.senderPolicy ?? toPolicy(existing.sender_policy);
    await stmt(
      env.DB,
      `update email_capture_addresses
       set enabled = ?2, sender_policy = ?3, updated_at = ?4
       where user_id = ?1`,
    )
      .bind(userId, enabled, policy, now)
      .run();
  }
  const updated = await readCaptureRow(env, userId);
  return toConfigView(env, updated);
}

/** POST /api/v1/capture/email/rotate — atomically replace the capture token. */
export async function rotateCaptureEmailToken(
  env: Env,
  userId: string,
  now = Date.now(),
): Promise<EmailCaptureConfig> {
  const token = generateCaptureToken();
  await stmt(
    env.DB,
    `insert into email_capture_addresses
       (user_id, local_part_token, enabled, sender_policy, created_at, rotated_at, updated_at)
     values (?1, ?2, 1, 'own_email_only', ?3, ?3, ?3)
     on conflict (user_id) do update set
       local_part_token = excluded.local_part_token,
       rotated_at = excluded.rotated_at,
       updated_at = excluded.updated_at`,
  )
    .bind(userId, token, now)
    .run();
  const updated = await readCaptureRow(env, userId);
  return toConfigView(env, updated);
}

// ------------------------------------------------------------ Attachment safety

type VerifiedAttachment = {
  filename: string;
  entryPath: string;
  contentType: string;
  format: "pdf" | "image";
  content: Uint8Array;
};

const ALLOWED_EXT: Record<string, string> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function sniffSafeAttachmentType(
  bytes: Uint8Array,
):
  | "application/pdf"
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp"
  | null {
  if (bytes.length < 4) return null;
  // %PDF-
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return "application/pdf";
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WEBP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function sanitizeAttachmentFilename(
  raw: string | null,
  mimeType: string,
  index: number,
): { displayName: string; entryPath: string } {
  const ext = ALLOWED_EXT[mimeType] ?? "bin";
  const base = raw ? stripNameControls(raw).trim() : "";
  const noDir = base.split(/[/\\]/).pop() ?? "";
  let cleaned = noDir
    .replace(/[^a-zA-Z0-9._ -]/g, "_")
    .replace(/\.+/g, ".")
    .replace(/^[.\s_]+|[.\s_]+$/g, "")
    .slice(0, 80);
  if (!cleaned) {
    cleaned = `attachment-${index + 1}.${ext}`;
  } else if (!cleaned.toLowerCase().endsWith(`.${ext}`)) {
    const stem =
      cleaned.replace(/\.[a-z0-9]{1,8}$/i, "") || `attachment-${index + 1}`;
    cleaned = `${stem}.${ext}`;
  }
  const safePath = cleaned
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/-+/g, "-");
  return {
    displayName: cleaned,
    entryPath: safePath || `attachment-${index + 1}.${ext}`,
  };
}

function selectSafeAttachments(rawAttachments: ParsedAttachment[]): {
  accepted: VerifiedAttachment[];
  skipped: number;
} {
  const accepted: VerifiedAttachment[] = [];
  let skipped = 0;
  let totalBytes = 0;

  for (const att of rawAttachments) {
    if (accepted.length >= CAPTURE_EMAIL_LIMITS.maxAttachments) {
      skipped++;
      continue;
    }
    const size = att.content.byteLength;
    if (size === 0 || size > CAPTURE_EMAIL_LIMITS.maxAttachmentBytes) {
      skipped++;
      continue;
    }
    // Explicitly reject SVG even if disguised; verify magic bytes match allowed PDF/raster image.
    if (att.contentType === "image/svg+xml") {
      skipped++;
      continue;
    }
    const detected = sniffSafeAttachmentType(att.content);
    if (!detected) {
      skipped++;
      continue;
    }
    if (totalBytes + size > CAPTURE_EMAIL_LIMITS.maxTotalAttachmentBytes) {
      skipped++;
      continue;
    }
    const { displayName, entryPath } = sanitizeAttachmentFilename(
      att.filename,
      detected,
      accepted.length,
    );
    totalBytes += size;
    accepted.push({
      filename: displayName,
      entryPath,
      contentType: detected,
      format: detected === "application/pdf" ? "pdf" : "image",
      content: att.content,
    });
  }

  return { accepted, skipped };
}

// ------------------------------------------------------------ Content cleanup

function sanitizeInlineText(raw: string, maxChars: number): string {
  return stripNameControls(raw)
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function sanitizeBodyMarkdown(
  text: string | null,
  html: string | null,
): string {
  let body = "";
  if (text && text.trim().length > 0) {
    body = stripNameControls(text)
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(/\n{4,}/g, "\n\n\n")
      .trim();
  } else if (html && html.trim().length > 0) {
    // Strip executable/unsafe HTML tags & protocols via htmlToText (never store raw HTML).
    body = stripNameControls(htmlToText(html))
      .replace(/\r\n/g, "\n")
      .replace(/\n{4,}/g, "\n\n\n")
      .trim();
  }
  if (body.length > CAPTURE_EMAIL_LIMITS.maxBodyChars) {
    body = `${body.slice(0, CAPTURE_EMAIL_LIMITS.maxBodyChars)}\n\n*(Truncated at ${CAPTURE_EMAIL_LIMITS.maxBodyChars.toLocaleString("en-US")} characters)*`;
  }
  return body || "*(Empty email body)*";
}

function formatCapturedMarkdown(input: {
  subject: string;
  from: string;
  to: string;
  date: string;
  spf: string;
  dkim: string;
  body: string;
  skippedAttachments: number;
  truncatedParts: boolean;
}): string {
  const safeFrom = input.from.replace(/[`<>]/g, (c) =>
    c === "<" ? "\\<" : c === ">" ? "\\>" : "\\`",
  );
  const safeTo = input.to.replace(/[`<>]/g, (c) =>
    c === "<" ? "\\<" : c === ">" ? "\\>" : "\\`",
  );
  const notes: string[] = [];
  if (input.skippedAttachments > 0) {
    notes.push(
      `> Note: ${input.skippedAttachments} unsupported or oversized attachment${input.skippedAttachments === 1 ? "" : "s"} skipped.`,
    );
  }
  if (input.truncatedParts) {
    notes.push("> Note: Deeply nested or extra MIME parts were truncated.");
  }
  const lines = [
    `# ${input.subject}`,
    "",
    `- **From:** ${safeFrom}`,
    `- **To:** ${safeTo}`,
    `- **Date:** ${input.date}`,
    `- **Authentication:** SPF ${input.spf} · DKIM ${input.dkim}`,
    "- **Source:** Captured via email",
    "",
    "---",
    "",
    ...(notes.length > 0 ? [...notes, ""] : []),
    input.body,
  ];
  return lines.join("\n");
}

// ------------------------------------------------------------ Folder helper

async function ensureCaptureFolder(
  env: Env,
  user: Member,
  folderName: string,
): Promise<string> {
  const findExisting = () =>
    stmt(
      env.DB,
      `select id from folders
       where space_id = ?1 and parent_id is null
         and name = ?2 collate nocase and deleted_at is null and kind = 'normal'
       limit 1`,
    )
      .bind(user.id, folderName)
      .first<{ id: string }>();

  const existing = await findExisting();
  if (existing) return existing.id;

  try {
    const created = await makeFolder(env, user, {
      name: folderName,
      spaceId: user.id,
    });
    return created.id;
  } catch (e) {
    // Concurrent capture won the folder creation race; re-read.
    if (e instanceof ApiError && e.code === "conflict") {
      const winner = await findExisting();
      if (winner) return winner.id;
    }
    throw e;
  }
}

// ------------------------------------------------------------ Stream capping

async function readStreamCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

// ------------------------------------------------------------ Inbound handler

export type InboundCaptureOutcome =
  | {
      status: "captured";
      artifactId: string;
      attachments: number;
      folder: string;
    }
  | { status: "rejected"; reason: string };

/** Combine envelope Authentication-Results with parsed MIME headers safely. */
function collectAuthResults(
  envelopeHeader: string | null,
  parsedHeaders: string[],
): string[] {
  if (envelopeHeader?.trim()) {
    // Headers.get() joins multiple same-name headers with ", ". Take only the
    // outermost (first) Authentication-Results block before a ", <authserv>;" boundary.
    const firstBlock = envelopeHeader
      .trim()
      .split(/,\s*(?=[^;,=]+;)/)[0]
      ?.trim();
    if (firstBlock) {
      if (
        parsedHeaders.length === 0 ||
        !firstBlock.startsWith(parsedHeaders[0] as string)
      ) {
        return [firstBlock, ...parsedHeaders];
      }
    }
  }
  return parsedHeaders;
}

function splitRateCaps(userId: string, now: number): Cap[] {
  const iso = new Date(now).toISOString();
  const hourBucket = iso.slice(0, 13); // YYYY-MM-DDTHH
  const dayBucket = iso.slice(0, 10); // YYYY-MM-DD
  return [
    [`cap_email:h:${userId}`, CAPTURE_EMAIL_LIMITS.hourlyCap, hourBucket],
    [`cap_email:d:${userId}`, CAPTURE_EMAIL_LIMITS.dailyCap, dayBucket],
  ];
}

async function publishCapturedAttachment(
  env: Env,
  user: Member,
  parentId: string,
  att: VerifiedAttachment,
  now: number,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> {
  const childId = newId();
  const uploadId = newId();
  const r2Key = `files/${childId}/${newId()}`;
  let putDone = false;

  try {
    await env.FILES.put(r2Key, att.content, {
      httpMetadata: { contentType: att.contentType },
    });
    putDone = true;

    await env.DB.batch([
      stmt(
        env.DB,
        `insert into reserved_artifacts (id, user_id, created_at, attach_to, attach_label)
         values (?1, ?2, ?3, ?4, ?5)`,
      ).bind(childId, user.id, now, parentId, att.filename),
      stmt(
        env.DB,
        `insert into uploads (id, artifact_id, user_id, r2_key, size, content_type, path, created_at, received_at, consumed)
         values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, 0)`,
      ).bind(
        uploadId,
        childId,
        user.id,
        r2Key,
        att.content.byteLength,
        att.contentType,
        att.entryPath,
        now,
      ),
    ]);

    await publishOrdinary(
      env,
      user,
      {
        id: childId,
        title: att.filename,
        format: att.format,
        entry: att.entryPath,
        files: { [att.entryPath]: { uploadId } },
        visibility: "private",
      },
      null,
      ctx,
      "create",
    );
    return true;
  } catch (err) {
    if (putDone) {
      await env.FILES.delete(r2Key).catch(() => {});
    }
    await env.DB.batch([
      stmt(env.DB, "delete from uploads where id = ?1").bind(uploadId),
      stmt(env.DB, "delete from reserved_artifacts where id = ?1").bind(
        childId,
      ),
    ]).catch(() => {});
    logWarn("email_capture_attachment_failed", err, {
      format: att.format,
    });
    return false;
  }
}

export async function handleInboundCaptureEmail(
  message: ForwardableEmailMessage,
  env: Env,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  now = Date.now(),
): Promise<InboundCaptureOutcome> {
  const reject = (reason: string): InboundCaptureOutcome => {
    logInfo("email_capture_rejected", { reason });
    try {
      message.setReject(`Rejected: ${reason}`);
    } catch {
      // setReject may already have been called or unavailable in synthetic tests.
    }
    return { status: "rejected", reason };
  };

  // 1. Fail closed BEFORE any DB lookup, R2 write, or stream read when flag is off.
  const installFlags = await runtimeFlags(env, CAPTURE_FLAG_USER, ctx, {
    only: [CAPTURE_EMAIL_FLAG],
    allowStale: false,
  });
  if (installFlags[CAPTURE_EMAIL_FLAG] !== true) {
    return reject("feature_disabled");
  }

  // 2. Enforce declared raw size cap before buffering message.raw.
  if (
    typeof message.rawSize === "number" &&
    message.rawSize > CAPTURE_EMAIL_LIMITS.maxEmailBytes
  ) {
    return reject("message_too_large");
  }

  // 3. Parse recipient capture address strictly.
  const recipient = parseCaptureRecipient(message.to);
  if (!recipient) {
    return reject("invalid_recipient");
  }
  const expectedDomain = captureEmailDomain(env);
  if (expectedDomain && recipient.domain !== expectedDomain) {
    return reject("invalid_domain");
  }

  // 4. Resolve owner row and verify active non-guest member.
  const ownerRow = await stmt(
    env.DB,
    `select c.user_id, c.local_part_token, c.enabled, c.sender_policy,
            c.created_at, c.rotated_at, c.updated_at,
            u.role, u.status, u.restricted_manual, u.restricted_sync, u.erased_at
     from email_capture_addresses c
     join users u on u.id = c.user_id
     where c.local_part_token = ?1`,
  )
    .bind(recipient.token)
    .first<CaptureOwnerRow>();

  if (!ownerRow) return reject("unknown_recipient");
  if (ownerRow.enabled !== 1) return reject("capture_disabled");
  if (
    ownerRow.status !== "active" ||
    ownerRow.erased_at !== null ||
    ownerRow.restricted_manual !== 0 ||
    ownerRow.restricted_sync !== 0 ||
    isGuestRole(ownerRow.role as Member["role"])
  ) {
    return reject("member_inactive");
  }

  const user = await getUser(env, ownerRow.user_id);
  if (!user || isGuestRole(user.role)) return reject("member_inactive");

  // 5. Re-evaluate capture.email for this specific member (no stale cache).
  const userFlags = await runtimeFlags(env, user, ctx, {
    only: [CAPTURE_EMAIL_FLAG],
    allowStale: false,
  });
  if (userFlags[CAPTURE_EMAIL_FLAG] !== true) {
    return reject("feature_disabled");
  }

  // 6. Buffer raw MIME stream once, enforcing the hard byte cap.
  const rawBytes = await readStreamCapped(
    message.raw,
    CAPTURE_EMAIL_LIMITS.maxEmailBytes,
  );
  if (!rawBytes || rawBytes.byteLength === 0) {
    return reject(rawBytes === null ? "message_too_large" : "empty_message");
  }

  // 7. Parse MIME + enforce strict SPF/DKIM & sender allowlist policy.
  const parsed = parseMimeEmail(rawBytes);
  const authHeaders = collectAuthResults(
    message.headers.get("authentication-results"),
    parsed.authenticationResults,
  );
  const authResult = verifyInboundSender({
    authenticationResults: authHeaders,
    envelopeFrom: message.from,
    headerFrom: parsed.fromAddress,
    senderPolicy: toPolicy(ownerRow.sender_policy),
    memberEmail: user.email,
  });
  if (!authResult.ok) {
    return reject(authResult.reason);
  }

  // 8. Enforce hourly & daily per-user rate limits atomically via `counters`.
  const caps = splitRateCaps(user.id, now);
  const refusedCap = await takeAll(env, caps);
  if (refusedCap !== -1) {
    return reject(refusedCap === 0 ? "rate_limit_hourly" : "rate_limit_daily");
  }

  // 9–11. Create folder, save private Markdown artifact, and save attachments.
  try {
    const folderName = sanitizeCaptureFolderName(recipient.folderTag);
    const folderId = await ensureCaptureFolder(env, user, folderName);

    const subject =
      sanitizeInlineText(
        parsed.subject || message.headers.get("subject") || "",
        200,
      ) || "(No subject)";
    const fromDisplay = sanitizeInlineText(parsed.fromRaw || message.from, 200);
    const toDisplay = sanitizeInlineText(parsed.toRaw || message.to, 200);
    const parsedDateMs = parsed.date ? Date.parse(parsed.date) : NaN;
    const dateIso = Number.isFinite(parsedDateMs)
      ? new Date(parsedDateMs).toISOString()
      : new Date(now).toISOString();

    const { accepted, skipped } = selectSafeAttachments(parsed.attachments);
    const body = sanitizeBodyMarkdown(parsed.text, parsed.html);
    const markdown = formatCapturedMarkdown({
      subject,
      from: fromDisplay,
      to: toDisplay,
      date: dateIso,
      spf: authResult.verdict.spf,
      dkim: authResult.verdict.dkim,
      body,
      skippedAttachments: skipped,
      truncatedParts: parsed.truncatedParts,
    });

    const published = await publishOrdinary(
      env,
      user,
      {
        title: subject,
        description: `Captured email (${dateIso.slice(0, 10)})`,
        format: "markdown",
        entry: "email.md",
        content: markdown,
        visibility: "private",
        folderId,
      },
      null,
      ctx,
      "create",
    );

    let savedAttachments = 0;
    for (const att of accepted) {
      const ok = await publishCapturedAttachment(
        env,
        user,
        published.id,
        att,
        now,
        ctx,
      );
      if (ok) savedAttachments++;
    }

    logInfo("email_captured", {
      attachments: savedAttachments,
      skippedAttachments: skipped,
    });
    return {
      status: "captured",
      artifactId: published.id,
      attachments: savedAttachments,
      folder: folderName,
    };
  } catch (err) {
    // Refund rate limit slot if artifact creation never committed.
    await refundAll(env, caps).catch(() => {});
    logWarn("email_capture_failed", err);
    return reject("capture_error");
  }
}

export { normalizeEmail };
