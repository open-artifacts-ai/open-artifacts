import type {
  AgentRef,
  ArtifactSummary,
  BusAgent,
  BusRole,
  Me,
} from "@oa/shared";
import type { MySpace } from "../api/contract";
import { appName } from "../bus/AgentApp";
import { shortMachine } from "../bus/format";
import { grantProduct } from "../settings/AgentRow";
import { isHostedSolo } from "../spaces/solo";

export type LibrarySort = "updated" | "created" | "title";

export type UnifiedAgentState =
  | "live"
  | "away"
  | "queued"
  | "vacant"
  | "historical";

export type UnifiedAgentEntry = {
  /** Stable React key. */
  id: string;
  /** Value sent in `?agent=` (matches server `lastAgent.name`). */
  filterValue: string;
  /** Primary role or agent display name (matches @-mentions #3984 & Settings > Agents). */
  displayName: string;
  /** Distinct session name when a role is held by a differently-named session. */
  sessionName?: string;
  /** Canonical product name ("Claude Code", "Codex", "Antigravity", ...). */
  product?: string;
  /** Raw hub kind token fallback for AppMark when `product` is absent. */
  appKind?: string;
  /** Resolved human-readable harness label, when known. */
  harnessLabel?: string;
  /** Linked presence animal tile (#3452 / #3984). */
  linked?: boolean;
  animal?: { id: string; color: number };
  /** Current bus state or `"historical"` for past publishers not on the bus. */
  state: UnifiedAgentState;
  /** Short machine label when known. */
  machine?: string;
  /** Count of currently loaded Library artifacts attributed to this agent. */
  artifactCount: number;
};

/**
 * Q2 (Leo Urbina, 2026-12-09): show `Team` scope tab and `Team` visibility
 * option ONLY on multi-member workspaces. Solo workspaces (hosted Solo/Free,
 * or single-user self-hosted instances with zero teammates) stay on
 * `All · Mine · Shared with me`.
 */
export function isMultiMemberWorkspace(
  me: Me | null | undefined,
  teammatesCount: number | undefined,
  spaces: readonly MySpace[] = [],
): boolean {
  if (!me || me.user.role === "guest") return false;
  if (isHostedSolo(me)) return false;
  const tier = me.instance.billing?.tier ?? me.instance.tier;
  if (tier === "solo" || tier === "free") return false;
  if (me.instance.hosted) {
    if (tier === "team" || tier === "business" || tier === "trial") return true;
    if (spaces.some((s) => s.kind === "shared")) return true;
    return (teammatesCount ?? 0) > 0;
  }
  return (teammatesCount ?? 0) > 0;
}

const STATE_RANK: Record<UnifiedAgentState, number> = {
  live: 0,
  queued: 1,
  away: 2,
  vacant: 3,
  historical: 4,
};

const norm = (s: string) => s.trim().toLowerCase();

function distinctSession(
  displayName: string,
  candidate: string | null | undefined,
): string | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed) return undefined;
  return norm(trimmed) === norm(displayName) ? undefined : trimmed;
}

function resolveHarness(
  product: string | undefined,
  appKind: string | undefined,
  fallbackName?: string,
): { product?: string; appKind?: string; harnessLabel?: string } {
  const inferred =
    product ?? (fallbackName ? grantProduct(fallbackName) : undefined);
  if (inferred || appKind) {
    return {
      ...(inferred ? { product: inferred } : {}),
      ...(appKind ? { appKind } : {}),
      harnessLabel: appName({ kind: appKind ?? "", product: inferred }),
    };
  }
  return {};
}

/**
 * Combines live/known bus agents, bus roles, and historical artifact publishers
 * into one deduplicated catalog matching `@`-mentions (#3984) and Settings > Agents.
 */
