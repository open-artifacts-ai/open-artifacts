// #6043: parse and resolve explicit outbound @mentions and explicit target lists
// from the Library composer against the member's own bus roster (roles first,
// role-wins-on-collision, explicitly named live agents second, never auto-named handles).
import { isFallbackName } from "@oa/bus-protocol";
import {
  type BusAgent,
  type BusRole,
  collectLibraryMultiWordCandidates,
  isAutoNamedLibraryAgent,
  type LibraryMentionToken,
  type LibraryThreadTarget,
  MAX_LIBRARY_MENTION_TARGETS,
  scanLibraryMentions,
} from "@oa/shared";
import { isDefaultAgentName } from "../bus/default-names.js";
import { ApiError } from "../http/errors.js";
import type { BusView } from "../services/bus.js";

export { MAX_LIBRARY_MENTION_TARGETS };

export type MentionSite = Pick<LibraryMentionToken, "kind" | "name" | "rest">;

export type ResolvedLibraryTarget = {
  kind: "role" | "agent";
  name: string;
  namespace: string;
  agentId?: string;
};

/**
 * Extracts explicit non-@Assistant @mention sites from a user prompt using the
 * shared Library mention tokenizer (handles ``` / ~~~ / unclosed fences,
 * multi-backtick inline code, emails, npm scopes, quotes, CJK punctuation, and
 * bare Unicode handles).
 */
export function extractLibraryMentionSites(
  prompt: string,
  multiWordCandidates?: readonly string[],
  opts?: { assistantHandle?: string | null },
): MentionSite[] {
  return scanLibraryMentions(prompt, {
    multiWordCandidates,
    includeAssistant: false,
    ...(opts?.assistantHandle ? { assistantHandle: opts.assistantHandle } : {}),
  }).map(({ kind, name, rest }) => ({ kind, name, rest }));
}

/** True when an agent only carries an unnamed or harness-default handle. */
export function isAutoNamedBusAgent(
  a: Pick<BusAgent, "name" | "kind" | "unnamed">,
): boolean {
  return (
    isAutoNamedLibraryAgent(a) ||
    isFallbackName(a.name, a.kind) ||
    isDefaultAgentName(a.name, a.kind, false)
  );
}

/** True when a non-role bus agent is explicitly named, live, and addressable. */
export function isEligibleNamedLiveAgent(a: BusAgent): boolean {
  return (
    a.state === "live" &&
    !isAutoNamedBusAgent(a) &&
    a.handedOver !== true &&
    a.pendingRole === undefined &&
    a.privateSessionName !== true
  );
}

type LibraryRoster = {
  explicitRoles: BusRole[];
  eligibleLiveAgents: BusAgent[];
  offlineNamedAgents: BusAgent[];
  autoNamedAgents: BusAgent[];
  multiWordCandidates: string[];
};

function buildLibraryRoster(
  view: Pick<BusView, "agents" | "roles">,
): LibraryRoster {
  const explicitRoles: BusRole[] = (view.roles ?? []).filter(
    (r) => !r.autoName,
  );
  const eligibleLiveAgents = view.agents.filter(isEligibleNamedLiveAgent);
  const offlineNamedAgents = view.agents.filter(
    (a) =>
      a.state !== "live" &&
      !isAutoNamedBusAgent(a) &&
      a.handedOver !== true &&
      a.pendingRole === undefined &&
      a.privateSessionName !== true,
  );
  const autoNamedAgents = view.agents.filter(
    (a) => isAutoNamedBusAgent(a) && a.privateSessionName !== true,
  );
  const multiWordCandidates = collectLibraryMultiWordCandidates(
    view.roles,
    view.agents,
  );

  return {
    explicitRoles,
    eligibleLiveAgents,
    offlineNamedAgents,
    autoNamedAgents,
    multiWordCandidates,
  };
}

