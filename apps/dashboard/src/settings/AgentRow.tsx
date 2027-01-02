// Connected apps rows (Design of Record v4: WUhssHpRYUNTLneQ, #6135):
// one clean flat row per AI app/harness with a single ON/OFF switch controlling
// both workspace (/mcp) and Private Memory access together.

import {
  type BusAgent,
  canonicalAppKey,
  connectedAppBucketKey,
  FALLBACK_GATEWAY_APP_NAME,
  isExcludedBridgeGrant,
  isFallbackGatewayGrant,
  isMemoryResource,
  type OAuthClient,
  shortAppDisplayName,
} from "@oa/shared";
import { avatarHue } from "@oa/ui";
import { agentMarkUrl, DESKTOP_MARKS } from "@oa/ui/agent-marks";
import { useToggleOAuthClientGithubReads } from "../api/queries";
import { useFrozen } from "../auth/permissions";
import { AppMark } from "../bus/AgentApp";
import { initials } from "../layout/UserAvatar";
import { relativeTime } from "../library/time";
import { Switch } from "./spaces/Switch";

export const LABEL_MAX = 60;

export { canonicalAppKey, isExcludedBridgeGrant };

/** True when a grant came through the hosted MCP gateway (cloud#869). */
export function isGatewayGrant(c: OAuthClient): boolean {
  return c.source === "gateway";
}

/** True when a gateway grant has no recorded client name (or server fallback). */
export function isFallbackGatewayName(c: OAuthClient): boolean {
  return isFallbackGatewayGrant(c);
}

/** User-facing app name for a gateway grant (falls back to "Connected app", never "MCP gateway"). */
export function gatewayDisplayName(c: OAuthClient): string {
  return isFallbackGatewayName(c)
    ? FALLBACK_GATEWAY_APP_NAME
    : c.clientName.trim();
}

/** Maps an OAuth grant's clientName to its canonical bus product, when known (#3143). */
export function grantProduct(clientName: string): string | undefined {
  const n = clientName.trim().toLowerCase();
  if (/claude/.test(n)) return "Claude Code";
  if (/codex/.test(n)) return "Codex";
  if (/cursor/.test(n)) return "Cursor";
  if (/opencode/.test(n)) return "OpenCode";
  if (/cyberstrike/.test(n)) return "CyberStrike";
  if (/oh-my-pi|\bomp\b/.test(n)) return "oh-my-pi";
  if (/^pi(\b|[-_])|\bpi-code\b/.test(n)) return "pi";
  if (/hermes/.test(n)) return "Hermes";
  if (/openclaw/.test(n)) return "OpenClaw";
  if (/antigravity|\bagy\b/.test(n)) return "Antigravity";
  if (/freehand/.test(n)) return "FreeHand";
  if (/t3\s*code|\bt3code\b/.test(n)) return "T3 Code";
  if (/^orca(?:$|[\s_-])|\borca[-_]?ide\b/.test(n)) return "Orca";
  if (/windsurf/.test(n)) return "Windsurf";
  if (/vs\s*code|vscode|visual studio code/.test(n)) return "VS Code";
  return undefined;
}

export type ConnectedAppRow = {
  /** Stable React key for this app row. */
  id: string;
  /** Canonical app key for named groups (sent to PATCH /api/v1/oauth-clients so 1,001+ grant groups toggle server-side). */
  canonicalApp?: string;
  /** Primary grant representing this app row (main /mcp preferred over legacy /memory/mcp). */
  primary: OAuthClient;
  /** Direct OAuth /mcp grant (eligible for self-hosted GitHub repo reads toggle). */
  directOAuth?: OAuthClient;
  /** Every underlying grant (main + paired legacy memory) toggled together by the row switch. */
  grants: OAuthClient[];
  /** Full title displayed on the row (e.g. "Google Antigravity 0.1.0", "Claude Code", or user label). */
  displayName: string;
  /** Shorter app name for aria-label and toast copy (e.g. "Google Antigravity"). */
  shortName: string;
  /** True when at least one underlying grant is enabled (not paused). */
  enabled: boolean;
  /** Earliest createdAt ISO across paired grants. */
  firstSeenIso: string;
  /** Latest lastUsedAt ISO across paired grants, if ever used. */
  lastUsedIso?: string;
  /** True when this row is a legacy unnamed gateway grant ("Connected app"). */
  fallbackName: boolean;
  /** Known bus product name for matching live bus agents ("Bus linked"), if applicable. */
  product?: string;
};

