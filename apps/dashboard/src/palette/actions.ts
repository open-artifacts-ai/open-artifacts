// #4513: the few things the palette does itself rather than by navigating.
import { PdfExportResultSchema, R } from "@oa/shared";
import { ApiClientError, api } from "../api/client";
import { apiFetch } from "../api/dashboardBuild";
import { toast } from "../layout/toast";
import { effectiveTheme, saveTheme } from "../theme";

export function toggleTheme(persist = true) {
  const next = effectiveTheme() === "dark" ? "light" : "dark";
  if (!persist) {
    document.documentElement.dataset.theme = next;
  } else if (!saveTheme(next)) {
    toast({
      title: "Couldn’t save appearance. Your last choice is still active.",
      tone: "danger",
    });
  }
}

/** Copies `link`, with a toast either way. */
export function copyLinkFromPalette(link: string) {
  const failed = () =>
    toast({
      title: "Couldn't copy",
      description: "Select it and copy it yourself.",
      tone: "danger",
    });
  if (!navigator.clipboard) return failed();
  navigator.clipboard
    .writeText(link)
    .then(() => toast({ title: "Link copied", tone: "success" }), failed);
}

/** The Viewer menu's server-side PDF export (#3996), run from the palette. */
export async function exportPdfFromPalette(
  artifact: { id: string; title?: string | null },
  version: number,
) {
  try {
    const result = await api.send(
      "POST",
      R.artifactPdf(artifact.id),
      { version },
      PdfExportResultSchema,
    );
    const res = await apiFetch(result.url);
    if (!res.ok) {
      toast({ title: "Could not export PDF.", tone: "danger" });
      return;
    }
    const blobUrl = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = `${artifact.title?.trim() || `${artifact.id}-v${version}`}.pdf`;
    a.click();
    URL.revokeObjectURL(blobUrl);
  } catch (e) {
    toast({
      title: e instanceof ApiClientError ? e.message : "Could not export PDF.",
      tone: "danger",
    });
  }
}
