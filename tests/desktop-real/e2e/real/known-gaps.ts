// Cells that are expected to fail today, each tied to a gap id from the
// #4270 audit. A cell listed here must fail, and fail the way its gap says:
// when it passes, the walk fails with "fixed", and the pull request that fixed
// the gap deletes the line. A cell not listed here must pass.
import type { Page } from "@playwright/test";

export interface KnownGap {
  readonly gap: string;
  readonly why: string;
  /** True when the page shows this gap's own symptom, not some other break. */
  symptom(view: Page): Promise<boolean>;
}

/**
 * G01: the viewer points an iframe at the content origin, and the app refuses
 * the navigation, so the frame never leaves its empty first document.
 */
const contentFrameBlocked: KnownGap = {
  gap: "G01",
  why: "Artifact content frames are blocked: the app refuses every cross-origin iframe in a workspace view.",
  async symptom(view) {
    const pageOrigin = new URL(view.url()).origin;
    const wanted = await view
      .locator("iframe[src]")
      .evaluateAll((frames) =>
        frames.map((f) => new URL((f as HTMLIFrameElement).src).origin),
      );
    const content = wanted.filter((o) => o !== pageOrigin && o !== "null");
    if (content.length === 0) return false;
    const loaded = new Set(
      view
        .frames()
        .map((f) => {
          try {
            return new URL(f.url()).origin;
          } catch {
            return "";
          }
        })
        .filter(Boolean),
    );
    return content.every((o) => !loaded.has(o));
  },
};

export const KNOWN_GAPS: Readonly<Record<string, KnownGap>> = {
  "html-page": contentFrameBlocked,
  "inline-edit": contentFrameBlocked,
  slides: contentFrameBlocked,
  design: contentFrameBlocked,
  "pdf-page": contentFrameBlocked,
};