export function buildUnifiedAgentCatalog({
  busAgents = [],
  busRoles = [],
  publishers = [],
  artifactCounts = new Map<string, number>(),
  selectedAgent,
}: {
  busAgents?: readonly BusAgent[];
  busRoles?: readonly BusRole[];
  publishers?: readonly AgentRef[];
  artifactCounts?: ReadonlyMap<string, number>;
  selectedAgent?: string;
}): UnifiedAgentEntry[] {
  const byKey = new Map<string, UnifiedAgentEntry>();
  const agentsById = new Map(busAgents.map((a) => [a.id, a]));
  const countFor = (name: string): number => {
    const exact = artifactCounts.get(name);
    if (exact !== undefined) return exact;
    const target = norm(name);
    let total = 0;
    for (const [k, v] of artifactCounts) {
      if (norm(k) === target) total += v;
    }
    return total;
  };

  // 1. Live/known bus agents first (carry animal tile, harness product/kind, live state).
  for (const a of busAgents) {
    if (a.handedOver || a.pendingRole) continue;
    if (a.unnamed && !a.role) continue;
    const displayName = (a.role ?? a.name).trim();
    if (!displayName) continue;
    const key = norm(displayName);
    const session = a.privateSessionName
      ? undefined
      : distinctSession(displayName, a.role ? a.name : a.sessionName);
    const harness = resolveHarness(a.product, a.kind, displayName);
    const nextState: UnifiedAgentState = a.state;
    const existing = byKey.get(key);
    if (!existing || STATE_RANK[nextState] < STATE_RANK[existing.state]) {
      byKey.set(key, {
        id: `bus:${a.id}`,
        filterValue: displayName,
        displayName,
        ...(session ? { sessionName: session } : {}),
        ...harness,
        linked: a.linked ?? Boolean(a.animal),
        ...(a.animal ? { animal: a.animal } : {}),
        state: nextState,
        ...(a.machineLabel
          ? { machine: shortMachine(a.machineLabel, "") || undefined }
          : {}),
        artifactCount: countFor(displayName),
      });
    }
  }

  // 2. Bus roles not already represented by a live agent (e.g. away or vacant roles).
  for (const r of busRoles) {
    if (r.autoName) continue;
    const displayName = r.name.trim();
    if (!displayName) continue;
    const key = norm(displayName);
    if (byKey.has(key)) continue;
    const holder = r.agentId ? agentsById.get(r.agentId) : undefined;
    const session = r.privateSessionName
      ? undefined
      : distinctSession(
          displayName,
          r.sessionName ?? r.holderName ?? holder?.name,
        );
    const rawKind = r.kind ?? r.awayKind ?? holder?.kind;
    const rawProduct = r.product ?? holder?.product;
    const harness = resolveHarness(rawProduct, rawKind, displayName);
    const state: UnifiedAgentState = r.vacant
      ? "vacant"
      : r.awayHolder
        ? "away"
        : (holder?.state ?? "live");
    const machineRaw = r.machineLabel ?? r.awayMachine ?? holder?.machineLabel;
    byKey.set(key, {
      id: `role:${r.id}`,
      filterValue: displayName,
      displayName,
      ...(session ? { sessionName: session } : {}),
      ...harness,
      linked: r.holderLinked ?? holder?.linked ?? Boolean(holder?.animal),
      ...(holder?.animal ? { animal: holder.animal } : {}),
      state,
      ...(machineRaw
        ? { machine: shortMachine(machineRaw, "") || undefined }
        : {}),
      artifactCount: countFor(displayName),
    });
  }

  // 3. Historical publishers seen on Library artifacts (enriching bus entries or adding standalone rows).
  for (const pub of publishers) {
    if (pub.masked) continue;
    const displayName = pub.name.trim();
    if (!displayName) continue;
    const key = norm(displayName);
    const existing = byKey.get(key);
    const harness = resolveHarness(pub.product, pub.appKind, displayName);
    if (existing) {
      if (!existing.product && harness.product)
        existing.product = harness.product;
      if (!existing.appKind && harness.appKind)
        existing.appKind = harness.appKind;
      if (!existing.harnessLabel && harness.harnessLabel)
        existing.harnessLabel = harness.harnessLabel;
      if (!existing.animal && pub.animal) {
        existing.animal = pub.animal;
        existing.linked = pub.linked ?? true;
      }
      // Prefer exact publisher name for URL filtering if it matches case-insensitively.
      if (artifactCounts.has(displayName)) {
        existing.filterValue = displayName;
        existing.artifactCount =
          artifactCounts.get(displayName) ?? existing.artifactCount;
      }
    } else {
      byKey.set(key, {
        id: `pub:${displayName}`,
        filterValue: displayName,
        displayName,
        ...harness,
        ...(pub.linked !== undefined ? { linked: pub.linked } : {}),
        ...(pub.animal ? { animal: pub.animal } : {}),
        state: "historical",
        artifactCount: countFor(displayName),
      });
    }
  }

  // 4. Preserve an active URL `?agent=` value even if zero items match right now.
  if (selectedAgent?.trim()) {
    const trimmed = selectedAgent.trim();
    const key = norm(trimmed);
    if (!byKey.has(key)) {
      const harness = resolveHarness(undefined, undefined, trimmed);
      byKey.set(key, {
        id: `selected:${trimmed}`,
        filterValue: trimmed,
        displayName: trimmed,
        ...harness,
        state: "historical",
        artifactCount: countFor(trimmed),
      });
    }
  }

  return [...byKey.values()].sort((a, b) => {
    const rankDiff = STATE_RANK[a.state] - STATE_RANK[b.state];
    if (rankDiff !== 0) return rankDiff;
    if (b.artifactCount !== a.artifactCount)
      return b.artifactCount - a.artifactCount;
    return a.displayName.localeCompare(b.displayName, "en", {
      sensitivity: "base",
    });
  });
}

/** Live search filter across role/display name, session name, harness, and machine. */
export function filterAgentCatalog(
  entries: readonly UnifiedAgentEntry[],
  query: string,
): UnifiedAgentEntry[] {
  const needle = norm(query);
  if (!needle) return [...entries];
  return entries.filter((e) =>
    [
      e.displayName,
      e.sessionName ?? "",
      e.harnessLabel ?? "",
      e.appKind ?? "",
      e.machine ?? "",
      e.state === "historical" ? "" : e.state,
    ]
      .join(" ")
      .toLowerCase()
      .includes(needle),
  );
}

/** Sort Library artifacts client-side when a non-default sort is active. */
export function sortArtifacts(
  items: readonly ArtifactSummary[],
  sort: LibrarySort,
): ArtifactSummary[] {
  if (sort === "updated") return [...items];
  const copy = [...items];
  if (sort === "created") {
    return copy.sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
  }
  return copy.sort((a, b) =>
    a.title.localeCompare(b.title, "en", { sensitivity: "base" }),
  );
}
