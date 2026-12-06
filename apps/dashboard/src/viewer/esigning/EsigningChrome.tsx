import { type ArtifactSummary, R, viewerPath } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { AlertTriangle, FileSignature, PenTool } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../api/client";
import {
  esigningErrorMessage,
  type SignatureRequestDto,
  useSignatureRequests,
  useWithdrawRequest,
} from "../../api/esigning";
import { toast } from "../../layout/toast";
import { BAR } from "../ui";
import { CertificateDialog } from "./CertificateDialog";
import { CompletedSignaturesPanel } from "./CompletedSignaturesPanel";
import { type ParsedSignParty, parseSignBlocks } from "./parseSignBlocks";
import { RequestSignaturesDialog } from "./RequestSignaturesDialog";
import { SignDocumentDialog } from "./SignDocumentDialog";

const normalizeEmail = (email: string | null | undefined) =>
  email?.trim().toLowerCase() ?? "";

/**
 * Host-chrome Legal E-Signing surface rendered strictly OUTSIDE the artifact
 * iframe. When `enabled` (`artifacts.esigning` flag) is false, renders null
 * and triggers ZERO API calls.
 */
export function EsigningChrome({
  artifact,
  version,
  entryPath,
  viewer,
  canEdit,
  canDelete,
  enabled,
  requestOpen,
  onRequestOpenChange,
}: {
  artifact: ArtifactSummary;
  version: number;
  entryPath?: string;
  viewer: { email: string; name: string | null } | null;
  canEdit: boolean;
  canDelete: boolean;
  enabled: boolean;
  requestOpen: boolean;
  onRequestOpenChange: (open: boolean) => void;
}) {
  if (!enabled) return null;

  return (
    <EsigningChromeActive
      artifact={artifact}
      version={version}
      entryPath={entryPath}
      viewer={viewer}
      canEdit={canEdit}
      canDelete={canDelete}
      requestOpen={requestOpen}
      onRequestOpenChange={onRequestOpenChange}
    />
  );
}

