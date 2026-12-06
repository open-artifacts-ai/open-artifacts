import { normalizeEmail } from "@oa/auth-core";
import { type AuthMethod, type Member, newId } from "@oa/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { authorize, type Caller, callerOf } from "../auth/authz.js";
import { getDb } from "../db/client.js";
import {
  signatureEvents,
  signatureParties,
  signatureRequests,
} from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { listVersions, readVersionFile } from "../services/artifacts.js";
import { signCanonicalPayload } from "./keys.js";

export const DEFAULT_CONSENT_TEXT_VERSION = "2026-12-06-v1";
export const CERTIFICATE_SCHEMA_VERSION = "oa-esign-cert-v1";

const enc = new TextEncoder();

const PartyInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().email().max(320),
  role: z.string().trim().min(1).max(80).default("signer"),
  org: z.string().trim().max(200).nullable().optional(),
});

export const CreateSignatureRequestSchema = z.object({
  version: z.number().int().min(1).optional(),
  title: z.string().trim().min(1).max(300).optional(),
  message: z.string().trim().max(4000).nullable().optional(),
  consentTextVersion: z.string().trim().min(1).max(80).optional(),
  supersedesRequestId: z.string().trim().min(1).max(64).optional(),
  parties: z.array(PartyInputSchema).min(1).max(25),
});

export type CreateSignatureRequestInput = z.infer<
  typeof CreateSignatureRequestSchema
>;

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

/**
 * Compute the exact SHA-256 hex digest of an artifact version's R2 bytes.
 * Single-file versions hash the raw R2 bytes directly (matches `sha256sum`).
 * Multi-file versions hash a deterministic framing of all files sorted by path.
 */
