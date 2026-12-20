import type { Folder } from "@oa/shared";
import { Button, Input } from "@oa/ui/shadcn";
import { type FormEvent, useId, useState } from "react";
import { ApiClientError } from "../api/client";
import { useCreateFolder, useRenameFolder } from "../api/folders";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";

type Props =
  | {
      mode: "create";
      parentId?: string;
      spaceId?: string;
      onClose: () => void;
      onDone?: (folder: Folder) => void;
    }
  | {
      mode: "rename";
      folder: Pick<Folder, "id" | "name">;
      onClose: () => void;
      onDone?: (folder: Folder) => void;
    };

/** Small single-field dialog for creating or renaming a folder (Gap 1). */
export function FolderNameDialog(props: Props) {
  const isRename = props.mode === "rename";
  const [name, setName] = useState(isRename ? props.folder.name : "");
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const create = useCreateFolder();
  const rename = useRenameFolder();
  const busy = create.isPending || rename.isPending;

  const trimmed = name.trim();
  const unchanged = isRename && trimmed === props.folder.name;
  const disabled = busy || !trimmed || unchanged;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (disabled) return;
    if (trimmed.includes("/")) {
      setError("Folder names cannot contain a slash.");
      return;
    }
    setError(null);
    try {
      const result = isRename
        ? await rename.mutateAsync({ id: props.folder.id, name: trimmed })
        : await create.mutateAsync({
            name: trimmed,
            ...(props.parentId ? { parentId: props.parentId } : {}),
            ...(props.spaceId && !props.parentId
              ? { spaceId: props.spaceId }
              : {}),
          });
      toast({
        title: isRename
          ? `Renamed to "${result.name}".`
          : `Created "${result.name}".`,
        tone: "success",
      });
      props.onDone?.(result);
      props.onClose();
    } catch (err) {
      setError(
        err instanceof ApiClientError
          ? err.message
          : isRename
            ? "Couldn't rename the folder."
            : "Couldn't create the folder.",
      );
    }
  };

  return (
    <Modal
      onClose={props.onClose}
      title={isRename ? "Rename folder" : "New folder"}
      sheetOnPhone
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={props.onClose}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            form="oa-folder-name-form"
            disabled={disabled}
            aria-busy={busy}
          >
            {busy
              ? isRename
                ? "Saving…"
                : "Creating…"
              : isRename
                ? "Save"
                : "Create"}
          </Button>
        </>
      }
    >
      <form
        id="oa-folder-name-form"
        onSubmit={(e) => void onSubmit(e)}
        className="grid gap-[var(--oa-space-2)]"
      >
        <label
          htmlFor={inputId}
          className="text-[length:var(--oa-text-sm)] font-medium"
        >
          Folder name
        </label>
        <Input
          id={inputId}
          autoFocus
          value={name}
          maxLength={120}
          placeholder="Untitled folder"
          aria-invalid={error ? true : undefined}
          onChange={(e) => {
            setName(e.target.value);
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