function EsigningChromeActive({
  artifact,
  version,
  entryPath,
  viewer,
  canEdit,
  canDelete,
  requestOpen,
  onRequestOpenChange,
}: {
  artifact: ArtifactSummary;
  version: number;
  entryPath?: string;
  viewer: { email: string; name: string | null } | null;
  canEdit: boolean;
  canDelete: boolean;
  requestOpen: boolean;
  onRequestOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const list = useSignatureRequests(artifact.id, true);
  const withdraw = useWithdrawRequest(artifact.id);

  const [signModal, setSignModal] = useState<{
    request: SignatureRequestDto;
    mode: "sign" | "decline";
  } | null>(null);
  const [certRequestId, setCertRequestId] = useState<string | null>(null);
  const [parsedParties, setParsedParties] = useState<ParsedSignParty[]>([]);

  // Lazily parse `data-oa-sign` party hints from the HTML entry file ONLY when
  // an owner/editor opens the Request Signatures dialog.
  useEffect(() => {
    if (!requestOpen || !canEdit || !entryPath) {
      setParsedParties([]);
      return;
    }
    if (!/\.html?$/i.test(entryPath)) {
      setParsedParties([]);
      return;
    }
    const ctrl = new AbortController();
    void api
      .getText(R.versionFile(artifact.id, version, entryPath), ctrl.signal)
      .then(({ text }) => {
        if (!ctrl.signal.aborted) {
          setParsedParties(parseSignBlocks(text));
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setParsedParties([]);
      });
    return () => ctrl.abort();
  }, [requestOpen, canEdit, artifact.id, version, entryPath]);

  const requests = list.data?.requests ?? [];
  const viewerEmail = normalizeEmail(viewer?.email);

  // Version-isolated lookup: only requests targeting THIS exact `version`.
  const currentVersionRequests = useMemo(
    () => requests.filter((r) => r.version === version),
    [requests, version],
  );

  const completedCurrent = useMemo(
    () => currentVersionRequests.find((r) => r.status === "completed") ?? null,
    [currentVersionRequests],
  );

  const pendingCurrent = useMemo(
    () => currentVersionRequests.find((r) => r.status === "pending") ?? null,
    [currentVersionRequests],
  );

  // Latest completed request on a DIFFERENT version (for version-mismatch notice).
  const otherSignedVersion = useMemo(() => {
    if (completedCurrent || pendingCurrent) return null;
    const other = requests
      .filter((r) => r.status === "completed" && r.version !== version)
      .sort((a, b) => b.version - a.version)[0];
    return other ?? null;
  }, [requests, version, completedCurrent, pendingCurrent]);

  const myPendingParty = useMemo(() => {
    if (!pendingCurrent || !viewerEmail) return null;
    return (
      pendingCurrent.parties.find(
        (p) =>
          normalizeEmail(p.email) === viewerEmail && p.status === "pending",
      ) ?? null
    );
  }, [pendingCurrent, viewerEmail]);

  const signedCount = pendingCurrent
    ? pendingCurrent.parties.filter((p) => p.status === "signed").length
    : 0;

  const handleWithdraw = (requestId: string) => {
    withdraw.submit(requestId, {
      onSuccess: () => {
        toast({ title: "Signature request withdrawn", tone: "neutral" });
      },
      onError: (err) => {
        toast({
          title: esigningErrorMessage(err, "Couldn't withdraw request."),
          tone: "danger",
        });
      },
    });
  };

  return (
    <>
      {/* 1. Completed signature bar + host-chrome signature summary cards for THIS exact version */}
      {completedCurrent && (
        <CompletedSignaturesPanel
          request={completedCurrent}
          onViewCertificate={() => setCertRequestId(completedCurrent.id)}
        />
      )}

      {/* 2. Pending signature banner for an invited signer on THIS version */}
      {!completedCurrent && pendingCurrent && myPendingParty && viewer && (
        <div
          data-esign-pending-banner=""
          className="flex flex-wrap items-center gap-x-3 gap-y-2 border-0 border-b border-border bg-[var(--oa-accent-soft)] px-5 py-2 text-[length:var(--oa-text-sm)] leading-[1.45] text-foreground max-[600px]:px-4"
        >
          <div
            role="status"
            className="flex min-w-0 flex-1 items-center gap-2 max-[600px]:basis-full"
          >
            <PenTool
              className="size-4 shrink-0 text-[var(--oa-accent)]"
              aria-hidden="true"
            />
            <span className="min-w-0 break-words line-clamp-3">
              <strong>Signature requested</strong> on <b>v{version}</b>
              {pendingCurrent.message ? ` — ${pendingCurrent.message}` : ""}
            </span>
          </div>
          <div className="flex flex-none flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              className={`${BAR} bg-[var(--oa-accent)] text-[var(--oa-accent-text)] hover:bg-[var(--oa-accent-fg)]`}
              onClick={() =>
                setSignModal({ request: pendingCurrent, mode: "sign" })
              }
            >
              Review &amp; Sign
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              className={BAR}
              onClick={() =>
                setSignModal({ request: pendingCurrent, mode: "decline" })
              }
            >
              Decline
            </Button>
          </div>
        </div>
      )}

      {/* 3. Pending status bar when waiting on other signers (owner / already-signed viewer) */}
      {!completedCurrent && pendingCurrent && !myPendingParty && (
        <div
          data-esign-waiting-banner=""
          className="flex flex-wrap items-center gap-x-3 gap-y-2 border-0 border-b border-border bg-[var(--oa-surface-2)] px-5 py-2 text-[length:var(--oa-text-sm)] leading-[1.45] text-foreground max-[600px]:px-4"
        >
          <div
            role="status"
            className="flex min-w-0 flex-1 items-center gap-2 max-[600px]:basis-full"
          >
            <FileSignature
              className="size-4 shrink-0 text-[var(--oa-accent)]"
              aria-hidden="true"
            />
            <span className="min-w-0">
              Pending signatures on <b>v{version}</b> ({signedCount} of{" "}
              {pendingCurrent.parties.length} signed)
            </span>
          </div>
          {canDelete && (
            <div className="flex flex-none items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="outline"
                className={BAR}
                disabled={withdraw.isPending}
                onClick={() => handleWithdraw(pendingCurrent.id)}
              >
                {withdraw.isPending ? "Withdrawing…" : "Withdraw request"}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* 4. Version isolation notice: NEVER show an older version's "Signed" badge on a newer unsigned version */}
      {!completedCurrent && !pendingCurrent && otherSignedVersion && (
        <div
          data-esign-unsigned-version-banner=""
          className="flex flex-wrap items-center gap-x-3 gap-y-2 border-0 border-b border-border bg-[var(--oa-warning-soft)] px-5 py-2 text-[length:var(--oa-text-sm)] leading-[1.45] text-foreground max-[600px]:px-4"
        >
          <div
            role="status"
            className="flex min-w-0 flex-1 items-center gap-2 max-[600px]:basis-full"
          >
            <AlertTriangle
              className="size-4 shrink-0 text-[var(--oa-warning)]"
              aria-hidden="true"
            />
            <span className="min-w-0">
              <b>v{version}</b> is unsigned (
              <b>v{otherSignedVersion.version}</b> was signed)
            </span>
          </div>
          <div className="flex flex-none flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              className={BAR}
              onClick={() =>
                void navigate({
                  to: viewerPath(
                    artifact.id,
                    otherSignedVersion.version,
                  ) as string,
                })
              }
            >
              View v{otherSignedVersion.version}
            </Button>
            {otherSignedVersion.hasCertificate && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className={BAR}
                onClick={() => setCertRequestId(otherSignedVersion.id)}
              >
                v{otherSignedVersion.version} Certificate
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Dialogs (host-chrome modals strictly outside iframe) */}
      {canEdit && (
        <RequestSignaturesDialog
          open={requestOpen}
          onClose={() => onRequestOpenChange(false)}
          artifactId={artifact.id}
          artifactTitle={artifact.title}
          version={version}
          initialParties={parsedParties}
        />
      )}

      {signModal && viewer && (
        <SignDocumentDialog
          open={true}
          onClose={() => setSignModal(null)}
          artifactId={artifact.id}
          request={signModal.request}
          signerEmail={viewer.email}
          signerName={viewer.name}
          initialMode={signModal.mode}
        />
      )}

      <CertificateDialog
        open={certRequestId !== null}
        onClose={() => setCertRequestId(null)}
        artifactId={artifact.id}
        requestId={certRequestId}
      />
    </>
  );
}
