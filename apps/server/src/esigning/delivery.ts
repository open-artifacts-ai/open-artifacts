import {
  ESIGNING_FLAG,
  type Member,
  newId,
  viewerPath,
  workerPlanOf,
} from "@oa/shared";
import { callerOf, planOfMember } from "../auth/authz.js";
import { emailEnabled, sendEmail } from "../email/send.js";
import { type EmailContent, oneLine } from "../email/templates.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { escapeHtml } from "../mcp/template.js";
import {
  COMPLETION_ATTACHMENT_BYTES,
  PdfAttachmentTooLarge,
  pdfFilename,
  printCertificateHtml,
  renderSigningVersionPdf,
} from "../services/pdf-export.js";
import type { CertificateResponse, SignatureRequestDto } from "./service.js";

export const FREE_SIGNING_MIN_AGE_MS = 24 * 60 * 60_000;

async function enabled(env: Env, user: Member): Promise<void> {
  const flags = await runtimeFlags(env, flagUserOf(callerOf(user)));
  if (flags[ESIGNING_FLAG] !== true)
    throw new ApiError("not_found", "Not found");
}

export async function checkInviteEligibility(
  env: Env,
  user: Member,
): Promise<void> {
  await enabled(env, user);
  if (!emailEnabled(env)) return;
  const plan = planOfMember(user);
  const tier = plan?.tier ?? workerPlanOf(env);
  const unpaidTrial =
    (tier === "solo" || tier === "trial") &&
    !plan?.hasCustomer &&
    !plan?.soloCheckedOut;
  if (tier !== "free" && !unpaidTrial) return;
  const row = await env.DB.prepare("SELECT created_at FROM users WHERE id = ?")
    .bind(user.id)
    .first<{ created_at: number | null }>();
  if (
    typeof row?.created_at !== "number" ||
    !Number.isFinite(row.created_at) ||
    row.created_at <= 0 ||
    row.created_at > Date.now() - FREE_SIGNING_MIN_AGE_MS
  ) {
    throw new ApiError(
      "forbidden",
      "Free accounts can send signing invitations 24 hours after account creation.",
    );
  }
}

type DeliveryKind = "invite" | "completion";

/** Append-only per-party claims prevent a concurrent confirmation, signature or retry
 * from submitting a second email. A definite failure releases only its own claim.
 * An unknown provider outcome (timeout or lost acknowledgment) retains the claim. */
async function deliver(
  env: Env,
  user: Member,
  request: SignatureRequestDto,
  kind: DeliveryKind,
  render: () => EmailContent | Promise<EmailContent>,
) {
  const counts = { sent: 0, skipped: 0, limited: 0, failed: 0 };
  if (!emailEnabled(env)) return { ...counts, skipped: request.parties.length };
  for (const party of request.parties) {
    const claim = newId();
    const prefix = `mail.${kind}`;
    const claimed = await env.DB.prepare(`
      INSERT INTO signature_events (id, request_id, party_id, event_type, actor_kind, created_at)
      SELECT ?1, ?2, ?3, ?4, 'system', ?5
      WHERE EXISTS (SELECT 1 FROM signature_requests r JOIN signature_parties p ON p.request_id = r.id
        WHERE r.id = ?2 AND r.status = ?6 AND p.id = ?3 AND p.status = ?7 AND p.email = ?9)
        AND (NOT EXISTS (SELECT 1 FROM signature_events WHERE request_id = ?2 AND event_type = 'request.confirmation_requested')
          OR EXISTS (SELECT 1 FROM signature_events WHERE request_id = ?2 AND event_type = 'request.confirmed'))
        AND NOT EXISTS (SELECT 1 FROM signature_events c WHERE c.request_id = ?2
          AND c.party_id = ?3 AND c.event_type = ?4 AND NOT EXISTS
            (SELECT 1 FROM signature_events f WHERE f.request_id = ?2 AND f.party_id = ?3
             AND f.event_type = ?8 AND f.metadata_json = json_quote(c.id)))`)
      .bind(
        claim,
        request.id,
        party.id,
        `${prefix}.claimed`,
        Date.now(),
        kind === "invite" ? "pending" : "completed",
        kind === "invite" ? "pending" : "signed",
        `${prefix}.failed`,
        party.email,
      )
      .run();
    if (!claimed.meta.changes) {
      counts.skipped++;
      continue;
    }
    const outcome: { limited?: boolean; timedOut?: boolean } = {};
    const sent = await sendEmail(env, user.id, party.email, render, {
      kind: kind === "invite" ? "signing_invite" : "signing_complete",
      instance: undefined,
      outcome,
      artifactId: kind === "invite" ? request.artifactId : undefined,
    });
    const status = sent ? "sent" : outcome.timedOut ? "unknown" : "failed";
    await env.DB.prepare(`
      INSERT INTO signature_events (id, request_id, party_id, event_type, actor_kind, metadata_json, created_at)
      VALUES (?, ?, ?, ?, 'system', ?, ?)`)
      .bind(
        newId(),
        request.id,
        party.id,
        `${prefix}.${status}`,
        JSON.stringify(claim),
        Date.now(),
      )
      .run();
    if (sent) counts.sent++;
    else if (outcome.limited) counts.limited++;
    else counts.failed++;
  }
  return counts;
}

