import { normalizeEmail } from "@oa/auth-core";
import {
  type AuthMethod,
  type CreateSignatureRequestInput,
  type Member,
  newId,
} from "@oa/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  authorize,
  type Caller,
  callerOf,
  isInteractiveAuthMethod,
} from "../auth/authz.js";
import { askRef, KEEP_UNSENT, SEND_PREFIX } from "../db/ask-effects.js";
import { getDb } from "../db/client.js";
import {
  signatureEvents,
  signatureParties,
  signatureRequests,
} from "../db/schema.js";
import { emailEnabled } from "../email/send.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  buildSignatureRequestCreateStmts,
  readVersionSnapshotForSigning,
} from "../page-reads/index.js";
import { sha256Hex as hashText } from "../util/crypto.js";
import { dispatchCompletion } from "./delivery.js";
import {
  canonicalJson,
  loadSigningKeyset,
  signCanonicalPayloadWithKeyset,
} from "./keys.js";

export const DEFAULT_CONSENT_TEXT_VERSION = "2026-12-06-v1";
export const CERTIFICATE_SCHEMA_VERSION = "oa-esign-cert-v1";

const enc = new TextEncoder();

export {
  type CreateSignatureRequestInput,
  CreateSignatureRequestSchema,
} from "@oa/shared";

export const SignRequestSchema = z.object({
  consentAccepted: z.literal(true),
  typedLegalName: z.string().trim().min(1).max(200),
});

export type SignRequestInput = z.infer<typeof SignRequestSchema>;

export const DeclineRequestSchema = z.object({
  reason: z.string().trim().max(2000).nullable().optional(),
});

export type DeclineRequestInput = z.infer<typeof DeclineRequestSchema>;

export interface SignaturePartyDto {
  id: string;
  requestId: string;
  name: string;
  email: string;
  role: string;
  org: string | null;
  status: string;
  signedAt: string | null;
  signedUserId: string | null;
  authMethod: string | null;
  typedLegalName: string | null;
  consentAcceptedAt: string | null;
  createdAt: string;
}

export interface SignatureRequestDto {
  id: string;
  artifactId: string;
  ownerId: string;
  version: number;
  contentHash: string;
  status: string;
  supersedesId: string | null;
  title: string;
  message: string | null;
  consentTextVersion: string;
  hasCertificate: boolean;
  certificateKid: string | null;
  createdAt: string;
  completedAt: string | null;
  updatedAt: string;
  parties: SignaturePartyDto[];
}

export interface CertificateResponse {
  requestId: string;
  artifactId: string;
  version: number;
  contentHash: string;
  kid: string;
  alg: "EdDSA";
  canonicalPayload: string;
  signature: string;
  certificate: Record<string, unknown>;
  jwksUrl: string;
}

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms == null ? null : iso(ms));