function resolveSingleTarget(
  queryName: string,
  namespace: string | undefined,
  roster: LibraryRoster,
): ResolvedLibraryTarget {
  const lname = queryName.toLowerCase();
  const nsMatch = (ns: string) => namespace === undefined || ns === namespace;

  // 1. Explicit roles first: Role ALWAYS wins on name collision within scope.
  const roleMatches = roster.explicitRoles.filter(
    (r) => r.name.toLowerCase() === lname && nsMatch(r.namespace),
  );
  if (roleMatches.length > 1) {
    throw new ApiError(
      "conflict",
      `Multiple roles are named @${roleMatches[0]?.name ?? queryName} across your projects.`,
    );
  }
  if (roleMatches.length === 1) {
    const role = roleMatches[0];
    if (role.awayHolder) {
      throw new ApiError(
        "conflict",
        `@${role.name} is offline right now and can't receive messages.`,
      );
    }
    if (role.vacant) {
      throw new ApiError(
        "conflict",
        `@${role.name} has no active agent assigned right now.`,
      );
    }
    return {
      kind: "role",
      name: role.name,
      namespace: role.namespace,
      ...(role.agentId ? { agentId: role.agentId } : {}),
    };
  }

  // 2. Explicitly named live agents second (never auto-named/unnamed handles).
  const liveMatches = roster.eligibleLiveAgents.filter(
    (a) => a.name.toLowerCase() === lname && nsMatch(a.namespace),
  );
  if (liveMatches.length > 1) {
    throw new ApiError(
      "conflict",
      `Multiple live agents are named @${liveMatches[0]?.name ?? queryName} across your projects.`,
    );
  }
  if (liveMatches.length === 1) {
    const agent = liveMatches[0];
    return {
      kind: "agent",
      name: agent.name,
      namespace: agent.namespace,
      agentId: agent.id,
    };
  }

  // 3. Truthful non-silent errors for offline, auto-named, or unknown targets.
  const offline = roster.offlineNamedAgents.find(
    (a) => a.name.toLowerCase() === lname && nsMatch(a.namespace),
  );
  if (offline) {
    throw new ApiError(
      "conflict",
      `@${offline.name} is offline right now and can't receive messages.`,
    );
  }
  const autoNamed = roster.autoNamedAgents.find(
    (a) => a.name.toLowerCase() === lname && nsMatch(a.namespace),
  );
  if (autoNamed) {
    throw new ApiError(
      "conflict",
      `@${queryName} isn't a named agent or role. Only roles and explicitly named live agents can be messaged here.`,
    );
  }
  throw new ApiError(
    "conflict",
    `No agent or role named @${queryName} was found. Check the name or see your connected agents.`,
  );
}

