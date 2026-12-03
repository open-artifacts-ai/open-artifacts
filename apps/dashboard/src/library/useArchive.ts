import { type ArtifactSummary, R } from "@oa/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { qk } from "../api/queries";
import { toast } from "../layout/toast";

export function useArchive(archived: boolean) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (items: ArtifactSummary[]) => {
      const failed: ArtifactSummary[] = [];
      for (const item of items) {
        try {
          await api.send("PATCH", R.artifact(item.id), { archived });
          await client.invalidateQueries({ queryKey: qk.artifact(item.id) });
        } catch {
          failed.push(item);
        }
      }
      await Promise.all(
        ["artifacts", "search"].map((key) =>
          client.invalidateQueries({ queryKey: [key] }),
        ),
      );
      if (failed.length) {
        toast({
          title: `Couldn’t ${archived ? "archive" : "unarchive"} ${failed.map((item) => item.title).join(", ")}.`,
        });
      }
      return failed;
    },
  });
}
