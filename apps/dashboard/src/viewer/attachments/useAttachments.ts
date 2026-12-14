import {
  type AttachArtifactInput,
  AttachArtifactInputSchema,
  type AttachmentItem,
  type AttachmentList,
  AttachmentListSchema,
  contentTypeFor,
  PublishResultSchema,
  R,
  UploadCreatedSchema,
} from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../api/client";
import { qk } from "../../api/queries";
import { validateUpload } from "../../upload/uploadPipeline";

const attachmentsKey = (id: string) => ["artifact", id, "attachments"] as const;

function titleFromFilename(name: string): string {
  const trimmed = name.trim();
  const base = trimmed.replace(/\.[^./\\]+$/, "").trim();
  return base || trimmed || "Attachment";
}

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

export function useUploadAttachment(parentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (file: File) => {
      const [path] = validateUpload([file]);
      if (!path) throw new Error("Invalid file");
      const contentType = contentTypeFor(path);
      const created = await api.send(
        "POST",
        R.uploads,
        { attachTo: parentId, path, size: file.size, contentType },
        UploadCreatedSchema,
      );
      await api.putRaw(created.url, file, contentType);
      return api.send(
        "POST",
        R.artifacts,
        {
          id: created.artifactId,
          title: titleFromFilename(file.name),
          entry: path,
          files: { [path]: { uploadId: created.uploadId } },
        },
        PublishResultSchema,
      );
    },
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