async function computeVersionContentHash(
  env: Env,
  caller: Caller,
  artifactId: string,
  requestedVersion?: number,
): Promise<{ version: number; contentHash: string }> {
  const versions = await listVersions(
    env,
    caller,
    artifactId,
    requestedVersion !== undefined ? requestedVersion + 1 : undefined,
  );
  const target =
    requestedVersion !== undefined
      ? versions.find((v) => v.version === requestedVersion)
      : versions[0];
  if (!target) {
    throw new ApiError("not_found", "Artifact version not found");
  }

  const files = [...target.files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  if (files.length === 0) {
    throw new ApiError("bad_request", "Artifact version has no files to sign");
  }

  if (files.length === 1) {
    const only = files[0];
    if (!only) throw new ApiError("not_found", "Artifact version file missing");
    const { body } = await readVersionFile(
      env,
      caller,
      artifactId,
      target.version,
      only.path,
    );
    const bytes = new Uint8Array(await body.arrayBuffer());
    return { version: target.version, contentHash: await sha256Hex(bytes) };
  }

  // Multi-file bundle: deterministic framing over sorted file paths and raw bytes.
  const chunks: Uint8Array[] = [];
  let totalLen = 0;
  for (const file of files) {
    const { body } = await readVersionFile(
      env,
      caller,
      artifactId,
      target.version,
      file.path,
    );
    const bytes = new Uint8Array(await body.arrayBuffer());
    const header = enc.encode(`${file.path}\0${bytes.byteLength}\0`);
    chunks.push(header, bytes);
    totalLen += header.byteLength + bytes.byteLength;
  }
  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return { version: target.version, contentHash: await sha256Hex(combined) };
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

export async function createSignatureRequest(
  env: Env,
  user: Member,
  artifactId: string,
  input: CreateSignatureRequestInput,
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

  const { version, contentHash } = await computeVersionContentHash(
    env,
    who,
    artifactId,
    input.version,
  );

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

  const requestId = newId();
  const title = input.title ?? artifact.title;
  const message = input.message ?? null;
  const consentTextVersion =
    input.consentTextVersion ?? DEFAULT_CONSENT_TEXT_VERSION;

  const stmts: D1PreparedStatement[] = [];

  if (supersedesId) {
    stmts.push(
      env.DB.prepare(
        "UPDATE signature_requests SET status = 'superseded', updated_at = ?1 WHERE id = ?2 AND status IN ('pending', 'declined', 'withdrawn')",
      ).bind(now, supersedesId),
      env.DB.prepare(
        "INSERT INTO signature_events (id, request_id, party_id, event_type, actor_id, actor_kind, metadata_json, created_at) VALUES (?1, ?2, NULL, 'request.superseded', ?3, 'user', ?4, ?5)",
      ).bind(
        newId(),
        supersedesId,
        user.id,
        JSON.stringify({ supersededBy: requestId, newVersion: version }),
        now,
      ),
    );
  }

  stmts.push(
    env.DB.prepare(
      `INSERT INTO signature_requests (
        id, artifact_id, owner_id, version, content_hash, status, supersedes_id,
        title, message, consent_text_version, certificate_json, certificate_sig,
        certificate_kid, created_at, completed_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?7, ?8, ?9, NULL, NULL, NULL, ?10, NULL, ?10)`,
    ).bind(
      requestId,
      artifactId,
      user.id,
      version,
      contentHash,
      supersedesId,
      title,
      message,
      consentTextVersion,
      now,
    ),
  );

  for (const p of normalizedParties) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO signature_parties (
          id, request_id, name, email, role, org, status, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7)`,
      ).bind(p.id, requestId, p.name, p.email, p.role, p.org, now),
    );
  }

  stmts.push(
    env.DB.prepare(
      `INSERT INTO signature_events (
        id, request_id, party_id, event_type, actor_id, actor_kind, metadata_json, created_at
      ) VALUES (?1, ?2, NULL, 'request.created', ?3, 'user', ?4, ?5)`,
    ).bind(
      newId(),
      requestId,
      user.id,
      JSON.stringify({
        version,
        contentHash,
        supersedesId,
        partyCount: normalizedParties.length,
      }),
      now,
    ),
  );

  await env.DB.batch(stmts);
  const loaded = await loadRequestWithParties(env, artifactId, requestId);
  return toRequestDto(loaded.request, loaded.parties);
}

export async function listSignatureRequests(
  env: Env,
  caller: Caller,
  artifactId: string,
): Promise<{ requests: SignatureRequestDto[] }> {
  await authorize(env, caller, artifactId, "view");
  const db = getDb(env);
  const requests = await db
    .select()
    .from(signatureRequests)
    .where(eq(signatureRequests.artifactId, artifactId))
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

export async function signSignatureRequest(
  env: Env,
  user: Member,
  authMethod: AuthMethod,
  artifactId: string,
  requestId: string,
  input: SignRequestInput,
  clientMeta: { ip?: string | null; userAgent?: string | null },
): Promise<{ request: SignatureRequestDto; completed: boolean }> {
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
  if (party.status !== "pending") {
    throw new ApiError(
      "conflict",
      `Your signer slot is already "${party.status}"`,
    );
  }

  const now = Date.now();
  const [consentIpHash, userAgentHash] = await Promise.all([
    sha256StringOrNull(clientMeta.ip),
    sha256StringOrNull(clientMeta.userAgent),
  ]);

  const updateRes = await env.DB.prepare(
    `UPDATE signature_parties
     SET status = 'signed',
         signed_at = ?1,
         signed_user_id = ?2,
         auth_method = ?3,
         typed_legal_name = ?4,
         consent_accepted_at = ?1,
         consent_ip_hash = ?5,
         user_agent_hash = ?6
     WHERE id = ?7 AND status = 'pending'`,
  )
    .bind(
      now,
      user.id,
      authMethod,
      input.typedLegalName,
      consentIpHash,
      userAgentHash,
      party.id,
    )
    .run();

  if (!updateRes.meta.changes) {
    throw new ApiError("conflict", "Signer slot was already updated");
  }

  await env.DB.prepare(
    `INSERT INTO signature_events (
      id, request_id, party_id, event_type, actor_id, actor_kind, metadata_json, created_at
    ) VALUES (?1, ?2, ?3, 'party.signed', ?4, 'user', ?5, ?6)`,
  )
    .bind(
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
    )
    .run();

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

    const completedAt = Date.now();
    const certificatePayload = {
      schemaVersion: CERTIFICATE_SCHEMA_VERSION,
      requestId: refreshed.request.id,
      artifactId: refreshed.request.artifactId,
      version: refreshed.request.version,
      contentHash: refreshed.request.contentHash,
      hashAlgorithm: "SHA-256",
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

    const sealed = await signCanonicalPayload(env, certificatePayload);

    const sealRes = await env.DB.prepare(
      `UPDATE signature_requests
       SET status = 'completed',
           completed_at = ?1,
           updated_at = ?1,
           certificate_json = ?2,
           certificate_sig = ?3,
           certificate_kid = ?4
       WHERE id = ?5 AND status = 'pending'`,
    )
      .bind(
        completedAt,
        sealed.canonicalPayload,
        sealed.signature,
        sealed.kid,
        requestId,
      )
      .run();

    if (sealRes.meta.changes) {
      completed = true;
      await env.DB.prepare(
        `INSERT INTO signature_events (
          id, request_id, party_id, event_type, actor_id, actor_kind, metadata_json, created_at
        ) VALUES (?1, ?2, NULL, 'request.completed', NULL, 'system', ?3, ?4)`,
      )
        .bind(
          newId(),
          requestId,
          JSON.stringify({ kid: sealed.kid, alg: "EdDSA" }),
          completedAt,
        )
        .run();
    }
  } else {
    await env.DB.prepare(
      "UPDATE signature_requests SET updated_at = ?1 WHERE id = ?2",
    )
      .bind(now, requestId)
      .run();
  }

  const final = await loadRequestWithParties(env, artifactId, requestId);
  return {
    request: toRequestDto(final.request, final.parties),
    completed: completed || final.request.status === "completed",
  };
}

export async function declineSignatureRequest(
  env: Env,
  user: Member,
  authMethod: AuthMethod,
  artifactId: string,
  requestId: string,
  input: DeclineRequestInput,
): Promise<{ request: SignatureRequestDto }> {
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
  if (party.status !== "pending") {
    throw new ApiError(
      "conflict",
      `Your signer slot is already "${party.status}"`,
    );
  }

  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE signature_parties
       SET status = 'declined',
           signed_at = ?1,
           signed_user_id = ?2,
           auth_method = ?3
       WHERE id = ?4 AND status = 'pending'`,
    ).bind(now, user.id, authMethod, party.id),
    env.DB.prepare(
      `UPDATE signature_requests
       SET status = 'declined', updated_at = ?1
       WHERE id = ?2 AND status = 'pending'`,
    ).bind(now, requestId),
    env.DB.prepare(
      `INSERT INTO signature_events (
        id, request_id, party_id, event_type, actor_id, actor_kind, metadata_json, created_at
      ) VALUES (?1, ?2, ?3, 'party.declined', ?4, 'user', ?5, ?6)`,
    ).bind(
      newId(),
      requestId,
      party.id,
      user.id,
      JSON.stringify({ authMethod, reason: input.reason ?? null }),
      now,
    ),
  ]);

  const final = await loadRequestWithParties(env, artifactId, requestId);
  return { request: toRequestDto(final.request, final.parties) };
}

export async function withdrawSignatureRequest(
  env: Env,
  user: Member,
  artifactId: string,
  requestId: string,
): Promise<{ request: SignatureRequestDto }> {
  const who = callerOf(user);
  // Owner-only authority on the artifact.
  await authorize(env, who, artifactId, "delete");

  const { request } = await loadRequestWithParties(env, artifactId, requestId);
  if (request.status !== "pending") {
    throw new ApiError(
      "conflict",
      `Only pending signature requests can be withdrawn (current status: "${request.status}")`,
    );
  }

  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE signature_requests
       SET status = 'withdrawn', updated_at = ?1
       WHERE id = ?2 AND status = 'pending'`,
    ).bind(now, requestId),
    env.DB.prepare(
      `INSERT INTO signature_events (
        id, request_id, party_id, event_type, actor_id, actor_kind, metadata_json, created_at
      ) VALUES (?1, ?2, NULL, 'request.withdrawn', ?3, 'user', NULL, ?4)`,
    ).bind(newId(), requestId, user.id, now),
  ]);

  const final = await loadRequestWithParties(env, artifactId, requestId);
  return { request: toRequestDto(final.request, final.parties) };
}
