import { type Harness, harnessSkills } from "@oa/shared/harness-skills";

export const harnessNames: string[] = Object.keys(harnessSkills);

/** Installer, doctor and refresh visit adapters in the same order. */
export const INSTALL_ORDER: readonly Harness[] = [
  "claude",
  "opencode",
  "cyberstrike",
  "pi",
  "omp",
  "codex",
  "hermes",
  "openclaw",
  "antigravity",
  "freehand",
  "t3code",
  "kimi-work",
  "kimi-code",
  "gemini-cli",
];
