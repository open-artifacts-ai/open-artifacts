// #3461: Google Docs–style "Make a copy" dialog for any signed-in person who
// can view the page and create. Copies the currently viewed version as v1.
import {
  type ArtifactSummary,
  type CopyArtifactInput,
  defaultCopyTitle,
  viewerPath,
} from "@oa/shared";
import { Button, Input, Label } from "@oa/ui/shadcn";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import { useCopyArtifact } from "../api/queries";
import { useCan, useHosted } from "../auth/permissions";
import { LabelledCheckbox } from "../layout/LabelledCheckbox";
import { Modal } from "../layout/Modal";
import { publishTargets, SpacePicker } from "../spaces/SpacePicker";

const TITLE_MAX = 200;

export function CopyDialog({
  open,
  onClose,
  artifact,
  version,
}: {
  open: boolean;
  onClose: () => void;
  artifact: ArtifactSummary;
  version: number;
}) {
  const targets = publishTargets(useHosted());
  const { personalSpaceId, hasChoice } = targets;
  const can = useCan(artifact);
  const canShare = can.share;
  const hasComments = artifact.comments !== false;

  const navigate = useNavigate();
  const copy = useCopyArtifact(artifact.id);

  const [title, setTitle] = useState(() => defaultCopyTitle(artifact.title));
  const [spaceId, setSpaceId] = useState<string | undefined>(
    () => personalSpaceId ?? undefined,
  );
  const [copyComments, setCopyComments] = useState(false);
  const [copyShares, setCopyShares] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const formId = useId();
  const nameId = useId();
  const commentsId = useId();
  const sharesId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  // Reset form state every time the dialog opens.
  useEffect(() => {
    if (!open) return;
    setTitle(defaultCopyTitle(artifact.title));
    setSpaceId(personalSpaceId ?? undefined);
    setCopyComments(false);
    setCopyShares(false);
    setError(null);
  }, [open, artifact.title, personalSpaceId]);

  const trimmed = title.trim().slice(0, TITLE_MAX);
  const busy = copy.isPending;
  const invalid = trimmed.length === 0;

  const spaceHelp = copyShares
    ? spaceId && spaceId === personalSpaceId
      ? "Copies the current people and visibility."
      : "People in this shared folder also get access by their role."
    : undefined;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || invalid) return;
    setError(null);

    // Pre-open synchronously on user gesture so Safari/mobile popup blockers
    // allow the new tab; close it on error or fall back to same-tab if blocked.
    const tab = window.open("about:blank", "_blank");

    const input: CopyArtifactInput = {
      title: trimmed,
      version,
      ...(hasChoice && spaceId ? { spaceId } : {}),
      copyComments: hasComments ? copyComments : false,
      copyShares: canShare ? copyShares : false,
    };

    try {
      const created = await copy.mutateAsync(input);
      const target = viewerPath(created.id);
      onClose();
      if (tab && !tab.closed) {
        try {
          tab.opener = null;
        } catch {
          // Cross-origin or read-only opener in test environments.
        }
        tab.location.replace(`${target}?copied=1`);
      } else {
        void navigate({
          to: target as string,
          search: { copied: "1" } as never,
        });
      }
    } catch (err) {
      if (tab && !tab.closed) tab.close();
      setError(
        err instanceof ApiClientError ? err.message : "Couldn't make a copy.",
      );
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Make a copy"
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={busy || invalid}
            aria-busy={busy}
          >
            {busy ? "Making a copy…" : "Make a copy"}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="grid min-w-0 gap-[var(--oa-space-4)]"
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div className="grid gap-1.5">
          <Label
            htmlFor={nameId}
            className="text-[length:var(--oa-text-sm)] font-medium"
          >
            Name
          </Label>
          <Input
            ref={inputRef}
            id={nameId}
            value={title}
            maxLength={TITLE_MAX}
            required
            disabled={busy}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        {hasChoice && (
          <SpacePicker
            targets={targets}
            value={spaceId}
            onChange={setSpaceId}
            help={spaceHelp}
            disabled={busy}
          />
        )}
        {(hasComments || canShare) && (
          <div className="grid gap-[var(--oa-space-2)]">
            {hasComments && (
              <LabelledCheckbox
                id={commentsId}
                label="Copy comments"
                checked={copyComments}
                disabled={busy}
                onCheckedChange={setCopyComments}
              />
            )}
            {canShare && (
              <LabelledCheckbox
                id={sharesId}
                label="Share it with the same people"
                checked={copyShares}
                disabled={busy}
                onCheckedChange={setCopyShares}
              />
            )}
          </div>
        )}
        {error && (
          <p
            role="alert"
            className="m-0 text-[length:var(--oa-text-sm)] text-[var(--oa-danger)]"
          >
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
