import { Button } from "@oa/ui/shadcn";
import { ChevronDown, ChevronUp, ShieldCheck } from "lucide-react";
import { useState } from "react";
import type { SignatureRequestDto } from "../../api/esigning";
import { BAR } from "../ui";

const formatShortDate = (iso: string | null): string => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d+Z$/, " UTC");
};

/**
 * Host-chrome verified completed signature summary rendered strictly OUTSIDE
 * the artifact iframe so untrusted iframe JS can never spoof or alter signed
 * signature blocks.
 */
export function CompletedSignaturesPanel({
  request,
  onViewCertificate,
}: {
  request: SignatureRequestDto;
  onViewCertificate: () => void;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      data-esign-completed-bar=""
      className="flex flex-col border-0 border-b border-border bg-[var(--oa-success-soft)] text-foreground"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 py-2 text-[length:var(--oa-text-sm)] max-[600px]:px-4">
        <div
          role="status"
          className="flex min-w-0 flex-1 items-center gap-2 font-medium text-[var(--oa-success-fg)] max-[600px]:basis-full"
        >
          <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">
            Signed · v{request.version} ({request.parties.length}{" "}
            {request.parties.length === 1 ? "signer" : "signers"})
          </span>
        </div>
        <div className="flex flex-none flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            className={BAR}
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? "Hide signatures" : "Signatures"}
            {expanded ? (
              <ChevronUp className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="size-3.5" aria-hidden="true" />
            )}
          </Button>
          {request.hasCertificate && (
            <Button
              type="button"
              size="xs"
              className={`${BAR} bg-[var(--oa-accent)] text-[var(--oa-accent-text)] hover:bg-[var(--oa-accent-fg)]`}
              onClick={onViewCertificate}
            >
              View Certificate
            </Button>
          )}
        </div>
      </div>

      {expanded && (
        <div
          data-esign-completed-cards=""
          className="border-t border-border bg-[var(--oa-surface)] px-5 py-3 max-[600px]:px-4"
        >
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {request.parties.map((p) => (
              <div
                key={p.id}
                data-esign-party-card=""
                className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-[var(--oa-surface-2)] p-3 text-[length:var(--oa-text-xs)]"
              >
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span
                    className="min-w-0 break-words line-clamp-3 font-serif text-base italic text-foreground"
                    style={{
                      fontFamily:
                        'Georgia, "Times New Roman", "Palatino Linotype", serif',
                    }}
                  >
                    {p.typedLegalName || p.name}
                  </span>
                  <span className="shrink-0 rounded bg-[var(--oa-success-soft)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--oa-success-fg)]">
                    Signed
                  </span>
                </div>
                <div className="min-w-0 truncate text-foreground">
                  {p.name}
                  {p.org ? ` · ${p.org}` : ""}
                </div>
                <div className="min-w-0 truncate text-muted-foreground">
                  {p.email} · {p.role}
                </div>
                <div className="font-mono text-[11px] text-muted-foreground">
                  {formatShortDate(p.signedAt)}
                  {p.authMethod ? ` · ${p.authMethod}` : ""}
                </div>
              </div>
            ))}
          </div>
          <p className="m-0 mt-2 break-all font-mono text-[11px] text-muted-foreground">
            v{request.version} · SHA-256: {request.contentHash}
          </p>
        </div>
      )}
    </div>
  );
}
