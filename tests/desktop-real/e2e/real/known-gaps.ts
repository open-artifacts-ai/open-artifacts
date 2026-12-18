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

export const KNOWN_GAPS: Readonly<Record<string, KnownGap>> = {};
