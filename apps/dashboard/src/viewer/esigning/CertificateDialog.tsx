import { Button } from "@oa/ui/shadcn";
import { Check, Copy, Download, Printer, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import {
  type CertificateResponse,
  esigningErrorMessage,
  useSignatureCertificate,
} from "../../api/esigning";
import { Modal } from "../../layout/Modal";
import { toast } from "../../layout/toast";

const formatTimestamp = (iso?: string | null): string => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d+Z$/, " UTC");
};

const eventLabel = (eventType: string): string => {
  switch (eventType) {
    case "request.created":
      return "Signature request created";
    case "party.signed":
      return "Party signed";
    case "party.declined":
      return "Party declined";
    case "request.completed":
      return "Certificate sealed (Ed25519)";
    case "request.withdrawn":
      return "Request withdrawn";
    case "request.superseded":
      return "Request superseded";
    default:
      return eventType;
  }
};

export function buildVerificationBundleJson(cert: CertificateResponse): string {
  return JSON.stringify(
    {
      alg: cert.alg,
      kid: cert.kid,
      jwksUrl: cert.jwksUrl,
      requestId: cert.requestId,
      artifactId: cert.artifactId,
      version: cert.version,
      contentHash: cert.contentHash,
      signature: cert.signature,
      canonicalPayload: cert.canonicalPayload,
    },
    null,
    2,
  );
}

export function CertificateDialog({
  open,
  onClose,
  artifactId,
  requestId,
}: {
  open: boolean;
  onClose: () => void;
  artifactId: string;
  requestId: string | null;
}) {
  const q = useSignatureCertificate(artifactId, requestId, open);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) setCopied(false);
  }, [open]);

  const cert = q.data;
  const body = cert?.certificate;
  const signers = body?.signers ?? [];
  const events = body?.events ?? [];
  const hashFormat = body?.hashFormat ?? "raw-file-v1";

  const handleCopyJson = () => {
    if (!cert) return;
    const json = buildVerificationBundleJson(cert);
    void navigator.clipboard?.writeText(json).then(
      () => {
        setCopied(true);
        toast({ title: "Verification JSON copied", tone: "success" });
      },
      () => {
        toast({ title: "Couldn't copy verification JSON", tone: "danger" });
      },
    );
  };

  const handleDownloadJson = () => {
    if (!cert) return;
    const json = buildVerificationBundleJson(cert);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `certificate-${cert.artifactId}-v${cert.version}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handlePrint = () => {
    window.print();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Certificate of Completion"
      description={
        cert
          ? `Cryptographically sealed record for v${cert.version}`
          : "Verifying completion record…"
      }
      wide
      sheetOnPhone
      stickyFooter
      footer={
        <div className="oa-esign-print-hide flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!cert}
              onClick={handleCopyJson}
            >
              {copied ? (
                <Check className="size-3.5" aria-hidden="true" />
              ) : (
                <Copy className="size-3.5" aria-hidden="true" />
              )}
              {copied ? "Copied JSON" : "Copy verification JSON"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!cert}
              onClick={handleDownloadJson}
            >
              <Download className="size-3.5" aria-hidden="true" />
              Download certificate
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!cert}
              onClick={handlePrint}
            >
              <Printer className="size-3.5" aria-hidden="true" />
              Print
            </Button>
          </div>
          <Button type="button" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      {q.isLoading && (
        <p className="m-0 py-4 text-[length:var(--oa-text-sm)] text-muted-foreground">
          Loading Certificate of Completion…
        </p>
      )}
      {q.error && (
        <p
          role="alert"
          className="m-0 rounded-md border border-[var(--oa-danger)] bg-[var(--oa-danger-soft)] px-3 py-2 text-[length:var(--oa-text-sm)] text-[var(--oa-danger)]"
        >
          {esigningErrorMessage(q.error, "Couldn't load certificate.")}
        </p>
      )}
      {cert && (
        <div
          data-esign-certificate=""
          className="flex flex-col gap-4 py-1 text-[length:var(--oa-text-sm)]"
        >
          {/* Cryptographic seal summary */}
          <div className="flex flex-col gap-2 rounded-md border border-border bg-[var(--oa-success-soft)] p-3">
            <div className="flex items-center gap-2 font-semibold text-[var(--oa-success-fg)]">
              <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
              <span>Ed25519 Sealed Certificate</span>
            </div>
            <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-1.5 text-[length:var(--oa-text-xs)] sm:grid-cols-[auto_1fr]">
              <dt className="text-muted-foreground">Document</dt>
              <dd className="m-0 font-medium text-foreground">
                {body?.title ?? cert.artifactId} · v{cert.version}
              </dd>
              <dt className="text-muted-foreground">Key ID (kid)</dt>
              <dd className="m-0 font-mono text-foreground">{cert.kid}</dd>
              <dt className="text-muted-foreground">Algorithm</dt>
              <dd className="m-0 font-mono text-foreground">{cert.alg}</dd>
              <dt className="text-muted-foreground">Hash format</dt>
              <dd className="m-0 font-mono text-foreground">{hashFormat}</dd>
              <dt className="text-muted-foreground">SHA-256</dt>
              <dd className="m-0 break-all font-mono text-[11px] text-foreground">
                {cert.contentHash}
              </dd>
              <dt className="text-muted-foreground">Completed</dt>
              <dd className="m-0 font-mono text-foreground">
                {formatTimestamp(body?.completedAt)}
              </dd>
              <dt className="text-muted-foreground">Public JWKS</dt>
              <dd className="m-0 font-mono text-foreground">{cert.jwksUrl}</dd>
            </dl>
          </div>

          {/* Signers table/cards */}
          <section aria-label="Signers" className="flex flex-col gap-2">
            <h3 className="m-0 text-[length:var(--oa-text-sm)] font-semibold text-foreground">
              Verified signers ({signers.length})
            </h3>
            <div className="flex flex-col gap-2">
              {signers.map((s) => (
                <div
                  key={s.partyId}
                  data-esign-cert-signer=""
                  className="flex flex-col gap-1 rounded-md border border-border bg-[var(--oa-surface)] p-3 text-[length:var(--oa-text-xs)]"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-semibold text-foreground">
                      {s.typedLegalName || s.name}
                    </span>
                    <span className="font-mono text-muted-foreground">
                      {formatTimestamp(s.signedAt)}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-muted-foreground">
                    <span>{s.email}</span>
                    <span>Role: {s.role}</span>
                    {s.org && <span>Org: {s.org}</span>}
                    {s.authMethod && (
                      <span className="font-mono">Auth: {s.authMethod}</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Audit event timeline */}
          <section aria-label="Audit timeline" className="flex flex-col gap-2">
            <h3 className="m-0 text-[length:var(--oa-text-sm)] font-semibold text-foreground">
              Audit event timeline ({events.length})
            </h3>
            <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
              {events.map((ev) => (
                <li
                  key={ev.id}
                  data-esign-cert-event=""
                  className="flex flex-wrap items-baseline justify-between gap-2 rounded-md border border-border bg-[var(--oa-surface-2)] px-3 py-1.5 text-[length:var(--oa-text-xs)]"
                >
                  <span className="font-medium text-foreground">
                    {eventLabel(ev.eventType)}
                  </span>
                  <span className="font-mono text-muted-foreground">
                    {formatTimestamp(ev.createdAt)}
                  </span>
                </li>
              ))}
            </ol>
          </section>
        </div>
      )}
    </Modal>
  );
}
