import {
  type AttachArtifactInput,
  AttachArtifactInputSchema,
  type AttachmentItem,
  type AttachmentList,
  AttachmentListSchema,
  R,
} from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../api/client";
import { qk } from "../../api/queries";

const attachmentsKey = (id: string) => ["artifact", id, "attachments"] as const;

export function useAttachments(id: string, enabled = true) {
  return useQuery({
    queryKey: attachmentsKey(id),
    queryFn: ({ signal }) =>
      api.get(R.artifactAttachments(id), AttachmentListSchema, signal),
    enabled,
  });
}

export function useAttachArtifact(parentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: AttachArtifactInput) =>
      api.send(
        "POST",
        R.artifactAttachments(parentId),
        AttachArtifactInputSchema.parse(input),
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: attachmentsKey(parentId) });
      void qc.invalidateQueries({ queryKey: qk.artifact(parentId) });
    },
  });
}

export function useDetachArtifact(parentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (attachedId: string) =>
      api.send("DELETE", R.artifactAttachment(parentId, attachedId), undefined),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: attachmentsKey(parentId) });
      void qc.invalidateQueries({ queryKey: qk.artifact(parentId) });
    },
  });
}

export type { AttachmentItem, AttachmentList };