async function sha256Hex(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256StringOrNull(
  value: string | null | undefined,
): Promise<string | null> {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return sha256Hex(enc.encode(trimmed));
}

export interface ManifestFileEntry {
  path: string;
  sha256: string;
  bytes: number;
}

/**
 * Compute the exact SHA-256 hex digest and per-file manifest of an artifact version's R2 bytes.
 * Each file is hashed individually (avoiding concatenating multi-file bundles into one buffer).
 * - Single-file versions: contentHash is the exact SHA-256 of the raw R2 bytes (matches `sha256sum`).
 * - Multi-file versions: contentHash is SHA-256(canonicalJson({ format: "oa-manifest-v1", files })).
 */
export async function computeVersionContentHash(
  env: Env,
  caller: Caller,
  artifactId: string,
  requestedVersion?: number,
  budget?: { files: number; bytes: number },
): Promise<{
  version: number;
  manifestJson: string;
  contentHash: string;
  files: ManifestFileEntry[];
}> {
  const snapshot = await readVersionSnapshotForSigning(
    env,
    caller,
    artifactId,
    requestedVersion,
    budget,
  );
  const manifestFiles: ManifestFileEntry[] = snapshot.files;

  if (manifestFiles.length === 1) {
    const only = manifestFiles[0];
    if (!only) throw new ApiError("not_found", "Artifact version file missing");
    return {
      version: snapshot.version,
      manifestJson: snapshot.manifestJson,
      contentHash: only.sha256,
      files: manifestFiles,
    };
  }

  const manifestJson = canonicalJson({
    format: "oa-manifest-v1",
    files: manifestFiles,
  });
  return {
    version: snapshot.version,
    manifestJson: snapshot.manifestJson,
    contentHash: await sha256Hex(enc.encode(manifestJson)),
    files: manifestFiles,
  };
}

function extractManifestFilesFromEvents(
  events: (typeof signatureEvents.$inferSelect)[],
): ManifestFileEntry[] | null {
  const created = events.find((e) => e.eventType === "request.created");
  if (!created?.metadataJson) return null;
  try {
    const parsed = JSON.parse(created.metadataJson) as {
      files?: unknown;
    };
    if (!Array.isArray(parsed.files)) return null;
    const files: ManifestFileEntry[] = [];
    for (const item of parsed.files) {
      if (
        !item ||
        typeof item !== "object" ||
        typeof (item as ManifestFileEntry).path !== "string" ||
        typeof (item as ManifestFileEntry).sha256 !== "string" ||
        typeof (item as ManifestFileEntry).bytes !== "number"
      ) {
        return null;
      }
      files.push({
        path: (item as ManifestFileEntry).path,
        sha256: (item as ManifestFileEntry).sha256,
        bytes: (item as ManifestFileEntry).bytes,
      });
    }
    return files.length > 0 ? files : null;
  } catch {
    return null;
  }
}

function toPartyDto(
  row: typeof signatureParties.$inferSelect,
): SignaturePartyDto {
  return {
    id: row.id,
    requestId: row.requestId,
    name: row.name,
    email: row.email,
    role: row.role,
    org: row.org,
    status: row.status,
    signedAt: isoOrNull(row.signedAt),
    signedUserId: row.signedUserId,
    authMethod: row.authMethod,
    typedLegalName: row.typedLegalName,
    consentAcceptedAt: isoOrNull(row.consentAcceptedAt),
    createdAt: iso(row.createdAt),
  };
}

function toRequestDto(
  row: typeof signatureRequests.$inferSelect,
  parties: (typeof signatureParties.$inferSelect)[],
): SignatureRequestDto {
  return {
    id: row.id,
    artifactId: row.artifactId,
    ownerId: row.ownerId,
    version: row.version,
    contentHash: row.contentHash,
    status: row.status,
    supersedesId: row.supersedesId,
    title: row.title,
    message: row.message,
    consentTextVersion: row.consentTextVersion,
    hasCertificate: Boolean(row.certificateJson && row.certificateSig),
    certificateKid: row.certificateKid,
    createdAt: iso(row.createdAt),
    completedAt: isoOrNull(row.completedAt),
    updatedAt: iso(row.updatedAt),
    parties: parties.map(toPartyDto),
  };
}

async function loadRequestWithParties(
  env: Env,
  artifactId: string,
  requestId: string,
): Promise<{
  request: typeof signatureRequests.$inferSelect;
  parties: (typeof signatureParties.$inferSelect)[];
}> {
  const db = getDb(env);
  const [req] = await db
    .select()
    .from(signatureRequests)
    .where(
      and(
        eq(signatureRequests.id, requestId),
        eq(signatureRequests.artifactId, artifactId),
      ),
    )
    .limit(1);
  if (!req) throw new ApiError("not_found", "Signature request not found");
  const parties = await db
    .select()
    .from(signatureParties)
    .where(eq(signatureParties.requestId, req.id))
    .orderBy(asc(signatureParties.createdAt), asc(signatureParties.id));
  return { request: req, parties };
}

export type SigningReview = {
  onDispatch: (uncertain: boolean) => void;
  guard: { sql: string; params: unknown[] };
  contentHash: string;
  requestId: string;
};
export async function createSignatureRequest(
  env: Env,
  user: Member,
  artifactId: string,
  input: CreateSignatureRequestInput,
  confirmation?: (binding: {
    requestId: string;
    version: number;
    contentHash: string;
  }) => Promise<{ threadId: string; commentId: string }>,
  review?: SigningReview,
): Promise<SignatureRequestDto> {
  const who = callerOf(user);
  const { artifact } = await authorize(env, who, artifactId, "publish");

  // Deduplicate and normalize party emails.
  const seenEmails = new Set<string>();
  const normalizedParties = input.parties.map((p) => {
    const email = normalizeEmail(p.email);
    if (!email) {
      throw new ApiError("bad_request", `Invalid signer email: ${p.email}`);
    }
    if (seenEmails.has(email)) {
      throw new ApiError(
        "bad_request",
        `Duplicate signer email in request: ${email}`,
      );
    }
    seenEmails.add(email);
    return {
      id: newId(),
      name: p.name,
      email,
      role: p.role,
      org: p.org ?? null,
    };
  });

  // A single batch timestamps all parties alike. The read path orders
  // ties by id, so allocate the same random IDs in the reviewed order.
  if (review) {
    const ids = normalizedParties.map((p) => p.id).sort();
    for (const [i, id] of ids.entries()) {
      const party = normalizedParties[i];
      if (party) party.id = id;
    }
  }
  const { version, manifestJson, contentHash, files } =
    await computeVersionContentHash(
      env,
      who,
      artifactId,
      input.version,
      review ? { files: 64, bytes: 8 * 1024 * 1024 } : undefined,
    );
  if (
    review &&
    (!confirmation ||
      input.supersedesRequestId ||
      review.contentHash !== contentHash ||
      version !== artifact.currentVersion)
  )
    throw new ApiError("conflict", "Signing revision changed.");

  const db = getDb(env);
  const now = Date.now();
  let supersedesId: string | null = null;

  if (input.supersedesRequestId) {
    const [prior] = await db
      .select()
      .from(signatureRequests)
      .where(
        and(
          eq(signatureRequests.id, input.supersedesRequestId),
          eq(signatureRequests.artifactId, artifactId),
        ),
      )
      .limit(1);
    if (!prior) {
      throw new ApiError("not_found", "Prior signature request not found");
    }
    if (prior.status === "completed") {
      throw new ApiError(
        "conflict",
        "Cannot supersede an already completed signature request",
      );
    }
    if (prior.status === "superseded") {
      throw new ApiError(
        "conflict",
        "Prior signature request has already been superseded",
      );
    }
    if (version < prior.version) {
      throw new ApiError(
        "bad_request",
        "Superseding signature request must target the same or a newer version",
      );
    }
    supersedesId = prior.id;
  }

  const requestId = review?.requestId ?? newId();
  const title = input.title ?? artifact.title;
  const message = input.message ?? null;
  const consentTextVersion =
    input.consentTextVersion ?? DEFAULT_CONSENT_TEXT_VERSION;

  const {
    stmts: createStmts,
    insertIndex,
    supersedeUpdateIndex,
  } = buildSignatureRequestCreateStmts(env.DB, {
    requestId,
    artifactId,
    ownerId: user.id,
    version,
    contentHash,
    manifestJson,
    supersedesId,
    title,
    message,
    consentTextVersion,
    now,
    review: review?.guard,
  });
  const stmts: D1PreparedStatement[] = [...createStmts];

  for (const p of normalizedParties) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO signature_parties (
          id, request_id, name, email, role, org, status, created_at
        )
        SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7
        WHERE EXISTS (
          SELECT 1 FROM signature_requests WHERE id = ?2
        )`,
      ).bind(p.id, requestId, p.name, p.email, p.role, p.org, now),
    );
  }

  stmts.push(
    env.DB.prepare(
      `INSERT INTO signature_events (
        id, request_id, party_id, event_type, actor_id, actor_kind, metadata_json, created_at
      )
      SELECT ?1, ?2, NULL, 'request.created', ?3, 'user', ?4, ?5
      WHERE EXISTS (
        SELECT 1 FROM signature_requests WHERE id = ?2
      )`,
    ).bind(
      newId(),
      requestId,
      user.id,
      JSON.stringify({
        version,
        contentHash,
        supersedesId,
        partyCount: normalizedParties.length,
        files,
      }),
      now,
    ),
  );

  if (confirmation) {
    const card = await confirmation({ requestId, version, contentHash });
    stmts.push(
      env.DB.prepare(
        `insert into ask_effects (id,ask_ref,kind,actor_id,ask_artifact_id,confirm_option_id,cancel_option_id,payload_json,created_at)
       select id,?,'signing_send_invites',owner_id,artifact_id,?,?,json_object('requestId',id),?
       from signature_requests where id=?`,
      ).bind(
        askRef(artifactId, card.threadId, card.commentId),
        SEND_PREFIX + requestId,
        KEEP_UNSENT,
        now,
        requestId,
      ),
    );
    stmts.push(
      env.DB.prepare(
        `INSERT INTO signature_events (id, request_id, event_type, actor_id, actor_kind, metadata_json, created_at)
       SELECT ?, ?, 'request.confirmation_requested', ?, 'system', ?, ?
       WHERE EXISTS (SELECT 1 FROM signature_requests WHERE id = ?)`,
      ).bind(
        card.commentId,
        requestId,
        user.id,
        JSON.stringify({ threadId: card.threadId }),
        now,
        requestId,
      ),
    );
  }

  let batchResults: D1Result[];
  try {
    review?.onDispatch(true);
    batchResults = await env.DB.batch(stmts);
  } catch (err) {
    if (
      supersedesId &&
      err instanceof Error &&
      /UNIQUE constraint failed/i.test(err.message)
    ) {
      throw new ApiError(
        "conflict",
        "Prior signature request has already been superseded",
      );
    }
    throw err;
  }

  const insertRes = batchResults[insertIndex];
  if (supersedeUpdateIndex !== null) {
    const updateRes = batchResults[supersedeUpdateIndex];
    if (!updateRes?.meta.changes || !insertRes?.meta.changes) {
      throw new ApiError(
        "conflict",
        "Prior signature request can no longer be superseded or the artifact version changed",
      );
    }
  } else if (!insertRes?.meta.changes) {
    if (insertRes?.meta.changes === 0) review?.onDispatch(false);
    throw new ApiError(
      "conflict",
      "Artifact version content changed while creating the signature request. Retry.",
    );
  }

  const loaded = await loadRequestWithParties(env, artifactId, requestId);
  return toRequestDto(loaded.request, loaded.parties);
}

export async function readSignatureRequest(
  env: Env,
  caller: Caller,
  artifactId: string,
  requestId: string,
) {
  await authorize(env, caller, artifactId, "view");
  const { request, parties } = await loadRequestWithParties(
    env,
    artifactId,
    requestId,
  );
  return toRequestDto(request, parties);
}

export async function listSignatureRequests(
  env: Env,
  caller: Caller,
  artifactId: string,
  version?: number,
): Promise<{ requests: SignatureRequestDto[] }> {
  await authorize(env, caller, artifactId, "view");
  const db = getDb(env);
  const requests = await db
    .select()
    .from(signatureRequests)
    .where(
      and(
        eq(signatureRequests.artifactId, artifactId),
        version === undefined
          ? undefined
          : eq(signatureRequests.version, version),
      ),
    )
    .orderBy(desc(signatureRequests.createdAt), desc(signatureRequests.id));

  if (requests.length === 0) return { requests: [] };

  const reqIds = requests.map((r) => r.id);
  const allParties = await db
    .select()
    .from(signatureParties)
    .where(inArray(signatureParties.requestId, reqIds))
    .orderBy(asc(signatureParties.createdAt), asc(signatureParties.id));

  const byReq = new Map<string, (typeof signatureParties.$inferSelect)[]>();
  for (const p of allParties) {
    const list = byReq.get(p.requestId) ?? [];
    list.push(p);
    byReq.set(p.requestId, list);
  }

  return {
    requests: requests.map((r) => toRequestDto(r, byReq.get(r.id) ?? [])),
  };
}

export async function getSignatureCertificate(
  env: Env,
  caller: Caller,
  artifactId: string,
  requestId: string,
): Promise<CertificateResponse> {
  await authorize(env, caller, artifactId, "view");
  const { request } = await loadRequestWithParties(env, artifactId, requestId);
  if (
    request.status !== "completed" ||
    !request.certificateJson ||
    !request.certificateSig ||
    !request.certificateKid
  ) {
    throw new ApiError(
      "conflict",
      "Certificate of Completion is only available for completed signature requests",
    );
  }

  return {
    requestId: request.id,
    artifactId: request.artifactId,
    version: request.version,
    contentHash: request.contentHash,
    kid: request.certificateKid,
    alg: "EdDSA",
    canonicalPayload: request.certificateJson,
    signature: request.certificateSig,
    certificate: JSON.parse(request.certificateJson) as Record<string, unknown>,
    jwksUrl: "/.well-known/oa-signing.json",
  };
}

async function requireConfirmedInvitation(env: Env, requestId: string) {
  const awaitingConfirmation = await env.DB.prepare(
    `SELECT 1 FROM signature_events WHERE request_id = ?1
     AND event_type = 'request.confirmation_requested'
     AND NOT EXISTS (SELECT 1 FROM signature_events WHERE request_id = ?1 AND event_type = 'request.confirmed')`,
  )
    .bind(requestId)
    .first();
  if (awaitingConfirmation)
    throw new ApiError("conflict", "The invitation has not been confirmed.");
}

export async function signSignatureRequest(
  env: Env,
  user: Member,
  authMethod: AuthMethod,
  artifactId: string,
  requestId: string,
  input: SignRequestInput,
  clientMeta: { ip?: string | null; userAgent?: string | null },
): Promise<{ request: SignatureRequestDto; completed: boolean }> {
  if (!isInteractiveAuthMethod(authMethod)) {
    throw new ApiError(
      "human_session_required",
      "Signing requires an interactive human browser session.",
    );
  }
  const who = callerOf(user);
  await authorize(env, who, artifactId, "view");

  const { request, parties } = await loadRequestWithParties(
    env,
    artifactId,
    requestId,
  );
  // The document stays sealed when a transport or render fails. A signed
  // party can retry delivery through the same interactive POST. Per-party
  // claims skip recipients who already received their copy.
  if (
    request.status === "completed" &&
    emailEnabled(env) &&
    parties.some(
      (p) => p.status === "signed" && p.email === normalizeEmail(user.email),
    ) &&
    (await env.DB.prepare(
      "SELECT 1 FROM signature_events WHERE request_id = ? AND event_type = 'request.completed' AND json_extract(metadata_json, '$.deliverCopies') = 1",
    )
      .bind(requestId)
      .first())
  ) {
    const dto = toRequestDto(request, parties);
    return deliverSealedRequest(env, user, dto);
  }
  if (request.status !== "pending") {
    throw new ApiError(
      "conflict",
      `Cannot sign a request in status "${request.status}"`,
    );
  }

  const callerEmail = normalizeEmail(user.email);
  const party = parties.find((p) => p.email === callerEmail);
  if (!party) {
    throw new ApiError(
      "forbidden",
      "Your email address is not an invited signer on this signature request",
    );
  }

  await requireConfirmedInvitation(env, requestId);

  // Validate & load signing keyset BEFORE mutating DB so a missing/bad SIGNING_KEYS_JSON
  // can never leave a request wedged with all parties signed and no certificate.
  const keyset = await loadSigningKeyset(env);

  // Support idempotent sealing recovery if all parties are already signed while status = 'pending'.
  const allAlreadySigned =
    parties.length > 0 && parties.every((p) => p.status === "signed");
  const recoverUnsealed = party.status === "signed" && allAlreadySigned;

  if (!recoverUnsealed && party.status !== "pending") {
    throw new ApiError(
      "conflict",
      `Your signer slot is already "${party.status}"`,
    );
  }

  const now = Date.now();
  if (!recoverUnsealed) {
    const [consentIpHash, userAgentHash] = await Promise.all([
      sha256StringOrNull(clientMeta.ip),
      sha256StringOrNull(clientMeta.userAgent),
    ]);

    const [updateRes] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE signature_parties
         SET status = 'signed',
             signed_at = ?1,
             signed_user_id = ?2,
             auth_method = ?3,
             typed_legal_name = ?4,
             consent_accepted_at = ?1,
             consent_ip_hash = ?5,
             user_agent_hash = ?6
         WHERE id = ?7
           AND request_id = ?8
           AND status = 'pending'
           AND EXISTS (
             SELECT 1 FROM signature_requests
             WHERE id = ?8 AND status = 'pending'
           )`,
      ).bind(
        now,
        user.id,
        authMethod,
        input.typedLegalName,
        consentIpHash,
        userAgentHash,
        party.id,
        requestId,
      ),
      env.DB.prepare(
        `INSERT INTO signature_events (
          id, request_id, party_id, event_type, actor_id, actor_kind, metadata_json, created_at
        )
        SELECT ?1, ?2, ?3, 'party.signed', ?4, 'user', ?5, ?6
        FROM signature_parties
        WHERE id = ?3
          AND request_id = ?2
          AND status = 'signed'
          AND signed_user_id = ?4
          AND signed_at = ?6
          AND NOT EXISTS (
            SELECT 1 FROM signature_events
            WHERE request_id = ?2 AND party_id = ?3 AND event_type = 'party.signed'
          )`,
      ).bind(
        newId(),
        requestId,
        party.id,
        user.id,
        JSON.stringify({
          authMethod,
          typedLegalName: input.typedLegalName,
          consentTextVersion: request.consentTextVersion,
        }),
        now,
      ),
    ]);

    if (!updateRes?.meta.changes) {
      throw new ApiError(
        "conflict",
        "Signature request or signer slot is no longer pending",
      );
    }
  }

  // Re-load parties to check if all parties have now signed.
  const refreshed = await loadRequestWithParties(env, artifactId, requestId);
  const allSigned =
    refreshed.parties.length > 0 &&
    refreshed.parties.every((p) => p.status === "signed");

  let completed = false;
  if (allSigned && refreshed.request.status === "pending") {
    const db = getDb(env);
    const events = await db
      .select()
      .from(signatureEvents)
      .where(eq(signatureEvents.requestId, requestId))
      .orderBy(asc(signatureEvents.createdAt), asc(signatureEvents.id));

    let manifestFiles = extractManifestFilesFromEvents(events);
    if (!manifestFiles) {
      const computed = await computeVersionContentHash(
        env,
        who,
        artifactId,
        refreshed.request.version,
      );
      manifestFiles = computed.files;
    }

    const completedAt = Date.now();
    const certificatePayload = {
      schemaVersion: CERTIFICATE_SCHEMA_VERSION,
      requestId: refreshed.request.id,
      artifactId: refreshed.request.artifactId,
      version: refreshed.request.version,
      contentHash: refreshed.request.contentHash,
      hashAlgorithm: "SHA-256",
      hashFormat: manifestFiles.length > 1 ? "oa-manifest-v1" : "raw-file-v1",
      files: manifestFiles,
      title: refreshed.request.title,
      consentTextVersion: refreshed.request.consentTextVersion,
      supersedesId: refreshed.request.supersedesId,
      createdAt: iso(refreshed.request.createdAt),
      completedAt: iso(completedAt),
      signers: refreshed.parties.map((p) => ({
        partyId: p.id,
        name: p.name,
        email: p.email,
        role: p.role,
        org: p.org,
        userId: p.signedUserId,
        authMethod: p.authMethod,
        typedLegalName: p.typedLegalName,
        consentAcceptedAt: isoOrNull(p.consentAcceptedAt),
        signedAt: isoOrNull(p.signedAt),
        consentIpHash: p.consentIpHash,
        userAgentHash: p.userAgentHash,
      })),
      events: events.map((ev) => ({
        id: ev.id,
        eventType: ev.eventType,
        partyId: ev.partyId,
        actorKind: ev.actorKind,
        createdAt: iso(ev.createdAt),
      })),
    };

    const sealed = await signCanonicalPayloadWithKeyset(
      keyset,
      certificatePayload,
    );

    const [sealRes] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE signature_requests
         SET status = 'completed',
             completed_at = ?1,
             updated_at = ?1,
             certificate_json = ?2,
             certificate_sig = ?3,
             certificate_kid = ?4
         WHERE id = ?5 AND status = 'pending'`,
      ).bind(
        completedAt,
        sealed.canonicalPayload,
        sealed.signature,
        sealed.kid,
        requestId,
      ),
      env.DB.prepare(
        `INSERT INTO signature_events (
          id, request_id, party_id, event_type, actor_id, actor_kind, metadata_json, created_at
        )
        SELECT ?1, ?2, NULL, 'request.completed', NULL, 'system', ?3, ?4
        FROM signature_requests
        WHERE id = ?2
          AND status = 'completed'
          AND completed_at = ?4
          AND certificate_sig = ?5
          AND NOT EXISTS (
            SELECT 1 FROM signature_events
            WHERE request_id = ?2 AND event_type = 'request.completed'
          )`,
      ).bind(
        newId(),
        requestId,
        JSON.stringify({
          kid: sealed.kid,
          alg: "EdDSA",
          deliverCopies: emailEnabled(env),
        }),
        completedAt,
        sealed.signature,
      ),
    ]);

    if (sealRes?.meta.changes) {
      completed = true;
    }
  } else {
    await env.DB.prepare(
      "UPDATE signature_requests SET updated_at = ?1 WHERE id = ?2 AND status = 'pending'",
    )
      .bind(now, requestId)
      .run();
  }

  const final = await loadRequestWithParties(env, artifactId, requestId);
  const dto = toRequestDto(final.request, final.parties);
  if (completed && emailEnabled(env))
    return deliverSealedRequest(env, user, dto);
  return { request: dto, completed: final.request.status === "completed" };
}

async function deliverSealedRequest(
  env: Env,
  user: Member,
  request: SignatureRequestDto,
) {
  const certificate = await getSignatureCertificate(
    env,
    callerOf(user),
    request.artifactId,
    request.id,
  );
  const delivery = await dispatchCompletion(env, user, request, certificate);
  if (delivery.failed || delivery.limited) {
    throw new ApiError(
      "storage_unavailable",
      "The signature request is complete. Email delivery failed. Retry to deliver the remaining copies.",
    );
  }
  return { request, completed: true };
}

export async function declineSignatureRequest(
  env: Env,
  user: Member,
  authMethod: AuthMethod,
  artifactId: string,
  requestId: string,
  input: DeclineRequestInput,
): Promise<{ request: SignatureRequestDto }> {
  if (!isInteractiveAuthMethod(authMethod))
    throw new ApiError(
      "human_session_required",
      "Declining requires an interactive human browser session.",
    );
  const who = callerOf(user);
  await authorize(env, who, artifactId, "view");

  const { request, parties } = await loadRequestWithParties(
    env,
    artifactId,
    requestId,
  );
  if (request.status !== "pending") {
    throw new ApiError(
      "conflict",
      `Cannot decline a request in status "${request.status}"`,
    );
  }

  const callerEmail = normalizeEmail(user.email);
  const party = parties.find((p) => p.email === callerEmail);
  if (!party) {
    throw new ApiError(
      "forbidden",
      "Your email address is not an invited signer on this signature request",
    );
  }
  await requireConfirmedInvitation(env, requestId);
  if (party.status !== "pending") {
    throw new ApiError(
      "conflict",
      `Your signer slot is already "${party.status}"`,
    );
  }

  const now = Date.now();
  const [partyRes, reqRes] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE signature_parties
       SET status = 'declined',
           signed_at = ?1,
           signed_user_id = ?2,
           auth_method = ?3
       WHERE id = ?4
         AND request_id = ?5
         AND status = 'pending'
         AND EXISTS (
           SELECT 1 FROM signature_requests
           WHERE id = ?5 AND status = 'pending'
         )`,
    ).bind(now, user.id, authMethod, party.id, requestId),
    env.DB.prepare(
      `UPDATE signature_requests
       SET status = 'declined', updated_at = ?1
       WHERE id = ?2
         AND status = 'pending'
         AND EXISTS (
           SELECT 1 FROM signature_parties
           WHERE id = ?3
             AND request_id = ?2
             AND status = 'declined'
             AND signed_at = ?1
         )`,
    ).bind(now, requestId, party.id),
    env.DB.prepare(
      `INSERT INTO signature_events (
        id, request_id, party_id, event_type, actor_id, actor_kind, metadata_json, created_at
      )
      SELECT ?1, ?2, ?3, 'party.declined', ?4, 'user', ?5, ?6
      FROM signature_requests
      WHERE id = ?2
        AND status = 'declined'
        AND updated_at = ?6
        AND EXISTS (
          SELECT 1 FROM signature_parties
          WHERE id = ?3
            AND request_id = ?2
            AND status = 'declined'
            AND signed_at = ?6
        )
        AND NOT EXISTS (
          SELECT 1 FROM signature_events
          WHERE request_id = ?2 AND party_id = ?3 AND event_type = 'party.declined'
        )`,
    ).bind(
      newId(),
      requestId,
      party.id,
      user.id,
      JSON.stringify({ authMethod, reason: input.reason ?? null }),
      now,
    ),
  ]);

  if (!partyRes?.meta.changes || !reqRes?.meta.changes) {
    throw new ApiError(
      "conflict",
      "Signature request or signer slot is no longer pending",
    );
  }

  const final = await loadRequestWithParties(env, artifactId, requestId);
  return { request: toRequestDto(final.request, final.parties) };
}