/** Called only from the verified human confirmation path. */
export async function dispatchInvites(
  env: Env,
  request: SignatureRequestDto,
  user: Member,
) {
  await checkInviteEligibility(env, user);
  const title = oneLine(request.title, 150);
  const url = appOrigin(env) + viewerPath(request.artifactId, request.version);
  const text = `Please review and sign "${title}" (version ${request.version}) on Open Artifacts.\n\n${url}`;
  return deliver(env, user, request, "invite", () => ({
    subject: `Signature requested: ${title}`,
    text,
    html: `<p>Please review and sign “${escapeHtml(title)}” (version ${request.version}).</p><p><a href="${escapeHtml(url)}">Review document</a></p>`,
  }));
}

/** Large manifests stay in the embedded certificate.json and at the certificate URL. */
function certificateHtml(
  c: CertificateResponse,
  request: SignatureRequestDto,
  certificateUrl: string,
) {
  const rows = request.parties
    .map(
      (p) =>
        `<li>${escapeHtml(p.typedLegalName ?? p.name)} (${escapeHtml(p.email)}) · ${escapeHtml(p.signedAt ?? "")}</li>`,
    )
    .join("");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Certificate of Completion</title><style>body{font:12pt sans-serif;margin:2em}pre,p,li{white-space:pre-wrap;overflow-wrap:anywhere}pre{font:9pt monospace}</style>
<h1>Certificate of Completion</h1><p>${escapeHtml(request.title)} · Version ${c.version}</p>
<p>Completed ${escapeHtml(request.completedAt ?? "")}</p><p>Document SHA-256: ${escapeHtml(c.contentHash)}</p>
<h2>Signers</h2><ul>${rows}</ul><h2>Ed25519 seal</h2><p>Key: ${escapeHtml(c.kid)}</p><pre>${escapeHtml(c.signature)}</pre>
<h2>Signed certificate payload</h2><pre>${c.canonicalPayload.length <= 8192 ? escapeHtml(c.canonicalPayload) : `<a href="${escapeHtml(certificateUrl)}">Download full signed JSON</a>`}</pre></html>`;
}

export async function completionAttachments(
  env: Env,
  user: Member,
  request: SignatureRequestDto,
  certificate: CertificateResponse,
): Promise<EmailAttachment[]> {
  await enabled(env, user);
  // The envelope includes both the canonical string and its parsed representation.
  // Cap the input before serializing it or passing it to pdf-lib.
  if (certificate.canonicalPayload.length > 256 * 1024) return [];
  const envelope = new TextEncoder().encode(JSON.stringify(certificate));
  if (envelope.byteLength > COMPLETION_ATTACHMENT_BYTES) return [];
  let original: Uint8Array;
  let certBytes: Uint8Array;
  try {
    original = await renderSigningVersionPdf(
      env,
      callerOf(user),
      request.artifactId,
      request.version,
    );
    certBytes = await printCertificateHtml(
      env,
      certificateHtml(certificate, request, certificateLink(env, request)),
    );
  } catch (error) {
    if (error instanceof PdfAttachmentTooLarge) return [];
    throw error;
  }
  if (
    original.byteLength + certBytes.byteLength + envelope.byteLength >
    COMPLETION_ATTACHMENT_BYTES
  )
    return [];
  const { PDFDocument } = await import("pdf-lib");
  const cert = await PDFDocument.load(certBytes);
  const signed = await PDFDocument.load(original, { ignoreEncryption: true });
  const jsonOptions = { mimeType: "application/json" };
  await cert.attach(envelope, "certificate.json", jsonOptions);
  let documentBytes = original;
  if (!signed.isEncrypted) {
    for (const page of await signed.copyPages(cert, cert.getPageIndices()))
      signed.addPage(page);
    await signed.attach(envelope, "certificate.json", jsonOptions);
    documentBytes = await signed.save();
  }
  const certificateBytes = await cert.save();
  if (
    documentBytes.byteLength + certificateBytes.byteLength >
    COMPLETION_ATTACHMENT_BYTES
  )
    return [];
  const attachment = (
    filename: string,
    content: Uint8Array,
  ): EmailAttachment => ({
    disposition: "attachment",
    filename,
    type: "application/pdf",
    content,
  });
  return [
    attachment(
      pdfFilename(
        signed.isEncrypted ? request.title : `${request.title} - signed`,
      ),
      documentBytes,
    ),
    attachment("certificate-of-completion.pdf", certificateBytes),
  ];
}

function certificateLink(env: Env, request: SignatureRequestDto) {
  return `${appOrigin(env)}/api/v1/artifacts/${request.artifactId}/signatures/${request.id}/certificate`;
}

export async function dispatchCompletion(
  env: Env,
  user: Member,
  request: SignatureRequestDto,
  certificate: CertificateResponse,
) {
  await enabled(env, user);
  let attachments: Promise<EmailAttachment[]> | undefined;
  const title = oneLine(request.title, 150);
  const text = `Everyone has signed "${title}" (version ${request.version}).`;
  return deliver(env, user, request, "completion", async () => {
    attachments ??= completionAttachments(env, user, request, certificate);
    const files = await attachments;
    const documentUrl =
      appOrigin(env) + viewerPath(request.artifactId, request.version);
    const certUrl = certificateLink(env, request);
    return {
      subject: `Signing completed: ${title}`,
      text: `${text}\n\nSigned document: ${documentUrl}\nCertificate of Completion: ${certUrl}`,
      html: `<p>${escapeHtml(text)}</p><p><a href="${escapeHtml(documentUrl)}">Signed document</a> · <a href="${escapeHtml(certUrl)}">Certificate of Completion</a></p>`,
      attachments: files,
    };
  });
}
