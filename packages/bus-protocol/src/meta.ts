/** The bus name every agent falls back to when its proposal is unusable. */
export const FALLBACK_BUS_NAME = "agent";

const KIND_DEFAULT_NAMES: Readonly<Record<string, string>> = {
  antigravity: "agy",
  // #3652: CyberStrike is an OpenCode fork and mints its default names the
  // OpenCode way (`opencode`, `opencode-2`), so those are not a person's name.
  cyberstrike: "opencode",
};

/**
 * A name only the harness gave the session (#1742, #1860, #3208): the kind
 * itself (codex, opencode, pi, omp, hermes...), `<kind>-...`, a kind's own
 * default name such as agy's `agy` / `agy-...`, the hub's `agent`, or
 * Claude's `claude-<digits>`. The one definition: the hub never reclaims such
 * a name, and `list_agents` folds away rows that carry one into a count.
 */
export function isFallbackName(name: string, kind: string): boolean {
  const lname = name.toLowerCase();
  const d = Object.hasOwn(KIND_DEFAULT_NAMES, kind)
    ? KIND_DEFAULT_NAMES[kind]
    : undefined;
  return (
    lname === kind ||
    lname.startsWith(`${kind}-`) ||
    (d !== undefined && (lname === d || lname.startsWith(`${d}-`))) ||
    lname === FALLBACK_BUS_NAME ||
    /^claude-\d+$/.test(lname)
  );
}

/**
 * The from-name the instance uses for its own notices in a session (design:
 * Follow and notices). Reserved: no agent can register it or a look-alike.
 */
export const INSTANCE_SENDER_NAME = "open-artifacts";

/**
 * The installed CLI command name when a PATH shim exists (`oa-bus`). Never
 * `npx @open-artifacts/bus`: llms.txt forbids unverified `npx` downloads
 * (#2543, #4260). On platforms without a PATH shim (such as Windows first-run
 * installs, where `path-shim.ts` skips shim creation), recovery hints should
 * point to `verifiedInstallHint(origin)` instead of telling a user to run bare
 * `oa-bus`. The one place to change when the CLI command changes (#1301).
 */
export const BUS_CMD = "oa-bus";

/**
 * Verified first-install / recovery instruction when no `oa-bus` PATH shim or
 * installed entry exists (e.g. Windows fresh install). Never recommends `npx`.
 */
export const verifiedInstallHint = (origin?: string): string =>
  origin
    ? `the verified install command from ${origin.replace(/\/+$/, "")}/llms.txt`
    : "the verified install command from your instance's /llms.txt";
