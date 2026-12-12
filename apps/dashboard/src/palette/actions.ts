// #4513: the few things the palette does itself rather than by navigating.
import { PdfExportResultSchema, PublishResultSchema, R } from "@oa/shared";
import type { QueryClient } from "@tanstack/react-query";
import { ApiClientError, api } from "../api/client";
import { toast } from "../layout/toast";
import { markFresh, NEW_DOC_TOAST } from "../viewer/doc/fresh";

/** The same POST the Library's "New doc" makes, then opens it. */
export async function createDocFromPalette(
  qc: QueryClient,
  go: (path: string) => void,
  title = "Untitled",
) {
  try {
    const made = await api.send(
      "POST",
      R.artifacts,
      { format: "doc", title: title.slice(0, 200) || "Untitled", content: "" },
      PublishResultSchema,
    );
    void qc.invalidateQueries({ queryKey: ["artifacts"] });
    markFresh(made.id);
    go(`/a/${made.id}`);
    toast({
      title: "Type a title, then press Enter to start writing.",
      tone: "neutral",
      id: NEW_DOC_TOAST,
    });
  } catch (e) {
    toast({
      title: "Couldn't create the doc.",
      description: e instanceof Error ? e.message : undefined,
      tone: "danger",
    });
  }
}

/** Session-only, like the OS preference it overrides: no stored setting exists. */
export function toggleTheme() {
  const root = document.documentElement;
  const dark =
    root.dataset.theme === "dark" ||
    (root.dataset.theme !== "light" &&
      globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches);
  root.dataset.theme = dark ? "light" : "dark";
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
    const res = await fetch(result.url);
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
