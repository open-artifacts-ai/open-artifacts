import { Button, Input, Label } from "@oa/ui/shadcn";
import { ShieldCheck } from "lucide-react";
import { type FormEvent, useEffect, useId, useState } from "react";
import {
  esigningErrorMessage,
  type SignatureRequestDto,
  useDeclineRequest,
  useSignRequest,
} from "../../api/esigning";
import { Modal } from "../../layout/Modal";
import { toast } from "../../layout/toast";

const CONSENT_TEXT =
  "I consent to conduct this transaction electronically under the U.S. ESIGN Act, UETA, and eIDAS (Simple Electronic Signature), and I agree that my typed legal name below constitutes my binding electronic signature on this exact document version.";

export function SignDocumentDialog({
  open,
  onClose,
  artifactId,
  request,
  signerEmail,
  signerName,
  authMethodLabel = "Verified session",
  initialMode = "sign",
  onSigned,
  onDeclined,
}: {
  open: boolean;
  onClose: () => void;
  artifactId: string;
  request: SignatureRequestDto;
  signerEmail: string;
  signerName?: string | null;
  authMethodLabel?: string;
  initialMode?: "sign" | "decline";
  onSigned?: (res: {
    request: SignatureRequestDto;
    completed: boolean;
  }) => void;
  onDeclined?: (res: { request: SignatureRequestDto }) => void;
}) {
  const sign = useSignRequest(artifactId);
  const decline = useDeclineRequest(artifactId);

  const [mode, setMode] = useState<"sign" | "decline">(initialMode);
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [typedLegalName, setTypedLegalName] = useState(signerName ?? "");
  const [declineReason, setDeclineReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const formId = useId();
  const consentId = useId();
  const nameId = useId();
  const reasonId = useId();

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setConsentAccepted(false);
    setTypedLegalName(signerName ?? "");
    setDeclineReason("");
    setError(null);
  }, [open, initialMode, signerName]);

  const busy = sign.isPending || decline.isPending;
  const trimmedName = typedLegalName.trim();
  const canSign = consentAccepted && trimmedName.length > 0 && !busy;

  const handleSignSubmit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!consentAccepted) {
      setError("You must accept the electronic signature consent to sign.");
      return;
    }
    if (!trimmedName) {
      setError("Enter your full legal name to sign.");
      return;
    }
    sign.submit(
      {
        requestId: request.id,
        input: {
          consentAccepted: true,
          typedLegalName: trimmedName,
        },
      },
      {
        onSuccess: (res) => {
          toast({
            title: res.completed
              ? "Document signed and sealed"
              : "Your signature has been recorded",
            tone: "success",
          });
          onSigned?.(res);
          onClose();
        },
        onError: (err) => {
          setError(esigningErrorMessage(err, "Couldn't record signature."));
        },
      },
    );
  };

  const handleDeclineSubmit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    decline.submit(
      {
        requestId: request.id,
        input: {
          reason: declineReason.trim() ? declineReason.trim() : null,
        },
      },
      {
        onSuccess: (res) => {
          toast({ title: "Signature request declined", tone: "neutral" });
          onDeclined?.(res);
          onClose();
        },
        onError: (err) => {
          setError(esigningErrorMessage(err, "Couldn't decline request."));
        },
      },
    );
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={mode === "sign" ? "Sign document" : "Decline signature request"}
      description={request.title}
      sheetOnPhone
      stickyFooter
      blockOutside
      footer={
        mode === "sign" ? (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-[var(--oa-danger)] hover:text-[var(--oa-danger)]"
              onClick={() => {
                setError(null);
                setMode("decline");
              }}
              disabled={busy}
            >
              Decline
            </Button>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onClose}
                disabled={busy}
              >
                Cancel
              </Button>
              <Button type="submit" form={formId} size="sm" disabled={!canSign}>
                {sign.isPending ? "Signing…" : "Sign document"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setError(null);
                setMode("sign");
              }}
              disabled={busy}
            >
              Back to signing
            </Button>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onClose}
                disabled={busy}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                form={formId}
                variant="destructive"
                size="sm"
                disabled={busy}
              >
                {decline.isPending ? "Declining…" : "Confirm decline"}
              </Button>
            </div>
          </div>
        )
      }
    >
      <div className="flex flex-col gap-3.5 py-1">
        {/* Verified host-chrome identity & document integrity summary */}
        <div
          data-esign-identity-card=""
          className="flex flex-col gap-2 rounded-md border border-border bg-[var(--oa-surface-2)] p-3 text-[length:var(--oa-text-xs)]"
        >
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <ShieldCheck
              className="size-4 shrink-0 text-[var(--oa-success-fg)]"
              aria-hidden="true"
            />
            <span>Verified signer identity</span>
          </div>
          <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt className="text-muted-foreground">Email</dt>
            <dd className="m-0 min-w-0 truncate font-medium text-foreground">
              {signerEmail}
            </dd>
            <dt className="text-muted-foreground">Auth</dt>
            <dd className="m-0 text-foreground">{authMethodLabel}</dd>
            <dt className="text-muted-foreground">Version</dt>
            <dd className="m-0 font-mono text-foreground">
              v{request.version} (immutable)
            </dd>
            <dt className="text-muted-foreground">SHA-256</dt>
            <dd
              data-esign-content-hash=""
              className="m-0 break-all font-mono text-[11px] text-muted-foreground"
            >
              {request.contentHash}
            </dd>
          </dl>
        </div>

        {request.message && (
          <p className="m-0 rounded-md border border-border bg-[var(--oa-surface)] px-3 py-2 text-[length:var(--oa-text-sm)] text-foreground">
            {request.message}
          </p>
        )}

        {mode === "sign" ? (
          <form
            id={formId}
            onSubmit={handleSignSubmit}
            className="flex flex-col gap-3.5"
            noValidate
          >
            <label
              htmlFor={consentId}
              className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border bg-[var(--oa-surface)] p-3 text-[length:var(--oa-text-xs)] leading-relaxed text-foreground"
            >
              <input
                id={consentId}
                type="checkbox"
                checked={consentAccepted}
                onChange={(e) => setConsentAccepted(e.target.checked)}
                className="mt-0.5 size-4 shrink-0 accent-[var(--oa-accent)]"
              />
              <span>{CONSENT_TEXT}</span>
            </label>

            <div className="flex flex-col gap-1.5">
              <Label
                htmlFor={nameId}
                className="text-[length:var(--oa-text-sm)]"
              >
                Full legal name
              </Label>
              <Input
                id={nameId}
                value={typedLegalName}
                onChange={(e) => setTypedLegalName(e.target.value)}
                placeholder="Type your full legal name"
                maxLength={200}
                autoComplete="name"
                required
              />
              <output
                aria-label="Signature preview"
                data-esign-signature-preview=""
                className="flex min-h-[56px] items-center justify-center rounded-md border border-dashed border-border bg-[var(--oa-surface)] px-3 py-2 text-center"
              >
                {trimmedName ? (
                  <span
                    className="break-words font-serif text-2xl italic tracking-wide text-foreground"
                    style={{
                      fontFamily:
                        'Georgia, "Times New Roman", "Palatino Linotype", serif',
                    }}
                  >
                    {trimmedName}
                  </span>
                ) : (
                  <span className="text-[length:var(--oa-text-xs)] text-muted-foreground">
                    Signature preview appears here
                  </span>
                )}
              </output>
            </div>
          </form>
        ) : (
          <form
            id={formId}
            onSubmit={handleDeclineSubmit}
            className="flex flex-col gap-2"
            noValidate
          >
            <Label
              htmlFor={reasonId}
              className="text-[length:var(--oa-text-sm)]"
            >
              Reason for declining (optional)
            </Label>
            <textarea
              id={reasonId}
              value={declineReason}
              onChange={(e) => setDeclineReason(e.target.value)}
              placeholder="Explain what needs to change before you can sign."
              rows={3}
              maxLength={2000}
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-[length:var(--oa-text-sm)] text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
            />
          </form>
        )}

        {error && (
          <p
            role="alert"
            className="m-0 rounded-md border border-[var(--oa-danger)] bg-[var(--oa-danger-soft)] px-3 py-2 text-[length:var(--oa-text-sm)] text-[var(--oa-danger)]"
          >
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}