/**
 * Collapses raw OAuth + gateway grants into one flat row per canonical AI app:
 * - Excludes Open Artifacts Desktop and legacy "Open Artifacts Memory" bridge rows.
 * - Groups ALL workspace (/mcp) and legacy (/memory/mcp) grants sharing the same
 *   canonical AI app into ONE row & ONE toggle group so multiple sign-ins for
 *   the same app never create duplicate switches (#6135).
 * - Keeps legacy unnamed gateway fallback grants ("Connected app") distinct.
 */
export function groupConnectedApps(
  grants: readonly OAuthClient[],
): ConnectedAppRow[] {
  const visible = grants.filter((g) => !isExcludedBridgeGrant(g));
  const buckets = new Map<string, OAuthClient[]>();

  for (const g of visible) {
    const bucketKey = connectedAppBucketKey(g);
    if (!bucketKey) continue;
    const existing = buckets.get(bucketKey);
    if (existing) existing.push(g);
    else buckets.set(bucketKey, [g]);
  }

  const pickPrimary = (paired: readonly OAuthClient[]): OAuthClient => {
    const rank = (g: OAuthClient) => [
      isMemoryResource(g.resource) ? 1 : 0,
      g.disabledAt ? 1 : 0,
      g.label ? 0 : 1,
      -(Date.parse(g.lastUsedAt ?? "") || 0),
      Date.parse(g.createdAt) || 0,
    ];
    return [...paired].sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      for (let i = 0; i < ra.length; i++) {
        const diff = (ra[i] ?? 0) - (rb[i] ?? 0);
        if (diff !== 0) return diff;
      }
      return 0;
    })[0]!;
  };

  return [...buckets.entries()].map(([bucketKey, paired]) => {
    const primary = pickPrimary(paired);
    const fallbackName = isFallbackGatewayName(primary);
    const reported = [primary.clientName, primary.clientVersion]
      .filter(Boolean)
      .join(" ");
    const displayName = primary.label
      ? primary.label
      : fallbackName
        ? "Connected app"
        : reported || primary.clientName;
    const shortName = primary.label
      ? primary.label
      : fallbackName
        ? "Connected app"
        : shortAppDisplayName(primary.clientName);
    const directOAuth = paired.find(
      (g) => !isGatewayGrant(g) && !isMemoryResource(g.resource),
    );
    const earliest = paired.reduce(
      (min, g) => (g.createdAt < min ? g.createdAt : min),
      primary.createdAt,
    );
    const latestUsed = paired.reduce<string | undefined>((max, g) => {
      if (!g.lastUsedAt) return max;
      return !max || g.lastUsedAt > max ? g.lastUsedAt : max;
    }, undefined);
    const enabled = paired.some((g) => !g.disabledAt);
    const product = fallbackName ? undefined : grantProduct(primary.clientName);
    const canonicalApp = fallbackName
      ? undefined
      : canonicalAppKey(primary.clientName);
    return {
      id: bucketKey,
      canonicalApp,
      primary,
      directOAuth,
      grants: paired,
      displayName,
      shortName,
      enabled,
      firstSeenIso: earliest,
      lastUsedIso: latestUsed,
      fallbackName,
      product,
    };
  });
}

const day = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });

