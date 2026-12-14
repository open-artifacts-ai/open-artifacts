import type { ArtifactSummary } from "@oa/shared";
import { viewerPath } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { ArrowLeft, Eye } from "lucide-react";
import { ApiClientError } from "../../api/client";
import { usePatchArtifact } from "../../api/queries";
import { useCan } from "../../auth/permissions";
import { toast } from "../../layout/toast";
import { AppLink } from "../../library/AppLink";

export function BacklinkBar({ artifact }: { artifact: ArtifactSummary }) {
  const parents = artifact.attachedTo;
  const can = useCan(artifact);
  const patch = usePatchArtifact(artifact.id);

  if (!parents?.length) return null;

  return (
    <div
      data-backlink-bar=""
      className="flex min-h-[36px] flex-wrap items-center justify-between gap-2 border-b border-border bg-[var(--oa-chrome,var(--background))] px-3 py-1.5 text-xs text-muted-foreground"
    >
      <div className="inline-flex flex-wrap items-center gap-1.5">
        <span>Attached to:</span>
        {parents.map((p) => (
          <AppLink
            key={p.id}
            href={viewerPath(p.id)}
            className="inline-flex items-center gap-1 font-semibold text-foreground hover:underline"
          >
            <ArrowLeft className="size-3" aria-hidden />
            {p.title}
          </AppLink>
        ))}
      </div>
      <div className="inline-flex items-center gap-1.5">
        {artifact.attachmentOnly && can.edit && (
          <Button
            variant="outline"
            size="sm"
            className="h-[25px] px-2 text-[11.5px]"
            data-promote-btn=""
            disabled={patch.isPending}
            onClick={() =>
              patch.mutate(
                { attachmentOnly: false },
                {
                  onSuccess: () =>
                    toast({
                      title: "Now visible in Library",
                      tone: "success",
                    }),
                  onError: (e: unknown) =>
                    toast({
                      title:
                        e instanceof ApiClientError
                          ? e.message
                          : "Couldn't promote",
                      tone: "danger",
                    }),
                },
              )
            }
          >
            <Eye className="mr-1 size-3" aria-hidden />
            Show in Library
          </Button>
        )}
      </div>
    </div>
  );
}
