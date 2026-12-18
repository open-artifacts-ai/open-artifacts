import {
  FOLDER_PROJECT_LINKS_FLAG,
  FolderProjectBackfillResultSchema,
  type FolderProjectLink,
  FolderProjectLinkSchema,
  FolderProjectLinksSchema,
  R,
} from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiClientError, api } from "./client";
import { fk } from "./folders";
import { useFlag } from "./useFlag";

const key = [...fk.all, "project-links"] as const;

export function useProjectLinks(allowed = true) {
  const folders = useFlag("folders.enabled");
  const rollout = useFlag(FOLDER_PROJECT_LINKS_FLAG);
  const enabled = allowed && folders && rollout;
  const query = useQuery({
    enabled,
    queryKey: key,
    queryFn: ({ signal }) =>
      api.get(R.folderProjectLinks, FolderProjectLinksSchema, signal),
  });
  // A disabled observer can still see cached data after a rollout change.
  return enabled ? query : null;
}

export type LinkQuery = NonNullable<ReturnType<typeof useProjectLinks>>;
type Change = { namespace: string; label: string } & (
  | { kind: "link"; folderId: string; folderName: string }
  | { kind: "unlink" }
  | { kind: "move"; folderId: string }
);

async function changeFiling(change: Change) {
  const { namespace } = change;
  switch (change.kind) {
    case "link":
      return {
        kind: change.kind,
        link: await api.send(
          "PUT",
          R.folderProjectLinks,
          { namespace, folderId: change.folderId },
          FolderProjectLinkSchema,
        ),
      };
    case "unlink":
      await api.send(
        "DELETE",
        `${R.folderProjectLinks}?namespace=${encodeURIComponent(namespace)}`,
        undefined,
      );
      return { kind: change.kind };
    case "move": {
      // One explicit click per batch. A stale prompt cannot target another folder.
      const result = await api.send(
        "POST",
        R.folderProjectBackfill,
        { namespace, folderId: change.folderId },
        FolderProjectBackfillResultSchema,
      );
      return { kind: change.kind, ...result };
    }
  }
}

export type Preview = {
  link: FolderProjectLink;
  label: string;
  moved?: number;
};
export function useProjectFiling(onClose?: () => void) {
  const client = useQueryClient();
  const [preview, setPreview] = useState<Preview>();
  const mutation = useMutation({
    mutationFn: changeFiling,
    onSuccess: async (result, change) => {
      if (result.kind === "move") {
        setPreview(
          (prev) =>
            prev && {
              ...prev,
              moved: (prev.moved ?? 0) + result.moved,
              link: { ...prev.link, unfiledCount: result.remaining },
            },
        );
        await Promise.all([
          client.invalidateQueries({ queryKey: fk.all }),
          client.invalidateQueries({ queryKey: ["artifacts"] }),
        ]);
        return;
      }
      await client.invalidateQueries({ queryKey: key });
      if (result.kind === "link") {
        if (onClose && !result.link.unfiledCount) onClose();
        else setPreview({ link: result.link, label: change.label });
      } else {
        setPreview((prev) =>
          prev?.link.namespace === change.namespace ? undefined : prev,
        );
        onClose?.();
      }
    },
    onError: async (error, change) => {
      if (error instanceof ApiClientError && error.status === 404)
        await client.invalidateQueries({ queryKey: fk.all });
      else if (change.kind === "move")
        await client.invalidateQueries({ queryKey: key });
    },
  });
  const skip = () => {
    setPreview(undefined);
    mutation.reset();
    onClose?.();
  };
  return {
    preview,
    skip,
    busy: mutation.isPending,
    change: mutation.mutate,
    failed: mutation.isError ? mutation.variables : undefined,
    error: mutation.error,
    pending: mutation.isPending ? mutation.variables : undefined,
  };
}