export async function withdrawSignatureRequest(
  env: Env,
  user: Member,
  artifactId: string,
  requestId: string,
  review?: SigningReview & { snapshot: string },
): Promise<{ request: SignatureRequestDto }> {
  const who = callerOf(user);
  await authorize(env, who, artifactId, "publish");

  const { request, parties } = await loadRequestWithParties(
    env,
    artifactId,
    requestId,
  );
  if (
    review &&
    (request.id !== review.requestId ||
      request.contentHash !== review.contentHash ||
      (await hashText(JSON.stringify(toRequestDto(request, parties)))) !==
        review.snapshot)
  )
    throw new ApiError("conflict", "Signature request changed.");
  if (request.status === "withdrawn")
    return { request: toRequestDto(request, parties) };
  if (request.status !== "pending") {
    throw new ApiError(
      "conflict",
      `Only pending signature requests can be withdrawn (current status: "${request.status}")`,
    );
  }

  const now = Date.now();
  // A party can sign while the browser is confirming. Bind each signer's
  // identity and status as well as the request's pending state at commit.
  review?.onDispatch(true);
  const [updated] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE signature_requests
       SET status = 'withdrawn', updated_at = ?1
       WHERE id = ?2 AND status = 'pending'
       ${
         review
           ? `and artifact_id=? and owner_id=? and version=? and content_hash=? and title=? and message is ? and updated_at=?
          and (select json_group_array(json_array(id,name,email,role,org,status) order by created_at,id)
             from signature_parties where request_id=?2)=json(?)
          and (${review.guard.sql})`
           : ""
       }`,
    ).bind(
      now,
      requestId,
      ...(review
        ? [
            artifactId,
            user.id,
            request.version,
            request.contentHash,
            request.title,
            request.message,
            request.updatedAt,
            JSON.stringify(
              parties.map((p) => [
                p.id,
                p.name,
                p.email,
                p.role,
                p.org,
                p.status,
              ]),
            ),
            ...review.guard.params,
          ]
        : []),
    ),
    env.DB.prepare(
      `INSERT INTO signature_events (
        id, request_id, party_id, event_type, actor_id, actor_kind, metadata_json, created_at
      )
      SELECT ?1, ?2, NULL, 'request.withdrawn', ?3, 'user', NULL, ?4
      FROM signature_requests
      WHERE id = ?2
        AND status = 'withdrawn'
        AND updated_at = ?4
        AND NOT EXISTS (
          SELECT 1 FROM signature_events
          WHERE request_id = ?2 AND event_type = 'request.withdrawn'
        )`,
    ).bind(newId(), requestId, user.id, now),
  ]);

  if (review && updated?.meta.changes === 0) {
    review.onDispatch(false);
    throw new ApiError("conflict", "Signature request is no longer pending");
  }
  const final = await loadRequestWithParties(env, artifactId, requestId);
  if (
    (review && !updated?.meta.changes) ||
    final.request.status !== "withdrawn"
  ) {
    throw new ApiError("conflict", "Signature request is no longer pending");
  }

  return { request: toRequestDto(final.request, final.parties) };
}
