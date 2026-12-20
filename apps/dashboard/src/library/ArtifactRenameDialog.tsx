import type { ArtifactSummary } from "@oa/shared";
import { Button, Input } from "@oa/ui/shadcn";
import { type FormEvent, useId, useState } from "react";
import { ApiClientError } from "../api/client";
import { usePatchArtifact } from "../api/queries";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";

const TITLE_MAX = 200;

/** Single-field modal for renaming an artifact from the Library or Folder context menu. */
export function ArtifactRenameDialog({
  artifact,
  onClose,
}: {
  artifact: Pick<ArtifactSummary, "id" | "title">;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(artifact.title);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const patch = usePatchArtifact(artifact.id);
  const busy = patch.isPending;

  const trimmed = title.trim();
  const unchanged = trimmed === artifact.title;
  const disabled = busy || !trimmed || unchanged;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (disabled) return;
    setError(null);
    try {
      const updated = await patch.mutateAsync({ title: trimmed });
      toast({
        title: `Renamed to "${updated.title}".`,
        tone: "success",
      });
      onClose();
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : "Couldn't rename this page.",
      );
    }
  };

  return (
    <Modal
      onClose={onClose}
      title="Rename page"
      sheetOnPhone
      footer={
        <>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            form="oa-artifact-rename-form"
            disabled={disabled}
            aria-busy={busy}
          >
            {busy ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      <form
        id="oa-artifact-rename-form"
        onSubmit={(e) => void onSubmit(e)}
        className="grid gap-[var(--oa-space-2)]"
      >
        <label
          htmlFor={inputId}
          className="text-[length:var(--oa-text-sm)] font-medium"
        >
          Page title
        </label>
        <Input
          id={inputId}
          autoFocus
          value={title}
          maxLength={TITLE_MAX}
          placeholder="Untitled"
          aria-invalid={error ? true : undefined}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => {
            setTitle(e.target.value);
            if (error) setError(null);
          }}
        />
        {error && (
          <p
            role="alert"
            className="m-0 text-[length:var(--oa-text-xs)] text-[var(--oa-danger)]"
          >
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