function dedupeAndCapTargets(
  resolved: readonly ResolvedLibraryTarget[],
): ResolvedLibraryTarget[] {
  const targets: ResolvedLibraryTarget[] = [];
  const seen = new Set<string>();
  for (const t of resolved) {
    const dedupeKey = t.agentId
      ? `id:${t.agentId}`
      : `addr:${t.namespace}\0${t.name.toLowerCase()}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      targets.push(t);
    }
  }
  if (targets.length > MAX_LIBRARY_MENTION_TARGETS) {
    throw new ApiError(
      "bad_request",
      `You can message up to ${MAX_LIBRARY_MENTION_TARGETS} agents at once.`,
    );
  }
  return targets;
}

/**
 * Resolves explicit Library @mention sites against the member's bus snapshot.
 *
 * Precedence & invariants:
 * 1. Explicit roles (`!role.autoName`) always win on name collision over any agent.
 * 2. Explicitly named live agents match second; auto-named/unnamed handles are rejected.
 * 3. Offline, vacant, ambiguous, auto-named, or unknown targets fail closed with a
 *    clear 409 ApiError (never silently dropped or sent to @Assistant).
 * 4. Duplicate mentions pointing to the same target/agent are deduplicated cleanly.
 */
function assertNotOtherAssistant(
  queryName: string,
  otherAssistantHandles?: ReadonlyMap<string, string>,
): void {
  if (!otherAssistantHandles || otherAssistantHandles.size === 0) return;
  const hit = otherAssistantHandles.get(queryName.toLowerCase());
  if (hit) {
    throw new ApiError(
      "conflict",
      `@${hit} is another member's personal assistant and can't be messaged directly.`,
    );
  }
}

export function resolveLibraryMentions(
  sites: readonly MentionSite[],
  view: Pick<BusView, "agents" | "roles" | "live">,
  opts?: {
    assistantHandle?: string | null;
    otherAssistantHandles?: ReadonlyMap<string, string>;
  },
): ResolvedLibraryTarget[] {
  if (sites.length === 0) return [];
  for (const site of sites) {
    assertNotOtherAssistant(site.name, opts?.otherAssistantHandles);
  }
  if (!view.live) {
    throw new ApiError(
      "conflict",
      "Couldn't reach your agents right now. Try again in a moment.",
    );
  }
  const roster = buildLibraryRoster(view);
  const resolved = sites.map((site) => {
    const queryName =
      site.kind === "quoted"
        ? site.name
        : (scanLibraryMentions(`@${site.rest}`, {
            multiWordCandidates: roster.multiWordCandidates,
            includeAssistant: true,
            ...(opts?.assistantHandle
              ? { assistantHandle: opts.assistantHandle }
              : {}),
          })[0]?.name ?? site.name);
    assertNotOtherAssistant(queryName, opts?.otherAssistantHandles);
    return resolveSingleTarget(queryName, undefined, roster);
  });
  return dedupeAndCapTargets(resolved);
}

/**
 * Resolves explicit peer recipients (`input.targets` or `input.to`) against the
 * member's live bus roster.
 *
 * - Validates EVERY requested target with full eligibility + Role-wins-on-collision
 *   (never falling back to raw names on ambiguity, outage, vacancy, or auto-named handles).
 * - NEVER implicitly expands the target list from body @mentions (so unticking
 *   a recipient in WhoIsNotified genuinely excludes them).
 * - When `prompt` is provided (for BOTH `to` and `targets`), scans `prompt` with
 *   the exact same longest-match candidate set (including vacant & offline names)
 *   and fails closed with 409 on any unknown, auto-named, vacant, or non-excluded
 *   offline/away @mention in the body.
 */
export function resolveExplicitLibraryTargets(
  requested: readonly LibraryThreadTarget[],
  view: Pick<BusView, "agents" | "roles" | "live">,
  prompt?: string,
  excluded?: readonly LibraryThreadTarget[],
  opts?: {
    assistantHandle?: string | null;
    otherAssistantHandles?: ReadonlyMap<string, string>;
  },
): ResolvedLibraryTarget[] {
  if (requested.length === 0) return [];
  for (const t of requested) {
    assertNotOtherAssistant(t.name, opts?.otherAssistantHandles);
  }
  if (!view.live) {
    throw new ApiError(
      "conflict",
      "Couldn't reach your agents right now. Try again in a moment.",
    );
  }
  const roster = buildLibraryRoster(view);

  if (prompt) {
    const byAgentId = new Map(view.agents.map((a) => [a.id, a]));
    const isRoleDisconnected = (role: BusRole): boolean => {
      if (!role.agentId) return false;
      const holder = byAgentId.get(role.agentId);
      return holder !== undefined && holder.state !== "live";
    };
    const matchesTarget = (
      list: readonly LibraryThreadTarget[] | undefined,
      name: string,
      namespace: string,
    ): boolean =>
      (list ?? []).some(
        (t) =>
          t.name.toLowerCase() === name.toLowerCase() &&
          (t.namespace === undefined || t.namespace === namespace),
      );
    const matchesExactExcluded = (name: string, namespace: string): boolean =>
      (excluded ?? []).some(
        (t) =>
          t.name.toLowerCase() === name.toLowerCase() &&
          (t.namespace ?? "") === namespace,
      );

    const sites = extractLibraryMentionSites(
      prompt,
      roster.multiWordCandidates,
      { assistantHandle: opts?.assistantHandle },
    );
    for (const site of sites) {
      assertNotOtherAssistant(site.name, opts?.otherAssistantHandles);
      const lname = site.name.toLowerCase();

      // 1. Explicit roles FIRST (Role ALWAYS wins on collision, even if vacant/away/disconnected).
      const roleMatches = roster.explicitRoles.filter(
        (r) => r.name.toLowerCase() === lname,
      );
      if (roleMatches.length > 1) {
        // Ambiguous role across namespaces: allow only if explicitly requested with namespace.
        const coveredByRequest = roleMatches.some((r) =>
          requested.some(
            (t) =>
              t.name.toLowerCase() === lname && t.namespace === r.namespace,
          ),
        );
        if (!coveredByRequest) {
          throw new ApiError(
            "conflict",
            `Multiple roles are named @${roleMatches[0]?.name ?? site.name} across your projects.`,
          );
        }
        continue;
      }
      if (roleMatches.length === 1) {
        const role = roleMatches[0];
        if (matchesTarget(requested, role.name, role.namespace)) continue;
        if (role.vacant && !role.awayHolder) {
          throw new ApiError(
            "conflict",
            `@${role.name} has no active agent assigned right now.`,
          );
        }
        if (role.awayHolder || isRoleDisconnected(role)) {
          if (matchesExactExcluded(role.name, role.namespace)) continue;
          throw new ApiError(
            "conflict",
            `@${role.name} is offline right now and can't receive messages.`,
          );
        }
        // Live connected role intentionally omitted from `requested` (excluded peer).
        continue;
      }

      // 2. Non-role agents ONLY when no explicit role holds that name.
      const liveMatches = roster.eligibleLiveAgents.filter(
        (a) => a.name.toLowerCase() === lname,
      );
      if (liveMatches.length === 1) {
        continue;
      }
      if (liveMatches.length > 1) {
        const coveredByRequest = liveMatches.some((a) =>
          requested.some(
            (t) =>
              t.name.toLowerCase() === lname && t.namespace === a.namespace,
          ),
        );
        if (!coveredByRequest) {
          throw new ApiError(
            "conflict",
            `Multiple live agents are named @${liveMatches[0]?.name ?? site.name} across your projects.`,
          );
        }
        continue;
      }

      const offlineMatches = roster.offlineNamedAgents.filter(
        (a) => a.name.toLowerCase() === lname,
      );
      if (
        offlineMatches.length === 1 &&
        matchesExactExcluded(
          offlineMatches[0].name,
          offlineMatches[0].namespace,
        )
      ) {
        continue;
      }

      // Unknown, auto-named, or un-excluded offline mention -> fail closed 409.
      resolveSingleTarget(site.name, undefined, roster);
    }
  }

  const resolved = requested.map((t) =>
    resolveSingleTarget(t.name, t.namespace, roster),
  );
  return dedupeAndCapTargets(resolved);
}
