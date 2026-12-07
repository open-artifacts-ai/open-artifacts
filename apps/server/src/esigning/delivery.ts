import {
  ESIGNING_FLAG,
  type Member,
  newId,
  planOf,
  viewerPath,
} from "@oa/shared";
import { callerOf, planOfMember } from "../auth/authz.js";
import { emailEnabled, sendEmail } from "../email/send.js";
import { type EmailContent, oneLine } from "../email/templates.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { escapeHtml } from "../mcp/template.js";
import {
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
  const tier = planOfMember(user)?.tier ?? planOf(env.PLAN);
  if (tier !== "free") return;
  const row = await env.DB.prepare("SELECT created_at FROM users WHERE id = ?")
    .bind(user.id)
    .first<{ created_at: number }>();
  if (!row || row.created_at > Date.now() - FREE_SIGNING_MIN_AGE_MS) {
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
      ...(kind === "invite"
        ? { artifactId: request.artifactId }
        : { caps: [] }),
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

/** Include the exact canonical payload alongside its Ed25519 seal, so the certificate
 * contains all fields required to verify the immutable signed version offline. */
export function certificateHtml(
  c: CertificateResponse,
  request: SignatureRequestDto,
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
<h2>Signed certificate payload</h2><pre>${escapeHtml(c.canonicalPayload)}</pre></html>`;
}

export async function completionAttachments(
  env: Env,
  user: Member,
  request: SignatureRequestDto,
  certificate: CertificateResponse,
): Promise<EmailAttachment[]> {
  await enabled(env, user);
  const original = await renderSigningVersionPdf(
    env,
    callerOf(user),
    request.artifactId,
    request.version,
  );
  const certBytes = await printCertificateHtml(
    env,
    certificateHtml(certificate, request),
  );
  const { PDFDocument } = await import("pdf-lib");
  const signed = await PDFDocument.load(original);
  const cert = await PDFDocument.load(certBytes);
  for (const page of await signed.copyPages(cert, cert.getPageIndices()))
    signed.addPage(page);
  // Preserve the exact signed JSON, including whitespace and Unicode, for offline verification.
  const envelope = new TextEncoder().encode(JSON.stringify(certificate));
  for (const pdf of [signed, cert])
    await pdf.attach(envelope, "certificate.json", {
      mimeType: "application/json",
    });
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
    attachment(pdfFilename(`${request.title} - signed`), await signed.save()),
    attachment("certificate-of-completion.pdf", await cert.save()),
  ];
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
  const text = `Everyone has signed "${title}" (version ${request.version}). The signed document and Certificate of Completion are attached.`;
  return deliver(env, user, request, "completion", async () => {
    attachments ??= completionAttachments(env, user, request, certificate);
    return {
      subject: `Signing completed: ${title}`,
      text,
      html: `<p>${escapeHtml(text)}</p>`,
      attachments: await attachments,
    };
  });
}
