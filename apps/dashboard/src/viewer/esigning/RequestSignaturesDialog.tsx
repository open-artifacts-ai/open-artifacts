import { Button, Input, Label } from "@oa/ui/shadcn";
import { Lock, Plus, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import {
  esigningErrorMessage,
  type SignatureRequestDto,
  useCreateSignatureRequest,
} from "../../api/esigning";
import { Modal } from "../../layout/Modal";
import { toast } from "../../layout/toast";
import type { ParsedSignParty } from "./parseSignBlocks";

interface PartyRow {
  key: string;
  name: string;
  email: string;
  role: string;
  org: string;
}

let rowSeq = 0;
const nextRowKey = () => `party_${++rowSeq}`;

const toRows = (initial?: ParsedSignParty[]): PartyRow[] => {
  if (initial && initial.length > 0) {
    return initial.map((p) => ({
      key: nextRowKey(),
      name: p.name,
      email: p.email,
      role: p.role || "signer",
      org: p.org ?? "",
    }));
  }
  return [
    {
      key: nextRowKey(),
      name: "",
      email: "",
      role: "signer",
      org: "",
    },
  ];
};

const EMAIL_RE = /^[^\s@<>"'`,;:\\]+@[^\s@<>"'`,;:\\]+\.[^\s@<>"'`,;:\\]{2,}$/;

export function RequestSignaturesDialog({
  open,
  onClose,
  artifactId,
  artifactTitle,
  version,
  initialParties,
  supersedesRequestId,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  artifactId: string;
  artifactTitle: string;
  version: number;
  initialParties?: ParsedSignParty[];
  supersedesRequestId?: string;
  onCreated?: (req: SignatureRequestDto) => void;
}) {
  const create = useCreateSignatureRequest(artifactId);
  const [rows, setRows] = useState<PartyRow[]>(() => toRows(initialParties));
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  const formId = useId();
  const noteId = useId();
  const dirtyRef = useRef(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      dirtyRef.current = false;
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      dirtyRef.current = false;
      setRows(toRows(initialParties));
      setNote("");
      setError(null);
      return;
    }
    if (!dirtyRef.current && initialParties && initialParties.length > 0) {
      setRows(toRows(initialParties));
    }
  }, [open, initialParties]);

  const updateRow = (
    key: string,
    field: keyof Omit<PartyRow, "key">,
    value: string,
  ) => {
    dirtyRef.current = true;
    setRows((prev) =>
      prev.map((r) => (r.key === key ? { ...r, [field]: value } : r)),
    );
  };

  const addRow = () => {
    if (rows.length >= 25) return;
    dirtyRef.current = true;
    setRows((prev) => [
      ...prev,
      { key: nextRowKey(), name: "", email: "", role: "signer", org: "" },
    ]);
  };

  const removeRow = (key: string) => {
    dirtyRef.current = true;
    setRows((prev) =>
      prev.length > 1 ? prev.filter((r) => r.key !== key) : prev,
    );
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    const seen = new Set<string>();
    const parties: {
      name: string;
      email: string;
      role: string;
      org: string | null;
    }[] = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r) continue;
      const name = r.name.trim();
      const email = r.email.trim().toLowerCase();
      const role = r.role.trim() || "signer";
      const org = r.org.trim() || null;

      if (!name) {
        setError(`Signer ${i + 1} needs a full name.`);
        return;
      }
      if (!email || !EMAIL_RE.test(email)) {
        setError(`Signer ${i + 1} needs a valid email address.`);
        return;
      }
      if (seen.has(email)) {
        setError(`Duplicate signer email: ${email}`);
        return;
      }
      seen.add(email);
      parties.push({ name, email, role, org });
    }

    if (parties.length === 0) {
      setError("Add at least one signer.");
      return;
    }

    create.submit(
      {
        version,
        title: artifactTitle?.trim().slice(0, 300) || undefined,
        message: note.trim() ? note.trim() : null,
        ...(supersedesRequestId ? { supersedesRequestId } : {}),
        parties,
      },
      {
        onSuccess: ({ request }) => {
          toast({
            title: `Signature request sent for v${request.version}`,
            tone: "success",
          });
          onCreated?.(request);
          onClose();
        },
        onError: (err) => {
          setError(
            esigningErrorMessage(err, "Couldn't create signature request."),
          );
        },
      },
    );
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Request signatures"
      description={`Lock v${version} of "${artifactTitle}" and invite signers.`}
      wide
      sheetOnPhone
      stickyFooter
      blockOutside
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onClose}
            disabled={create.isPending}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            size="sm"
            disabled={create.isPending}
          >
            {create.isPending ? "Sending…" : "Send signature request"}
          </Button>
        </div>
      }
    >
      <form
        id={formId}
        onSubmit={handleSubmit}
        className="flex flex-col gap-4 py-1"
        noValidate
      >
        <div
          data-esign-lock-notice=""
          className="flex items-start gap-2.5 rounded-md border border-border bg-[var(--oa-surface-2)] px-3 py-2.5 text-[length:var(--oa-text-sm)] text-foreground"
        >
          <Lock
            className="mt-0.5 size-4 shrink-0 text-[var(--oa-accent)]"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <p className="m-0 font-medium">
              Immutable snapshot · Version v{version}
            </p>
            <p className="m-0 mt-0.5 text-muted-foreground">
              The server computes and locks the exact SHA-256 content hash of v
              {version} when this request is created. Later edits will not alter
              what signers approve.
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[length:var(--oa-text-sm)] font-medium text-foreground">
              Signers ({rows.length})
            </span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={addRow}
              disabled={rows.length >= 25 || create.isPending}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              Add signer
            </Button>
          </div>

          <div className="flex flex-col gap-3">
            {rows.map((row, idx) => (
              <div
                key={row.key}
                data-esign-party-row=""
                className="flex flex-col gap-2 rounded-md border border-border bg-[var(--oa-surface)] p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[length:var(--oa-text-xs)] font-medium text-muted-foreground">
                    Signer {idx + 1}
                  </span>
                  {rows.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      aria-label={`Remove signer ${idx + 1}`}
                      onClick={() => removeRow(row.key)}
                      disabled={create.isPending}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <Label
                      htmlFor={`${row.key}-name`}
                      className="text-[length:var(--oa-text-xs)]"
                    >
                      Full name
                    </Label>
                    <Input
                      id={`${row.key}-name`}
                      value={row.name}
                      onChange={(e) =>
                        updateRow(row.key, "name", e.target.value)
                      }
                      placeholder="Alex Rivera"
                      maxLength={200}
                      required
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label
                      htmlFor={`${row.key}-email`}
                      className="text-[length:var(--oa-text-xs)]"
                    >
                      Email
                    </Label>
                    <Input
                      id={`${row.key}-email`}
                      type="email"
                      value={row.email}
                      onChange={(e) =>
                        updateRow(row.key, "email", e.target.value)
                      }
                      placeholder="alex@example.com"
                      maxLength={320}
                      required
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label
                      htmlFor={`${row.key}-role`}
                      className="text-[length:var(--oa-text-xs)]"
                    >
                      Role
                    </Label>
                    <Input
                      id={`${row.key}-role`}
                      value={row.role}
                      onChange={(e) =>
                        updateRow(row.key, "role", e.target.value)
                      }
                      placeholder="signer"
                      maxLength={80}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label
                      htmlFor={`${row.key}-org`}
                      className="text-[length:var(--oa-text-xs)]"
                    >
                      Organization (optional)
                    </Label>
                    <Input
                      id={`${row.key}-org`}
                      value={row.org}
                      onChange={(e) =>
                        updateRow(row.key, "org", e.target.value)
                      }
                      placeholder="Acme Corp"
                      maxLength={200}
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor={noteId} className="text-[length:var(--oa-text-sm)]">
            Note to signers (optional)
          </Label>
          <textarea
            id={noteId}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Please review and sign by Friday."
            rows={2}
            maxLength={4000}
            className="w-full rounded-md border border-border bg-background px-3 py-2 text-[length:var(--oa-text-sm)] text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
          />
        </div>

        {error && (
          <p
            role="alert"
            className="m-0 rounded-md border border-[var(--oa-danger)] bg-[var(--oa-danger-soft)] px-3 py-2 text-[length:var(--oa-text-sm)] text-[var(--oa-danger)]"
          >
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
