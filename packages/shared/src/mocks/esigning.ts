/**
 * Stateful MSW mock for Legal E-Signing (#4005) matching Slice 1's exact API
 * contract (`apps/server/src/esigning/routes.ts` & `service.ts`).
 */
import { type HttpHandler, HttpResponse, http } from "msw";
import { z } from "zod";
import { newId } from "../ids.js";

export interface MockSignatureParty {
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

export interface MockSignatureRequest {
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
  parties: MockSignatureParty[];
}

export interface MockSignatureEvent {
  id: string;
  eventType: string;
  partyId: string | null;
  actorKind: string;
  createdAt: string;
}

export interface EsigningMockOptions {
  /** Seed initial signature requests (grouped by artifactId or flat list). */
  requests?: MockSignatureRequest[];
  /** Simulate an agent / PAT session (false -> 403 human_session_required on sign/decline). Default true. */
  humanSession?: boolean;
  /** Simulate signing keyset outage (true -> 503 esigning_unavailable on sign). */
  unavailable?: boolean;
}

const PartyInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().email().max(320),
  role: z.string().trim().min(1).max(80).default("signer"),
  org: z.string().trim().max(200).nullable().optional(),
});

const CreateSchema = z.object({
  version: z.number().int().min(1).optional(),
  title: z.string().trim().min(1).max(300).optional(),
  message: z.string().trim().max(4000).nullable().optional(),
  consentTextVersion: z.string().trim().min(1).max(80).optional(),
  supersedesRequestId: z.string().trim().min(1).max(64).optional(),
  parties: z.array(PartyInputSchema).min(1).max(25),
});

const SignSchema = z.object({
  consentAccepted: z.literal(true),
  typedLegalName: z.string().trim().min(1).max(200),
});

const DeclineSchema = z.object({
  reason: z.string().trim().max(2000).nullable().optional(),
});

const DEFAULT_CONSENT_VERSION = "2026-12-06-v1";
const MOCK_KID = "oa-sign-2026-01";
const MOCK_SIGNATURE = "bW9jay1lZDI1NTE5LXNpZ25hdHVyZS1mb3ItdGVzdHM";

const errJson = (status: number, code: string, message: string) =>
  HttpResponse.json({ error: { code, message } }, { status });

const deterministicHash = (seed: string): string => {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const part = (h >>> 0).toString(16).padStart(8, "0");
  return part.repeat(8);
};

interface Deps {
  enabled: boolean;
  options?: EsigningMockOptions;
  getCaller: () => {
    id: string;
    email: string;
    name: string;
    authMethod: string;
  };
  getArtifact: (
    id: string,
  ) => { id: string; title: string; currentVersion: number } | undefined;
}