function Face({ row }: { row: ConnectedAppRow }) {
  const dim = row.enabled ? "" : "opacity-55";
  if (row.fallbackName) {
    return (
      <span
        aria-hidden="true"
        data-face=""
        data-face-fallback=""
        className={`grid size-8 flex-none place-items-center rounded-[6px] border border-dashed border-[var(--oa-border)] bg-[var(--oa-sunken)] text-muted-foreground transition-opacity duration-150 ${dim}`}
      >
        <svg
          viewBox="0 0 24 24"
          className="size-[18px]"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
        </svg>
      </span>
    );
  }
  if (/chatgpt/i.test(row.primary.clientName)) {
    return (
      <span
        aria-hidden="true"
        data-face=""
        className={`grid size-8 flex-none place-items-center rounded-[6px] border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] text-foreground transition-opacity duration-150 ${dim}`}
      >
        <svg
          viewBox="0 0 24 24"
          className="size-[18px]"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="8.2" />
          <path d="M8.5 10.5c1-1.7 3-2.5 5-2 1.8.4 3.1 2 3.1 3.8" />
          <path d="M15.5 13.5c-1 1.7-3 2.5-5 2-1.8-.4-3.1-2-3.1-3.8" />
        </svg>
      </span>
    );
  }
  if (row.product === "Antigravity") {
    return (
      <span
        aria-hidden="true"
        data-face=""
        className={`grid size-8 flex-none place-items-center rounded-[6px] border border-[color-mix(in_srgb,var(--oa-accent)_20%,transparent)] bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)] transition-opacity duration-150 ${dim}`}
      >
        <svg
          viewBox="0 0 24 24"
          className="size-[18px]"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 3 4 20h3.2l1.6-3.6h6.4L16.8 20H20L12 3Z" />
          <path d="M10.2 13.2 12 9.1l1.8 4.1" />
        </svg>
      </span>
    );
  }
  if (row.product && row.product in DESKTOP_MARKS) {
    const mark = DESKTOP_MARKS[row.product as keyof typeof DESKTOP_MARKS];
    const url = agentMarkUrl(mark);
    return (
      <span
        aria-hidden="true"
        data-face=""
        className={`grid size-8 flex-none place-items-center rounded-[6px] border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] text-foreground transition-opacity duration-150 ${dim}`}
      >
        {mark.mono ? (
          <span
            data-app-mark=""
            role="img"
            aria-label={row.product}
            className="inline-block size-[18px] flex-none bg-current"
            style={{
              maskImage: `url("${url}")`,
              WebkitMaskImage: `url("${url}")`,
              maskSize: "contain",
              WebkitMaskSize: "contain",
              maskRepeat: "no-repeat",
              WebkitMaskRepeat: "no-repeat",
              maskPosition: "center",
              WebkitMaskPosition: "center",
            }}
          />
        ) : (
          <img
            data-app-mark=""
            src={url}
            alt={row.product}
            className="inline-block size-[18px] flex-none"
          />
        )}
      </span>
    );
  }
  if (row.product) {
    return (
      <span
        aria-hidden="true"
        data-face=""
        className={`grid size-8 flex-none place-items-center rounded-[6px] border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] text-foreground transition-opacity duration-150 ${dim}`}
      >
        <AppMark
          product={row.product}
          name={row.product}
          className="size-[18px] align-0"
        />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      data-face=""
      className={`grid size-8 flex-none place-items-center rounded-[6px] text-[12px] font-semibold text-white transition-opacity duration-150 ${dim}`}
      style={{
        backgroundColor: `hsl(${avatarHue(row.primary.grantId)} 45% 30%)`,
      }}
    >
      {initials(row.primary.clientName, "")}
    </span>
  );
}

export function AgentRow({
  row,
  canToggleGithubReads = false,
  revokeOnly = false,
  togglePending = false,
  onToggleEnabled,
  liveAgents,
}: {
  row: ConnectedAppRow;
  /** #2619: self-hosted uncapped members keep the GitHub repo reads toggle on direct OAuth rows. */
  canToggleGithubReads?: boolean;
  /** Capped/revoke-only callers may turn an app OFF, never back ON. */
  revokeOnly?: boolean;
  togglePending?: boolean;
  onToggleEnabled: (next: boolean) => void;
  /** Live bus agents matching this app's product (shows "Bus linked" when enabled and live). */
  liveAgents?: readonly BusAgent[];
}) {
  const frozen = useFrozen();
  const githubReads = useToggleOAuthClientGithubReads();
  const showGhToggle =
    canToggleGithubReads && !revokeOnly && row.directOAuth !== undefined;
  const busLinked = row.enabled && (liveAgents?.length ?? 0) > 0;
  const firstSeen = day.format(new Date(row.firstSeenIso));
  const lastUsedText = row.lastUsedIso
    ? `Last used ${relativeTime(row.lastUsedIso)}`
    : "Never used";
  const metaLine = row.enabled
    ? row.fallbackName
      ? `Connected · First seen ${firstSeen}, before app names were recorded · ${lastUsedText}`
      : `Connected · First seen ${firstSeen} · ${lastUsedText}`
    : "Disconnected · artifacts and memory paused";
  const canOnlyPause = revokeOnly || frozen;
  const switchDisabled = canOnlyPause && !row.enabled;

  return (
    <li
      className="min-w-0 border-0 border-t border-[var(--oa-divider)] first:border-t-0"
      data-app-row={row.id}
      data-app-enabled={row.enabled ? "true" : "false"}
      data-conn-source={row.primary.source ?? "oauth"}
    >
      <div
        className={`flex min-w-0 gap-[var(--oa-space-3)] py-[var(--oa-space-3)] [li:first-child>&]:pt-[4px] [li:last-child>&]:pb-[4px] max-[600px]:gap-[10px] ${
          showGhToggle ? "items-start" : "items-center"
        }`}
      >
        <Face row={row} />
        <div className="grid min-w-0 flex-1 gap-[2px] text-[length:var(--oa-text-sm)]">
          <div className="flex min-w-0 flex-wrap items-center gap-x-[8px] gap-y-[4px]">
            <b
              className={`min-w-0 font-semibold tracking-[-0.005em] [overflow-wrap:anywhere] transition-colors duration-150 ${
                row.enabled ? "text-foreground" : "text-muted-foreground"
              }`}
              title={row.displayName}
            >
              {row.displayName}
            </b>
            {busLinked && (
              <span
                className="inline-flex items-center gap-[5px] text-[11.5px] font-medium whitespace-nowrap text-[var(--oa-success-fg)]"
                data-bus-linked=""
              >
                <span
                  aria-hidden="true"
                  className="inline-block size-[6px] flex-none rounded-full bg-[var(--oa-success-fg)]"
                />
                Bus linked
              </span>
            )}
          </div>
          <div className="text-[length:var(--oa-text-xs)] leading-[1.4] text-muted-foreground">
            {metaLine}
          </div>
          {showGhToggle && row.directOAuth && (
            <div className="mt-[6px] grid gap-[2px]">
              <div className="flex flex-wrap items-center gap-[var(--oa-space-2)]">
                <Switch
                  id={`${row.directOAuth.grantId}-gh-reads`}
                  label={`GitHub repo reads for ${row.shortName}`}
                  describedBy={`${row.directOAuth.grantId}-gh-reads-help`}
                  checked={Boolean(row.directOAuth.githubReads)}
                  disabled={frozen || githubReads.isPending}
                  tone="accent"
                  onChange={(next) =>
                    githubReads.mutate({
                      grantId: row.directOAuth?.grantId ?? "",
                      githubReads: next,
                    })
                  }
                />
                <label
                  htmlFor={`${row.directOAuth.grantId}-gh-reads`}
                  className="cursor-pointer text-[length:var(--oa-text-xs)] font-medium text-foreground select-none"
                >
                  GitHub repo reads
                </label>
              </div>
              <span
                id={`${row.directOAuth.grantId}-gh-reads-help`}
                className="text-[length:var(--oa-text-xs)] leading-[1.4] text-muted-foreground"
              >
                Lets this app read pull requests, checks, files and diffs in the
                connected GitHub repositories you can read.
              </span>
            </div>
          )}
        </div>
        <div
          className={`flex flex-none items-center gap-[8px] ${
            showGhToggle ? "max-[600px]:pt-[5px]" : ""
          }`}
        >
          <Switch
            label={`Enable ${row.shortName} (artifacts and memory)`}
            checked={row.enabled}
            disabled={switchDisabled}
            tone="accent"
            onChange={onToggleEnabled}
          />
        </div>
      </div>
    </li>
  );
}
