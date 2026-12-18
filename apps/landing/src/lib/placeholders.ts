import { REPO_URL } from "@oa/shared";
import { LIMIT_PLACEHOLDERS } from "./limits.ts";
import { planWarningsTable } from "./plan-warnings.ts";

// Docs write {REPO_URL} (and {LATEST_RELEASE_API}, derived from it) so the
// repo URL is defined only in @oa/shared, {LIMIT_*} for LIMITS, and
// {PLAN_WARNINGS_TABLE} for scripts/setup's warning strings.
//
// One list, two readers: the Astro content loader below, and
// scripts/site-sync (which copies the docs onto the docs site's Hub), so a
// value can't be current in one place and stale in the other.

/** The GitHub API URL the install runbook reads the latest release tag from. */
export const LATEST_RELEASE_API = `${REPO_URL.replace(
  "https://github.com/",
  "https://api.github.com/repos/",
)}/releases/latest`;

/** Every placeholder a docs page may write, and the text it becomes. */
export async function docsPlaceholders(): Promise<Record<string, string>> {
  return {
    ...LIMIT_PLACEHOLDERS,
    "{PLAN_WARNINGS_TABLE}": await planWarningsTable(),
    "{REPO_URL}": REPO_URL,
    "{LATEST_RELEASE_API}": LATEST_RELEASE_API,
  };
}

/** Fill every placeholder in a docs body. */
export function fillPlaceholders(
  body: string,
  placeholders: Record<string, string>,
): string {
  return Object.entries(placeholders).reduce(
    (b, [k, v]) => b.replaceAll(k, v),
    body,
  );
}