export function createEsigningMock(deps: Deps): { handlers: HttpHandler[] } {
  const store = new Map<string, MockSignatureRequest[]>();
  const eventsByReq = new Map<string, MockSignatureEvent[]>();

  for (const req of deps.options?.requests ?? []) {
    const copy = structuredClone(req);
    const list = store.get(copy.artifactId) ?? [];
    list.push(copy);
    store.set(copy.artifactId, list);
    eventsByReq.set(copy.id, [
      {
        id: newId(),
        eventType: "request.created",
        partyId: null,
        actorKind: "user",
        createdAt: copy.createdAt,
      },
      ...copy.parties
        .filter((p) => p.status === "signed" && p.signedAt)
        .map((p) => ({
          id: newId(),
          eventType: "party.signed",
          partyId: p.id,
          actorKind: "user",
          createdAt: p.signedAt ?? copy.updatedAt,
        })),
      ...(copy.status === "completed" && copy.completedAt
        ? [
            {
              id: newId(),
              eventType: "request.completed",
              partyId: null,
              actorKind: "system",
              createdAt: copy.completedAt,
            },
          ]
        : []),
    ]);
  }

  const humanSession = deps.options?.humanSession ?? true;
  const unavailable = deps.options?.unavailable ?? false;

  const listFor = (artifactId: string) => store.get(artifactId) ?? [];
  const findReq = (artifactId: string, requestId: string) =>
    listFor(artifactId).find((r) => r.id === requestId);

  const buildCertificate = (req: MockSignatureRequest) => {
    const events = eventsByReq.get(req.id) ?? [];
    const certificate = {
      schemaVersion: "oa-esign-cert-v1",
      requestId: req.id,
      artifactId: req.artifactId,
      version: req.version,
      contentHash: req.contentHash,
      hashAlgorithm: "SHA-256",
      hashFormat: "raw-file-v1",
      files: [
        {
          path: "index.html",
          sha256: req.contentHash,
          bytes: 4096,
        },
      ],
      title: req.title,
      consentTextVersion: req.consentTextVersion,
      supersedesId: req.supersedesId,
      createdAt: req.createdAt,
      completedAt: req.completedAt ?? req.updatedAt,
      signers: req.parties.map((p) => ({
        partyId: p.id,
        name: p.name,
        email: p.email,
        role: p.role,
        org: p.org,
        userId: p.signedUserId,
        authMethod: p.authMethod,
        typedLegalName: p.typedLegalName,
        consentAcceptedAt: p.consentAcceptedAt,
        signedAt: p.signedAt,
        consentIpHash: null,
        userAgentHash: null,
      })),
      events,
    };
    return {
      requestId: req.id,
      artifactId: req.artifactId,
      version: req.version,
      contentHash: req.contentHash,
      kid: req.certificateKid ?? MOCK_KID,
      alg: "EdDSA" as const,
      canonicalPayload: JSON.stringify(certificate),
      signature: MOCK_SIGNATURE,
      certificate,
      jwksUrl: "/.well-known/oa-signing.json",
    };
  };

  const gate = () =>
    deps.enabled ? null : errJson(404, "not_found", "Not found");

  return {
    handlers: [
      http.get("*/api/v1/artifacts/:id/signatures", ({ params }) => {
        const closed = gate();
        if (closed) return closed;
        const artifactId = String(params.id);
        return HttpResponse.json({ requests: listFor(artifactId) });
      }),

      http.post(
        "*/api/v1/artifacts/:id/signatures",
        async ({ request, params }) => {
          const closed = gate();
          if (closed) return closed;
          const artifactId = String(params.id);
          const art = deps.getArtifact(artifactId);
          if (!art) return errJson(404, "not_found", "Artifact not found");
          const parsed = CreateSchema.safeParse(
            await request.json().catch(() => null),
          );
          if (!parsed.success) {
            return errJson(400, "bad_request", "Invalid signature request");
          }
          const seen = new Set<string>();
          const now = new Date().toISOString();
          const reqId = newId();
          const parties: MockSignatureParty[] = [];
          for (const p of parsed.data.parties) {
            const email = p.email.trim().toLowerCase();
            if (seen.has(email)) {
              return errJson(
                400,
                "bad_request",
                `Duplicate signer email in request: ${email}`,
              );
            }
            seen.add(email);
            parties.push({
              id: newId(),
              requestId: reqId,
              name: p.name.trim(),
              email,
              role: p.role.trim() || "signer",
              org: p.org?.trim() || null,
              status: "pending",
              signedAt: null,
              signedUserId: null,
              authMethod: null,
              typedLegalName: null,
              consentAcceptedAt: null,
              createdAt: now,
            });
          }

          const version = parsed.data.version ?? art.currentVersion;
          const caller = deps.getCaller();
          const created: MockSignatureRequest = {
            id: reqId,
            artifactId,
            ownerId: caller.id,
            version,
            contentHash: deterministicHash(`${artifactId}:v${version}`),
            status: "pending",
            supersedesId: parsed.data.supersedesRequestId ?? null,
            title: parsed.data.title ?? art.title,
            message: parsed.data.message ?? null,
            consentTextVersion:
              parsed.data.consentTextVersion ?? DEFAULT_CONSENT_VERSION,
            hasCertificate: false,
            certificateKid: null,
            createdAt: now,
            completedAt: null,
            updatedAt: now,
            parties,
          };
          const list = listFor(artifactId);
          list.unshift(created);
          store.set(artifactId, list);
          eventsByReq.set(reqId, [
            {
              id: newId(),
              eventType: "request.created",
              partyId: null,
              actorKind: "user",
              createdAt: now,
            },
          ]);
          return HttpResponse.json({ request: created }, { status: 201 });
        },
      ),

      http.post(
        "*/api/v1/artifacts/:id/signatures/:requestId/sign",
        async ({ request, params }) => {
          const closed = gate();
          if (closed) return closed;
          if (!humanSession) {
            return errJson(
              403,
              "human_session_required",
              "Signing or declining requires an interactive human browser session. Agents and API tokens cannot sign.",
            );
          }
          if (unavailable) {
            return errJson(
              503,
              "esigning_unavailable",
              "Signing service unavailable",
            );
          }
          const artifactId = String(params.id);
          const requestId = String(params.requestId);
          const req = findReq(artifactId, requestId);
          if (!req) {
            return errJson(404, "not_found", "Signature request not found");
          }
          if (req.status !== "pending") {
            return errJson(
              409,
              "conflict",
              `Cannot sign a request in status "${req.status}"`,
            );
          }
          const parsed = SignSchema.safeParse(
            await request.json().catch(() => null),
          );
          if (!parsed.success) {
            return errJson(400, "bad_request", "Invalid sign payload");
          }
          const caller = deps.getCaller();
          const email = caller.email.trim().toLowerCase();
          const party = req.parties.find(
            (p) => p.email.trim().toLowerCase() === email,
          );
          if (!party) {
            return errJson(
              403,
              "forbidden",
              "Your email address is not an invited signer on this signature request",
            );
          }
          if (party.status !== "pending") {
            return errJson(
              409,
              "conflict",
              `Your signer slot is already "${party.status}"`,
            );
          }
          const now = new Date().toISOString();
          party.status = "signed";
          party.signedAt = now;
          party.signedUserId = caller.id;
          party.authMethod = caller.authMethod;
          party.typedLegalName = parsed.data.typedLegalName;
          party.consentAcceptedAt = now;
          req.updatedAt = now;

          const events = eventsByReq.get(req.id) ?? [];
          events.push({
            id: newId(),
            eventType: "party.signed",
            partyId: party.id,
            actorKind: "user",
            createdAt: now,
          });

          const allSigned = req.parties.every((p) => p.status === "signed");
          if (allSigned) {
            req.status = "completed";
            req.completedAt = now;
            req.hasCertificate = true;
            req.certificateKid = MOCK_KID;
            events.push({
              id: newId(),
              eventType: "request.completed",
              partyId: null,
              actorKind: "system",
              createdAt: now,
            });
          }
          eventsByReq.set(req.id, events);
          return HttpResponse.json({
            request: structuredClone(req),
            completed: allSigned,
          });
        },
      ),

      http.post(
        "*/api/v1/artifacts/:id/signatures/:requestId/decline",
        async ({ request, params }) => {
          const closed = gate();
          if (closed) return closed;
          if (!humanSession) {
            return errJson(
              403,
              "human_session_required",
              "Signing or declining requires an interactive human browser session. Agents and API tokens cannot sign.",
            );
          }
          const artifactId = String(params.id);
          const requestId = String(params.requestId);
          const req = findReq(artifactId, requestId);
          if (!req) {
            return errJson(404, "not_found", "Signature request not found");
          }
          if (req.status !== "pending") {
            return errJson(
              409,
              "conflict",
              `Cannot decline a request in status "${req.status}"`,
            );
          }
          const parsed = DeclineSchema.safeParse(
            await request.json().catch(() => ({})),
          );
          if (!parsed.success) {
            return errJson(400, "bad_request", "Invalid decline payload");
          }
          const caller = deps.getCaller();
          const email = caller.email.trim().toLowerCase();
          const party = req.parties.find(
            (p) => p.email.trim().toLowerCase() === email,
          );
          if (!party) {
            return errJson(
              403,
              "forbidden",
              "Your email address is not an invited signer on this signature request",
            );
          }
          if (party.status !== "pending") {
            return errJson(
              409,
              "conflict",
              `Your signer slot is already "${party.status}"`,
            );
          }
          const now = new Date().toISOString();
          party.status = "declined";
          party.signedAt = now;
          party.signedUserId = caller.id;
          party.authMethod = caller.authMethod;
          req.status = "declined";
          req.updatedAt = now;
          const events = eventsByReq.get(req.id) ?? [];
          events.push({
            id: newId(),
            eventType: "party.declined",
            partyId: party.id,
            actorKind: "user",
            createdAt: now,
          });
          eventsByReq.set(req.id, events);
          return HttpResponse.json({ request: structuredClone(req) });
        },
      ),

      http.post(
        "*/api/v1/artifacts/:id/signatures/:requestId/withdraw",
        ({ params }) => {
          const closed = gate();
          if (closed) return closed;
          const artifactId = String(params.id);
          const requestId = String(params.requestId);
          const req = findReq(artifactId, requestId);
          if (!req) {
            return errJson(404, "not_found", "Signature request not found");
          }
          if (req.status !== "pending") {
            return errJson(
              409,
              "conflict",
              `Only pending signature requests can be withdrawn (current status: "${req.status}")`,
            );
          }
          const now = new Date().toISOString();
          req.status = "withdrawn";
          req.updatedAt = now;
          const events = eventsByReq.get(req.id) ?? [];
          events.push({
            id: newId(),
            eventType: "request.withdrawn",
            partyId: null,
            actorKind: "user",
            createdAt: now,
          });
          eventsByReq.set(req.id, events);
          return HttpResponse.json({ request: structuredClone(req) });
        },
      ),

      http.get(
        "*/api/v1/artifacts/:id/signatures/:requestId/certificate",
        ({ params }) => {
          const closed = gate();
          if (closed) return closed;
          const artifactId = String(params.id);
          const requestId = String(params.requestId);
          const req = findReq(artifactId, requestId);
          if (!req) {
            return errJson(404, "not_found", "Signature request not found");
          }
          if (req.status !== "completed" || !req.hasCertificate) {
            return errJson(
              409,
              "conflict",
              "Certificate of Completion is only available for completed signature requests",
            );
          }
          return HttpResponse.json(buildCertificate(req));
        },
      ),
    ],
  };
}
